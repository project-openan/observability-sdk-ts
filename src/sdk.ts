/*
 * Copyright (c) 2026 Huawei Technologies Co., Ltd.
 * All Rights Reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 *    Licensed under the Apache License, Version 2.0 (the License); you may
 *    not use this file except in compliance with the License. You may obtain
 *    a copy of the License at
 *
 *         http://www.apache.org/licenses/LICENSE-2.0
 *
 *    Unless required by applicable law or agreed to in writing, software
 *    distributed under the License is distributed on an AS IS BASIS, WITHOUT
 *    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
 *    License for the specific language governing permissions and limitations
 *    under the License.
 */

import { credentials, Metadata } from "@grpc/grpc-js";
import { context, type Logger, type Meter, type Tracer } from "@opentelemetry/api";
import { OTLPLogExporter as GrpcLogExporter } from "@opentelemetry/exporter-logs-otlp-grpc";
import { OTLPLogExporter as HttpLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPMetricExporter as GrpcMetricExporter } from "@opentelemetry/exporter-metrics-otlp-grpc";
import { OTLPMetricExporter as HttpMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter as GrpcTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc";
import { OTLPTraceExporter as HttpTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { ExportResultCode } from "@opentelemetry/core";
import type { ExportResult } from "@opentelemetry/core";
import {
  BatchLogRecordProcessor,
  LoggerProvider,
  type LogRecordExporter,
  type ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import {
  AggregationTemporality,
  AggregationType,
  InstrumentType,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
  type ResourceMetrics,
  type ViewOptions,
} from "@opentelemetry/sdk-metrics";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type ReadableSpan,
  type Sampler,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import { A2AStreamCancellation } from "./a2a-stream-cancellation.js";
import { SdkConfig, type ResolvedSdkConfig, type SdkConfigOptions } from "./config.js";
import { SIGNAL_CATALOG, type SignalCatalog } from "./definitions.js";
import { Observability, type ObservabilityProviders } from "./observability.js";

/**
 * The base facade predates the policy argument. Typing this constructor locally
 * keeps the SDK compatible with facades that only accept the signal catalog;
 * such facades ignore the trailing policy object at runtime.
 */
interface PolicyAwareObservability {
  new (
    tracer: Tracer,
    meter: Meter,
    logger: Logger,
    enabled: () => boolean,
    catalog?: SignalCatalog,
    policy?: { captureA2aPayloads?: boolean; redactSensitiveData?: boolean },
    providers?: ObservabilityProviders,
  ): Observability;
}

const ObservabilityWithPolicy = Observability as unknown as PolicyAwareObservability;

const A2AT_PREFIX = "gen_ai.agent.a2at.";
const SDK_NAME = "a2at.observability";
/** Node timers overflow above this value and fire almost immediately. */
const MAX_TIMER_MILLIS = 2_147_483_647;
/** Fixed explicit histogram boundaries in seconds. */
const EXPLICIT_BUCKET_BOUNDARIES: readonly number[] = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600,
];
const EXPLICIT_HISTOGRAM_METRICS = [
  "task.duration",
  "authorization.duration",
  "workflow.duration",
  "step.duration",
  "substep.duration",
] as const;

interface ExporterSet {
  traces: SpanExporter;
  metrics: PushMetricExporter;
  logs: LogRecordExporter;
}

interface ShutdownExporter {
  shutdown(): Promise<void> | void;
}

type FailureSignal = "trace" | "metric" | "log";

class ExportFailures {
  trace = 0;
  metric = 0;
  log = 0;
  private readonly reported = new Set<FailureSignal>();

  /** Counts a failed batch and reports the first failure of each failure episode. */
  record(signal: FailureSignal, error: unknown): void {
    this[signal] += 1;
    if (this.reported.has(signal)) return;
    this.reported.add(signal);
    console.warn(`Observation export failed signal=${signal} error="${diagnosticMessage(error)}"`);
  }

  /** Ends a failure episode so that a later failure is reported again. */
  recovered(signal: FailureSignal): void {
    this.reported.delete(signal);
  }

  get total(): number {
    return this.trace + this.metric + this.log;
  }

  snapshot(): Readonly<{ trace: number; metric: number; log: number }> {
    return Object.freeze({ trace: this.trace, metric: this.metric, log: this.log });
  }
}

class ExporterHolder<T extends ShutdownExporter> {
  private activeExports = 0;
  private retired = false;
  private shutdownStarted = false;
  private completion?: Promise<void>;
  private resolveCompletion?: () => void;
  private rejectCompletion?: (error: unknown) => void;

  constructor(readonly exporter: T) {}

  acquire(): T {
    this.activeExports += 1;
    return this.exporter;
  }

  release(): void {
    this.activeExports = Math.max(0, this.activeExports - 1);
    this.shutdownWhenReady();
  }

  retire(): Promise<void> {
    if (!this.completion) {
      this.completion = new Promise<void>((resolve, reject) => {
        this.resolveCompletion = resolve;
        this.rejectCompletion = reject;
      });
      this.retired = true;
    }
    this.shutdownWhenReady();
    return this.completion;
  }

  private shutdownWhenReady(): void {
    if (!this.retired || this.activeExports !== 0 || this.shutdownStarted) return;
    this.shutdownStarted = true;
    try {
      Promise.resolve(this.exporter.shutdown()).then(
        () => this.resolveCompletion?.(),
        (error: unknown) => this.rejectCompletion?.(error),
      );
    } catch (error) {
      this.rejectCompletion?.(error);
    }
  }
}

class SwitchingSpanExporter implements SpanExporter {
  private holder: ExporterHolder<SpanExporter>;
  constructor(initial: SpanExporter, private readonly failures: ExportFailures) {
    this.holder = new ExporterHolder(initial);
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.exportWith((exporter, callback) => exporter.export(spans, callback), resultCallback);
  }

  forceFlush(): Promise<void> {
    const exporter = this.holder.exporter;
    return exporter.forceFlush ? exporter.forceFlush() : Promise.resolve();
  }

  shutdown(): Promise<void> { return this.holder.retire(); }

  replace(exporter: SpanExporter): Promise<void> {
    const previous = this.holder;
    this.holder = new ExporterHolder(exporter);
    return previous.retire();
  }

  private exportWith(
    operation: (exporter: SpanExporter, callback: (result: ExportResult) => void) => void,
    resultCallback: (result: ExportResult) => void,
  ): void {
    const holder = this.holder;
    const exporter = holder.acquire();
    let finished = false;
    const finish = (result: ExportResult | undefined): void => {
      if (finished) return;
      finished = true;
      const effective: ExportResult = result ?? {
        code: ExportResultCode.FAILED,
        error: new Error("OTLP trace export failed"),
      };
      if (effective.code !== ExportResultCode.SUCCESS) {
        this.failures.record("trace", effective.error);
      } else {
        this.failures.recovered("trace");
      }
      holder.release();
      resultCallback(effective);
    };
    try {
      operation(exporter, finish);
    } catch (error) {
      finish({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error("OTLP trace export failed") });
    }
  }
}

class SwitchingMetricExporter implements PushMetricExporter {
  private holder: ExporterHolder<PushMetricExporter>;
  constructor(initial: PushMetricExporter, private readonly failures: ExportFailures) {
    this.holder = new ExporterHolder(initial);
  }

  export(metrics: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    const holder = this.holder;
    const exporter = holder.acquire();
    let finished = false;
    const finish = (result: ExportResult | undefined): void => {
      if (finished) return;
      finished = true;
      const effective: ExportResult = result ?? {
        code: ExportResultCode.FAILED,
        error: new Error("OTLP metric export failed"),
      };
      if (effective.code !== ExportResultCode.SUCCESS) {
        this.failures.record("metric", effective.error);
      } else {
        this.failures.recovered("metric");
      }
      holder.release();
      resultCallback(effective);
    };
    try {
      exporter.export(metrics, finish);
    } catch (error) {
      finish({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error("OTLP metric export failed") });
    }
  }

  selectAggregationTemporality(instrumentType: InstrumentType) {
    const exporter = this.holder.exporter;
    return exporter.selectAggregationTemporality?.(instrumentType) ?? AggregationTemporality.CUMULATIVE;
  }

  selectAggregation(instrumentType: InstrumentType) {
    const exporter = this.holder.exporter;
    return exporter.selectAggregation?.(instrumentType) ?? { type: AggregationType.DEFAULT };
  }

  forceFlush(): Promise<void> {
    const exporter = this.holder.exporter;
    return exporter.forceFlush ? exporter.forceFlush() : Promise.resolve();
  }

  shutdown(): Promise<void> { return this.holder.retire(); }

  replace(exporter: PushMetricExporter): Promise<void> {
    const previous = this.holder;
    this.holder = new ExporterHolder(exporter);
    return previous.retire();
  }
}

class SwitchingLogExporter implements LogRecordExporter {
  private holder: ExporterHolder<LogRecordExporter>;
  constructor(initial: LogRecordExporter, private readonly failures: ExportFailures) {
    this.holder = new ExporterHolder(initial);
  }

  export(logs: ReadableLogRecord[], resultCallback: (result: ExportResult) => void): void {
    const holder = this.holder;
    const exporter = holder.acquire();
    let finished = false;
    const finish = (result: ExportResult | undefined): void => {
      if (finished) return;
      finished = true;
      const effective: ExportResult = result ?? {
        code: ExportResultCode.FAILED,
        error: new Error("OTLP log export failed"),
      };
      if (effective.code !== ExportResultCode.SUCCESS) {
        this.failures.record("log", effective.error);
      } else {
        this.failures.recovered("log");
      }
      holder.release();
      resultCallback(effective);
    };
    try {
      exporter.export(logs, finish);
    } catch (error) {
      finish({ code: ExportResultCode.FAILED, error: error instanceof Error ? error : new Error("OTLP log export failed") });
    }
  }

  forceFlush(): Promise<void> {
    const exporter = this.holder.exporter;
    return exporter.forceFlush ? exporter.forceFlush() : Promise.resolve();
  }

  shutdown(): Promise<void> { return this.holder.retire(); }

  replace(exporter: LogRecordExporter): Promise<void> {
    const previous = this.holder;
    this.holder = new ExporterHolder(exporter);
    return previous.retire();
  }
}

/** Owns the trace, metric, and log providers used by this SDK. */
export class ObservabilitySdk {
  private static contextManagerInstalled = false;
  private readonly traceProvider: TracerProvider;
  private readonly meterProvider: MeterProvider;
  private readonly loggerProvider: LoggerProvider;
  private readonly spanExporter: SwitchingSpanExporter;
  private readonly metricExporter: SwitchingMetricExporter;
  private readonly logExporter: SwitchingLogExporter;
  private readonly failures = new ExportFailures();
  private reportedFailures = 0;
  private enabledState: boolean;
  private readonly providerConfig: ResolvedSdkConfig;
  private activeConfig: ResolvedSdkConfig;
  /** Options behind activeConfig; later exporter updates merge on top of them. */
  private activeOptions: SdkConfigOptions;
  private closed = false;
  private closePromise?: Promise<void>;
  private reconfiguring = false;
  private readonly observability: Observability;

  private constructor(config: ResolvedSdkConfig, exporters: ExporterSet, options: SdkConfigOptions = {}) {
    this.providerConfig = config;
    this.activeConfig = config;
    this.activeOptions = { ...options };
    this.enabledState = config.enabled;
    this.spanExporter = new SwitchingSpanExporter(exporters.traces, this.failures);
    this.metricExporter = new SwitchingMetricExporter(exporters.metrics, this.failures);
    this.logExporter = new SwitchingLogExporter(exporters.logs, this.failures);

    const baseResource = defaultResource();
    const instanceId = resolveServiceInstanceId(
      process.env.OTEL_RESOURCE_ATTRIBUTES,
      baseResource.attributes["service.instance.id"],
    );
    const resource = baseResource.merge(resourceFromAttributes({
      "service.name": config.serviceName,
      "service.instance.id": instanceId,
    }));

    this.traceProvider = new TracerProvider({
      resource,
      sampler: createTraceSampler(config),
      spanProcessors: [
        new A2AStreamCancellation(),
        new BatchSpanProcessor({
          exporter: this.spanExporter,
          maxQueueSize: config.spanBatch.maxQueueSize,
          maxExportBatchSize: config.spanBatch.maxExportBatchSize,
          scheduledDelayMillis: clampTimer(config.spanBatch.scheduleDelayMillis),
          exportTimeoutMillis: batchExportTimeout(config.spanBatch.exportTimeoutMillis),
        }),
      ],
    });

    const metricIntervalMillis = Math.min(config.metricIntervalMillis, MAX_TIMER_MILLIS);
    const metricTimeoutMillis = config.exportTimeoutMillis === 0
      ? metricIntervalMillis
      : Math.min(config.exportTimeoutMillis, metricIntervalMillis);
    const metricReader = new PeriodicExportingMetricReader({
      exporter: this.metricExporter,
      exportIntervalMillis: metricIntervalMillis,
      exportTimeoutMillis: Math.max(1, metricTimeoutMillis),
    });
    this.meterProvider = new MeterProvider({
      resource,
      readers: [metricReader],
      views: histogramViews(config.histogramAggregation),
    });

    this.loggerProvider = new LoggerProvider({
      resource,
      processors: [
        new BatchLogRecordProcessor({
          exporter: this.logExporter,
          maxQueueSize: config.logBatch.maxQueueSize,
          maxExportBatchSize: config.logBatch.maxExportBatchSize,
          scheduledDelayMillis: clampTimer(config.logBatch.scheduleDelayMillis),
          exportTimeoutMillis: batchExportTimeout(config.logBatch.exportTimeoutMillis),
        }),
      ],
    });

    this.observability = new ObservabilityWithPolicy(
      this.traceProvider.getTracer(SDK_NAME),
      this.meterProvider.getMeter(SDK_NAME),
      this.loggerProvider.getLogger(SDK_NAME),
      () => this.enabledState,
      SIGNAL_CATALOG,
      {
        captureA2aPayloads: config.captureA2aPayloads,
        redactSensitiveData: config.redactSensitiveData,
      },
      {
        tracerProvider: this.traceProvider,
        meterProvider: this.meterProvider,
        loggerProvider: this.loggerProvider,
      },
    );
  }

  static start(config: SdkConfig | SdkConfigOptions = {}): ObservabilitySdk {
    if (config === null || config === undefined) throw new TypeError("config is required");
    const resolved = (config instanceof SdkConfig ? config : new SdkConfig(config)).resolve();
    this.installContextManager();
    const exporters = createExporters(resolved);
    try {
      return new ObservabilitySdk(resolved, exporters, config instanceof SdkConfig ? config.options : config);
    } catch (error) {
      void shutdownExporters([exporters.traces, exporters.metrics, exporters.logs]);
      throw error;
    }
  }

  observe(): Observability { return this.observability; }

  /** Low-level trace provider for third-party instrumentation. */
  getTracerProvider(): TracerProvider { return this.traceProvider; }

  /** Low-level metric provider for third-party instrumentation. */
  getMeterProvider(): MeterProvider { return this.meterProvider; }

  /** Low-level log provider for third-party instrumentation. */
  getLoggerProvider(): LoggerProvider { return this.loggerProvider; }

  /** Enables or disables creation of new trace, metric, and log records. */
  setEnabled(value: boolean): void {
    if (typeof value !== "boolean") throw new TypeError("enabled must be a boolean");
    this.enabledState = value;
  }

  /** Reflects the configured recording switch; it does not indicate delivery health. */
  isEnabled(): boolean {
    return this.enabledState;
  }

  /** Immutable point-in-time snapshot of local lifecycle flags. */
  runtimeStatus(): Readonly<{ enabled: boolean; closed: boolean; reconfiguring: boolean }> {
    return Object.freeze({
      enabled: this.enabledState,
      closed: this.closed,
      reconfiguring: this.reconfiguring,
    });
  }

  /** Immutable versions of the bundled A2A-T, workflow, and agent signal definitions. */
  signalDefinitionVersions(): Readonly<Record<string, string>> {
    return Object.freeze(Object.fromEntries(SIGNAL_CATALOG.versions));
  }

  /**
   * Returns the active export configuration without headers, endpoint path, or
   * TLS material. The SDK version is "unknown" when package metadata is absent.
   */
  diagnosticSummary(): Readonly<Record<string, string>> {
    const summary: Record<string, string> = { ...this.activeConfig.diagnostics };
    const provider = this.providerConfig.diagnostics;
    summary["sdkVersion"] = sdkVersion();
    summary["serviceNameSource"] = provider["serviceNameSource"] ?? "default";
    summary["metricIntervalSource"] = provider["metricIntervalSource"] ?? "default";
    summary["histogramAggregationSource"] = provider["histogramAggregationSource"] ?? "default";
    return Object.freeze(summary);
  }

  /**
   * Cumulative failed export batches per signal since this SDK instance started.
   * Values are not reset by flush or exporter updates.
   */
  exportFailureCounts(): Readonly<{ trace: number; metric: number; log: number }> {
    return this.failures.snapshot();
  }

  /**
   * Replaces the OTLP exporters used by existing trace, metric, and log
   * pipelines. Provider-fixed settings cannot change on a running instance.
   * Options that are omitted keep their current values; batch options merge
   * per field and headers are replaced as a whole. The method first builds
   * all replacement exporters and flushes the current providers. If either
   * step fails, the active exporters remain in use. If the SDK closes before
   * replacement, new exporters are shut down and the update fails. Once
   * replacement has happened, failure to shut down an old exporter reports
   * failure but does not roll back the replacement. Every failure is
   * reported through the diagnostic channel with a fixed reason.
   */
  async updateExporters(config: SdkConfig | SdkConfigOptions): Promise<boolean> {
    if (config === null || config === undefined) {
      return this.rejectUpdate("INVALID_CONFIG", new TypeError("config must be an options object or SdkConfig"));
    }
    if (this.closed) return this.rejectUpdate("SDK_CLOSED");
    if (this.reconfiguring) return this.rejectUpdate("UPDATE_IN_PROGRESS");
    this.reconfiguring = true;
    let replacement: ExporterSet | undefined;
    try {
      let resolved: ResolvedSdkConfig;
      let merged: SdkConfigOptions;
      try {
        merged = mergeOptions(this.activeOptions, config instanceof SdkConfig ? config.options : config);
        resolved = (config instanceof SdkConfig ? withOptions(config, merged) : new SdkConfig(merged)).resolve();
      } catch (error) {
        return this.rejectUpdate("INVALID_CONFIG", error);
      }
      const changed = changedProviderSettings(this.providerConfig, resolved);
      if (changed.length > 0) {
        return this.rejectUpdate("PROVIDER_SETTINGS_CHANGED", undefined, `changed=${changed.join(",")}`);
      }
      try {
        replacement = createExporters(resolved);
      } catch (error) {
        return this.rejectUpdate("EXPORTER_INIT_FAILED", error);
      }
      const timeoutMillis = resolved.exportTimeoutMillis > 0 ? resolved.exportTimeoutMillis : 30_000;
      const drained = await this.flushProviders(timeoutMillis);
      if (this.closed) {
        await shutdownExporters([replacement.traces, replacement.metrics, replacement.logs]);
        replacement = undefined;
        return this.rejectUpdate("SDK_CLOSED");
      }
      if (!drained) {
        await shutdownExporters([replacement.traces, replacement.metrics, replacement.logs]);
        replacement = undefined;
        return this.rejectUpdate("FLUSH_FAILED");
      }
      const next = replacement;
      replacement = undefined;
      const retired = [
        this.spanExporter.replace(next.traces),
        this.metricExporter.replace(next.metrics),
        this.logExporter.replace(next.logs),
      ];
      this.activeConfig = resolved;
      this.activeOptions = merged;
      const results = await Promise.allSettled(retired);
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failed) return this.rejectUpdate("EXPORTER_SHUTDOWN_FAILED", failed.reason);
      return true;
    } catch (error) {
      if (replacement) await shutdownExporters([replacement.traces, replacement.metrics, replacement.logs]);
      return this.rejectUpdate("INTERNAL_ERROR", error);
    } finally {
      this.reconfiguring = false;
    }
  }

  /** Reports a failed exporter update with a fixed reason and optional detail. */
  private rejectUpdate(reason: string, error?: unknown, detail?: string): false {
    let message = `Observation exporter update failed reason=${reason}`;
    if (detail !== undefined) message += ` ${detail}`;
    if (error !== undefined) message += ` error="${diagnosticMessage(error)}"`;
    console.warn(message);
    return false;
  }

  /**
   * Waits for pending signals to be exported. Returns false when a provider
   * exceeds the supplied timeout (30 seconds by default) or an exporter
   * failed since the previous flush.
   */
  async forceFlush(timeoutMillis = 30_000): Promise<boolean> {
    if (typeof timeoutMillis !== "number" || !Number.isFinite(timeoutMillis) || timeoutMillis < 0) {
      throw new TypeError("timeoutMillis must be non-negative");
    }
    const failuresBefore = this.reportedFailures;
    const providersOk = await this.flushProviders(timeoutMillis);
    const currentFailures = this.failures.total;
    this.reportedFailures = currentFailures;
    return providersOk && currentFailures === failuresBefore;
  }

  flush(timeoutMillis = 30_000): Promise<boolean> {
    return this.forceFlush(timeoutMillis);
  }

  /**
   * Closes all providers and releases exporter resources. Idempotent.
   * Export failures during the final flush are reported as warnings and do
   * not reject; buffered records are then dropped. Any other provider or
   * exporter shutdown failure rejects.
   */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = this.shutdownProviders();
    return this.closePromise;
  }

  /**
   * OTel JS skips exporter shutdown when the final flush of a batch processor
   * fails, so every exporter is retired again afterwards; retiring an
   * exporter the provider already shut down is a no-op.
   */
  private async shutdownProviders(): Promise<void> {
    const before = this.failures.snapshot();
    const targets = [
      { signal: "trace", shutdown: () => this.traceProvider.shutdown() },
      { signal: "metric", shutdown: () => this.meterProvider.shutdown() },
      { signal: "log", shutdown: () => this.loggerProvider.shutdown() },
    ] as const;
    const providers = await Promise.all(targets.map(async (target) => {
      try {
        await target.shutdown();
        return { signal: target.signal, error: undefined as unknown };
      } catch (error) {
        return { signal: target.signal, error };
      }
    }));
    const exporters = await Promise.allSettled([
      this.spanExporter.shutdown(),
      this.metricExporter.shutdown(),
      this.logExporter.shutdown(),
    ]);
    const errors: unknown[] = [];
    for (const { signal, error } of providers) {
      if (error === undefined) continue;
      if (this.failures[signal] > before[signal]) {
        console.warn(`Observation export failed during close signal=${signal}: buffered records were dropped`);
      } else {
        errors.push(error);
      }
    }
    for (const result of exporters) {
      if (result.status === "rejected" && !errors.includes(result.reason)) errors.push(result.reason);
    }
    if (errors.length > 0) throw errors[0];
  }

  private async flushProviders(timeoutMillis: number): Promise<boolean> {
    const results = await Promise.all([
      settledWithin(Promise.resolve().then(() => this.traceProvider.forceFlush({ timeoutMillis })), timeoutMillis),
      settledWithin(Promise.resolve().then(() => this.meterProvider.forceFlush({ timeoutMillis })), timeoutMillis),
      settledWithin(Promise.resolve().then(() => this.loggerProvider.forceFlush({ timeoutMillis })), timeoutMillis),
    ]);
    return results.every((ok) => ok);
  }

  private static installContextManager(): void {
    if (this.contextManagerInstalled) return;
    const manager = new AsyncLocalStorageContextManager();
    if (context.setGlobalContextManager(manager)) {
      manager.enable();
      this.contextManagerInstalled = true;
    } else {
      manager.disable();
      this.contextManagerInstalled = true;
    }
  }
}

function histogramViews(aggregation: ResolvedSdkConfig["histogramAggregation"]): ViewOptions[] {
  if (aggregation === "base2_exponential_bucket_histogram") {
    return [{ instrumentType: InstrumentType.HISTOGRAM, aggregation: { type: AggregationType.EXPONENTIAL_HISTOGRAM } }];
  }
  return EXPLICIT_HISTOGRAM_METRICS.map((name): ViewOptions => ({
    instrumentType: InstrumentType.HISTOGRAM,
    instrumentName: `${A2AT_PREFIX}${name}`,
    aggregation: {
      type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
      options: { boundaries: [...EXPLICIT_BUCKET_BOUNDARIES] },
    },
  }));
}

function clampTimer(millis: number): number {
  return Math.min(Math.max(0, millis), MAX_TIMER_MILLIS);
}

function batchExportTimeout(millis: number): number {
  return millis === 0 ? MAX_TIMER_MILLIS : clampTimer(millis);
}

function exporterTimeout(millis: number): number {
  return millis === 0 ? MAX_TIMER_MILLIS : millis;
}

function settledWithin(promise: Promise<unknown>, timeoutMillis: number): Promise<boolean> {
  const wait = clampTimer(timeoutMillis);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, wait);
    timer.unref?.();
    promise.then(
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      },
    );
  });
}

function createExporters(config: ResolvedSdkConfig): ExporterSet {
  const created: ShutdownExporter[] = [];
  const headers = Object.entries(config.headers);
  const certificate = config.protocol === "grpc" && config.endpoint.startsWith("https:")
    ? credentials.createSsl(config.trustedCertificateData, config.clientPrivateKeyData, config.clientCertificateData)
    : undefined;
  const metadata = headers.length > 0 ? new Metadata() : undefined;
  for (const [name, value] of headers) metadata?.set(name, value);
  const timeoutMillis = exporterTimeout(config.exportTimeoutMillis);
  const grpcOptions = {
    url: config.endpoint,
    ...(certificate ? { credentials: certificate } : {}),
    ...(metadata ? { metadata } : {}),
    timeoutMillis,
  };
  const httpBase = config.endpoint.replace(/\/+$/, "");
  const httpOptions = {
    headers: { ...config.headers },
    timeoutMillis,
    ...(config.endpoint.startsWith("https:") && (config.trustedCertificateData || config.clientCertificateData)
      ? { httpAgentOptions: {
          ...(config.trustedCertificateData ? { ca: config.trustedCertificateData } : {}),
          ...(config.clientCertificateData ? { cert: config.clientCertificateData } : {}),
          ...(config.clientPrivateKeyData ? { key: config.clientPrivateKeyData } : {}),
        } }
      : {}),
  };
  try {
    if (config.protocol === "grpc") {
      const traces = new GrpcTraceExporter(grpcOptions);
      created.push(traces);
      const metrics = new GrpcMetricExporter(grpcOptions);
      created.push(metrics);
      const logs = new GrpcLogExporter(grpcOptions);
      created.push(logs);
      return { traces, metrics, logs };
    }
    const traces = new HttpTraceExporter({ ...httpOptions, url: `${httpBase}/v1/traces` });
    created.push(traces);
    const metrics = new HttpMetricExporter({ ...httpOptions, url: `${httpBase}/v1/metrics` });
    created.push(metrics);
    const logs = new HttpLogExporter({ ...httpOptions, url: `${httpBase}/v1/logs` });
    created.push(logs);
    return { traces, metrics, logs };
  } catch (error) {
    void shutdownExporters(created);
    throw error;
  }
}

async function shutdownExporters(exporters: ShutdownExporter[]): Promise<void> {
  await Promise.allSettled(exporters.map((exporter) => Promise.resolve().then(() => exporter.shutdown())));
}

function createTraceSampler(config: ResolvedSdkConfig): Sampler {
  switch (config.sampler) {
    case "always_on":
      return new AlwaysOnSampler();
    case "always_off":
      return new AlwaysOffSampler();
    case "traceidratio":
      return new TraceIdRatioBasedSampler(config.samplerArg);
    case "parentbased_always_on":
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
    case "parentbased_always_off":
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case "parentbased_traceidratio":
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(config.samplerArg) });
  }
}

/**
 * Applies the options of an exporter update on top of the active ones. Only
 * omitted options keep their current value; batch options merge per field
 * and headers are replaced as a whole.
 */
function mergeOptions(active: SdkConfigOptions, update: SdkConfigOptions): SdkConfigOptions {
  const merged: SdkConfigOptions = { ...active, ...pruneUndefined(update) };
  if (update.spanBatch !== undefined) {
    merged.spanBatch = { ...(active.spanBatch ?? {}), ...pruneUndefined(update.spanBatch) };
  }
  if (update.logBatch !== undefined) {
    merged.logBatch = { ...(active.logBatch ?? {}), ...pruneUndefined(update.logBatch) };
  }
  return merged;
}

function pruneUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

/** Returns an SdkConfig of the same class that resolves the merged options. */
function withOptions(config: SdkConfig, options: SdkConfigOptions): SdkConfig {
  const copy = Object.create(Object.getPrototypeOf(config), Object.getOwnPropertyDescriptors(config)) as SdkConfig;
  Object.defineProperty(copy, "options", { value: options, enumerable: true, configurable: true, writable: true });
  return copy;
}

/** Lists the provider-fixed settings that differ between two resolved configs. */
function changedProviderSettings(left: ResolvedSdkConfig, right: ResolvedSdkConfig): string[] {
  const changed: string[] = [];
  for (const key of [
    "serviceName",
    "metricIntervalMillis",
    "histogramAggregation",
    "captureA2aPayloads",
    "redactSensitiveData",
    "sampler",
    "samplerArg",
  ] as const) {
    if (left[key] !== right[key]) changed.push(key);
  }
  for (const key of ["maxQueueSize", "maxExportBatchSize", "scheduleDelayMillis", "exportTimeoutMillis"] as const) {
    if (left.spanBatch[key] !== right.spanBatch[key]) changed.push(`spanBatch.${key}`);
    if (left.logBatch[key] !== right.logBatch[key]) changed.push(`logBatch.${key}`);
  }
  return changed;
}

/** Collapses an unknown error into one short single-line message. */
function diagnosticMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const flat = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!flat) return "exporter returned no error details";
  return flat.length > 512 ? `${flat.slice(0, 512)}…` : flat;
}

/**
 * Resolves service.instance.id from the default resource or the last matching
 * entry of OTEL_RESOURCE_ATTRIBUTES. '+' is preserved; %XX is decoded.
 */
export function resolveServiceInstanceId(envAttributes: string | undefined, existing?: unknown): string {
  let current: unknown = existing;
  if (envAttributes !== undefined && envAttributes !== null) {
    for (const attribute of String(envAttributes).split(",")) {
      const separator = attribute.indexOf("=");
      if (separator < 0) continue;
      if (attribute.slice(0, separator).trim() !== "service.instance.id") continue;
      try {
        current = decodeURIComponent(attribute.slice(separator + 1).trim().replace(/\+/g, "%2B"));
      } catch {
        current = undefined;
      }
    }
  }
  return typeof current === "string" && current.trim() !== "" && current.length <= 200
    ? current
    : randomUUID();
}

function sdkVersion(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    return typeof manifest.version === "string" && manifest.version ? manifest.version : "unknown";
  } catch {
    return "unknown";
  }
}
