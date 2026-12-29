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

import {
  context,
  SeverityNumber,
  SpanKind,
  trace,
  type AttributeValue,
  type Context,
  type Logger,
  type Meter,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type { LoggerProvider } from "@opentelemetry/sdk-logs";
import type { MeterProvider } from "@opentelemetry/sdk-metrics";
import type { TracerProvider } from "@opentelemetry/sdk-trace";
import {
  clean,
  cleanPayload,
  convertAttributes,
  convertGeneralLogAttributes,
  convertSignal,
  metricShortName,
  removeA2aPayloads,
  selectExtension,
} from "./_attributes.js";
import {
  resolveSpanDefinition,
  SIGNAL_CATALOG,
  type MetricDefinition,
  type SignalCatalog,
  type SignalDefinition,
} from "./definitions.js";
import { LogSeverity, SignalKind } from "./enums.js";
import { noopObservationSpan, ObservationSpan } from "./span.js";
import { describeRejection, ValidationFailure, warnRejected } from "./validation.js";

const A2AT_PREFIX = "gen_ai.agent.a2at.";
const A2A_OPERATION_NAME = "gen_ai.agent.a2a.operation.name";

/** Policy options applied when validating and exporting signals. */
export interface ObservabilityPolicy {
  /** Export A2A request/response attributes and message bodies. Defaults to true. */
  captureA2aPayloads?: boolean;
  /** Redact credentials and URL details. Defaults to false. */
  redactSensitiveData?: boolean;
}

/** Optional target for metric-to-trace correlation. */
export interface MetricOptions {
  span?: ObservationSpan | null;
  context?: Context;
}

/** Optional destination for structured logs. */
export interface LogOptions {
  span?: ObservationSpan;
  context?: Context;
}

/** Low-level providers owned by an SDK that created this facade. */
export interface ObservabilityProviders {
  tracerProvider?: TracerProvider;
  meterProvider?: MeterProvider;
  loggerProvider?: LoggerProvider;
}

/** Optional fields for general OpenTelemetry log records. */
export interface LogRecordOptions {
  eventName?: string;
  timestamp?: Date;
  exception?: Error;
  context?: Context;
}

export class Observability {
  private readonly histograms = new Map<string, ReturnType<Meter["createHistogram"]>>();
  private readonly counters = new Map<string, ReturnType<Meter["createCounter"]>>();
  private readonly captureA2aPayloads: boolean;
  private readonly redactSensitiveData: boolean;
  private readonly providers: ObservabilityProviders;

  constructor(
    private readonly tracer: Tracer,
    meter: Meter,
    private readonly logger: Logger,
    private readonly enabled: () => boolean,
    private readonly catalog: SignalCatalog = SIGNAL_CATALOG,
    policy: ObservabilityPolicy = {},
    providers: ObservabilityProviders = {},
  ) {
    this.captureA2aPayloads = policy.captureA2aPayloads ?? true;
    this.redactSensitiveData = policy.redactSensitiveData ?? false;
    this.providers = providers ?? {};
    for (const definition of catalog.metrics.values()) {
      if (definition.histogram) {
        this.histograms.set(definition.name, meter.createHistogram(definition.name, { unit: definition.unit }));
      } else {
        this.counters.set(definition.name, meter.createCounter(definition.name, { unit: definition.unit }));
      }
    }
  }

  /** Returns whether the facade currently accepts new signals. */
  isEnabled(): boolean {
    return this.enabled();
  }

  /** Returns the owning trace provider, or undefined for a standalone facade. */
  getTracerProvider(): TracerProvider | undefined {
    return this.providers.tracerProvider;
  }

  /** Returns the owning meter provider, or undefined for a standalone facade. */
  getMeterProvider(): MeterProvider | undefined {
    return this.providers.meterProvider;
  }

  /** Returns the owning logger provider, or undefined for a standalone facade. */
  getLoggerProvider(): LoggerProvider | undefined {
    return this.providers.loggerProvider;
  }

  /**
   * Adds configured A2A/A2A-T attributes to an existing recording span. The
   * caller owns the span lifecycle; this method neither creates nor ends it.
   */
  enrichA2ASpan(span: Span, name: string, attributes: Readonly<Record<string, unknown>>): boolean {
    if (!this.enabled() || !span || typeof span.isRecording !== "function" || !span.isRecording()) return false;
    if (typeof name !== "string" || !this.catalog.a2a.traceNames.has(name)) return false;
    try {
      const extension = selectExtension(attributes, this.catalog.spans, this.catalog);
      const definition = resolveSpanDefinition(this.catalog, name, extension);
      const converted = convertSignal(attributes, "S", definition, false, this.redactSensitiveData, this.catalog);
      span.setAttributes(removeA2aPayloads(converted, this.captureA2aPayloads, this.catalog));
      return true;
    } catch (error) {
      console.warn(`Observation A2A span attributes rejected ${describeRejection(error)}`);
      return false;
    }
  }

  /**
   * Borrows a recording A2A span for APIs that require an ObservationSpan.
   * Closing the returned handle never ends the underlying span.
   */
  borrowA2ASpan(
    span: Span,
    name: string,
    attributes: Readonly<Record<string, unknown>>,
  ): ObservationSpan | undefined {
    if (!this.enabled() || !span || typeof span.isRecording !== "function" || !span.isRecording()) return undefined;
    if (typeof name !== "string" || !this.catalog.a2a.traceNames.has(name)) return undefined;
    try {
      const extension = selectExtension(attributes, this.catalog.spans, this.catalog);
      const definition = resolveSpanDefinition(this.catalog, name, extension);
      const spanContext = trace.setSpan(context.active(), span);
      return new ObservationSpan(
        span,
        spanContext,
        definition,
        this.catalog,
        this.captureA2aPayloads,
        this.redactSensitiveData,
        false,
      );
    } catch (error) {
      console.warn(`Observation A2A span handle rejected ${describeRejection(error)}`);
      return undefined;
    }
  }

  /**
   * Starts a trace span with the current context as its parent. Streaming and
   * subscription event/end spans use the explicit parent or current context as
   * an ordinary parent; they are not root spans with links.
   */
  trace(
    name: string,
    kind: SignalKind | `${SpanKind}` | string,
    attributes: Readonly<Record<string, unknown>> = {},
    parent?: ObservationSpan,
  ): ObservationSpan {
    const current = context.active();
    if (!this.enabled()) return noopObservationSpan(this.catalog);
    try {
      if (typeof name !== "string") throw new ValidationFailure("INVALID_ARGUMENT");
      if (parent !== undefined && parent !== null && !(parent instanceof ObservationSpan)) {
        throw new ValidationFailure("INVALID_ARGUMENT");
      }
      const spanKind = spanKindFrom(kind);
      const isA2a = this.catalog.a2a.traceNames.has(name);
      let definition: SignalDefinition;
      if (isA2a) {
        const clientOnly = this.catalog.a2a.clientOnlyTraces.has(name);
        const serverOnly = this.catalog.a2a.serverOnlyTraces.has(name);
        if (
          (clientOnly && spanKind !== SpanKind.CLIENT) ||
          (serverOnly && spanKind !== SpanKind.SERVER) ||
          (!clientOnly && !serverOnly && spanKind !== SpanKind.CLIENT && spanKind !== SpanKind.SERVER)
        ) {
          throw new ValidationFailure("INVALID_KIND");
        }
        const extension = selectExtension(attributes, this.catalog.spans, this.catalog);
        definition = resolveSpanDefinition(this.catalog, name, extension);
      } else {
        // Resolve the name first so a misspelled signal reports UNKNOWN_SIGNAL,
        // not a misleading INVALID_KIND.
        const named = this.catalog.namedTrace(name);
        if (!named) throw new ValidationFailure("UNKNOWN_SIGNAL");
        if (spanKind !== SpanKind.INTERNAL) throw new ValidationFailure("INVALID_KIND");
        definition = named;
      }
      const converted = removeA2aPayloads(
        convertSignal(attributes, "S", definition, true, this.redactSensitiveData, this.catalog),
        this.captureA2aPayloads,
        this.catalog,
      );
      const parentContext = parent ? parent.context : current;
      const span = this.tracer.startSpan(
        name,
        { kind: spanKind, attributes: converted },
        parentContext,
      );
      return new ObservationSpan(
        span,
        trace.setSpan(parentContext, span),
        definition,
        this.catalog,
        this.captureA2aPayloads,
        this.redactSensitiveData,
        true,
      );
    } catch (error) {
      warnRejected("trace", error, name);
      return noopObservationSpan(this.catalog);
    }
  }

  /**
   * Records a configured counter or histogram value. The fourth argument may
   * be an ObservationSpan (PR4 form) or an options object with span/context.
   * Invalid values and dimensions are rejected without throwing.
   */
  metric(
    metricId: string,
    value: number,
    attributes: Readonly<Record<string, unknown>> = {},
    spanOrOptions?: ObservationSpan | MetricOptions | null,
  ): void {
    if (!this.enabled()) return;
    try {
      if (typeof metricId !== "string" || typeof value !== "number") throw new ValidationFailure("INVALID_ARGUMENT");
      let targetContext: Context = context.active();
      if (spanOrOptions instanceof ObservationSpan) {
        targetContext = spanOrOptions.context;
      } else if (spanOrOptions !== undefined && spanOrOptions !== null) {
        if (typeof spanOrOptions !== "object" || Array.isArray(spanOrOptions)) throw new ValidationFailure("INVALID_ARGUMENT");
        const options = spanOrOptions as MetricOptions;
        if (options.span !== undefined && options.span !== null) {
          if (!(options.span instanceof ObservationSpan)) throw new ValidationFailure("INVALID_ARGUMENT");
          targetContext = options.span.context;
        } else if (options.context !== undefined && options.context !== null) {
          if (!isContext(options.context)) throw new ValidationFailure("INVALID_ARGUMENT");
          targetContext = options.context;
        }
      }
      const definition = this.metricDefinition(metricId);
      if (!definition || (metricId.startsWith(A2AT_PREFIX) && definition.a2a)) {
        throw new ValidationFailure("UNKNOWN_SIGNAL");
      }
      if (!Number.isFinite(value) || value < 0) throw new ValidationFailure("INVALID_ARGUMENT");
      if (definition.integer && !Number.isSafeInteger(value)) throw new ValidationFailure("INVALID_ARGUMENT");
      let converted = convertAttributes(attributes, "M", definition.allowed, this.redactSensitiveData, this.catalog);
      if (definition.a2a) {
        if (!Object.hasOwn(converted, A2A_OPERATION_NAME)) {
          throw new ValidationFailure("MISSING_REQUIRED_ATTRIBUTE", A2A_OPERATION_NAME);
        }
        converted = { ...converted, "gen_ai.system": "a2a" };
      } else {
        for (const required of definition.required) {
          const declaredName = this.catalog.attributes.get(required)?.name ?? A2AT_PREFIX + required;
          const requiredValue = converted[declaredName];
          if (requiredValue === undefined || (typeof requiredValue === "string" && !requiredValue.trim())) {
            throw new ValidationFailure("MISSING_REQUIRED_ATTRIBUTE", declaredName);
          }
        }
      }
      if (definition.histogram) {
        this.histograms.get(definition.name)?.record(value, converted, targetContext);
      } else {
        this.counters.get(definition.name)?.add(value, converted, targetContext);
      }
    } catch (error) {
      warnRejected("metric", error, metricId);
    }
  }

  /** Emits a structured log record using the supplied span, context, or current context. */
  log(
    name: string,
    severity: LogSeverity | `${LogSeverity}` | string,
    body: string,
    attributes: Readonly<Record<string, unknown>> = {},
    options: LogOptions = {},
  ): void {
    if (!this.enabled()) return;
    try {
      if (typeof name !== "string" || typeof body !== "string") throw new ValidationFailure("INVALID_ARGUMENT");
      const opts = options ?? {};
      if (typeof opts !== "object" || Array.isArray(opts)) throw new ValidationFailure("INVALID_ARGUMENT");
      const spanOption = opts.span ?? undefined;
      const contextOption = opts.context ?? undefined;
      if (spanOption !== undefined && contextOption !== undefined) throw new ValidationFailure("INVALID_ARGUMENT");
      if (spanOption !== undefined && !(spanOption instanceof ObservationSpan)) {
        throw new ValidationFailure("INVALID_ARGUMENT");
      }
      if (contextOption !== undefined && !isContext(contextOption)) throw new ValidationFailure("INVALID_ARGUMENT");
      const { number: severityNumber, text: severityText } = severityFrom(severity);
      let definition: SignalDefinition | undefined;
      const isMessage = name === this.catalog.messageLog;
      if (isMessage) {
        definition = selectExtension(attributes, this.catalog.logs, this.catalog);
        if (!definition) throw new ValidationFailure("INVALID_EXTENSION");
      } else {
        definition = this.catalog.namedLog(name);
        if (!definition) throw new ValidationFailure("UNKNOWN_SIGNAL");
      }
      const converted = removeA2aPayloads(
        convertSignal(attributes, "L", definition, true, this.redactSensitiveData, this.catalog),
        this.captureA2aPayloads,
        this.catalog,
      );
      const logContext = spanOption ? spanOption.context : contextOption ?? context.active();
      const logBody = isMessage
        ? (this.captureA2aPayloads ? cleanPayload(body, this.redactSensitiveData) : "[REDACTED]")
        : clean(body, this.redactSensitiveData);
      this.logger.emit({
        eventName: name,
        severityNumber,
        severityText,
        body: logBody,
        attributes: converted,
        context: logContext,
      });
    } catch (error) {
      warnRejected("log", error, name);
    }
  }

  /**
   * Emits a general OpenTelemetry log record without applying a structured
   * signal schema. Sensitive keys are masked only when redaction is enabled.
   */
  logRecord(
    severity: LogSeverity | `${LogSeverity}` | string,
    body: string,
    attributes: Readonly<Record<string, unknown>> | null = {},
    options: LogRecordOptions = {},
  ): void {
    if (!this.enabled()) return;
    try {
      if (typeof body !== "string") throw new ValidationFailure("INVALID_ARGUMENT");
      const opts = options ?? {};
      if (typeof opts !== "object" || Array.isArray(opts)) throw new ValidationFailure("INVALID_ARGUMENT");
      const { number: severityNumber, text: severityText } = severityFrom(severity);
      if (opts.eventName !== undefined && opts.eventName !== null && typeof opts.eventName !== "string") {
        throw new ValidationFailure("INVALID_ARGUMENT");
      }
      if (
        opts.timestamp !== undefined && opts.timestamp !== null &&
        (!(opts.timestamp instanceof Date) || Number.isNaN(opts.timestamp.valueOf()))
      ) {
        throw new ValidationFailure("INVALID_ARGUMENT");
      }
      if (opts.exception !== undefined && opts.exception !== null && !(opts.exception instanceof Error)) {
        throw new ValidationFailure("INVALID_ARGUMENT");
      }
      if (opts.context !== undefined && opts.context !== null && !isContext(opts.context)) {
        throw new ValidationFailure("INVALID_ARGUMENT");
      }
      const converted = convertGeneralLogAttributes(attributes, this.redactSensitiveData) as Record<string, AttributeValue>;
      if (opts.exception) {
        const exceptionType = opts.exception.constructor?.name || opts.exception.name || "Error";
        const exceptionMessage = typeof opts.exception.message === "string" ? opts.exception.message : "";
        converted["exception.type"] = exceptionType;
        converted["exception.message"] = clean(
          exceptionMessage ? `${exceptionType}: ${exceptionMessage}` : exceptionType,
          this.redactSensitiveData,
        );
      }
      let eventName: string | undefined;
      if (opts.eventName !== undefined && opts.eventName !== null && opts.eventName.trim()) {
        eventName = clean(opts.eventName, this.redactSensitiveData);
      }
      this.logger.emit({
        ...(eventName !== undefined ? { eventName } : {}),
        ...(opts.timestamp !== undefined && opts.timestamp !== null ? { timestamp: opts.timestamp } : {}),
        severityNumber,
        severityText,
        body: clean(body, this.redactSensitiveData),
        attributes: converted,
        context: opts.context ?? context.active(),
      });
    } catch (error) {
      warnRejected("general_log", error);
    }
  }

  private metricDefinition(metricId: string): MetricDefinition | undefined {
    const short = metricShortName(metricId);
    const byAlias = this.catalog.metrics.get(short);
    if (byAlias) return byAlias;
    for (const metric of this.catalog.metrics.values()) if (metric.name === metricId) return metric;
    return undefined;
  }
}

function isContext(value: unknown): value is Context {
  return typeof value === "object" && value !== null &&
    typeof (value as Context).getValue === "function" &&
    typeof (value as Context).setValue === "function" &&
    typeof (value as Context).deleteValue === "function";
}

function spanKindFrom(kind: unknown): SpanKind {
  if (typeof kind === "number") {
    switch (kind) {
      case SpanKind.INTERNAL:
      case SpanKind.SERVER:
      case SpanKind.CLIENT:
      case SpanKind.PRODUCER:
      case SpanKind.CONSUMER:
        return kind;
      default:
        throw new ValidationFailure("INVALID_KIND");
    }
  }
  if (typeof kind !== "string") throw new ValidationFailure("INVALID_KIND");
  switch (kind.toUpperCase()) {
    case SignalKind.INTERNAL: return SpanKind.INTERNAL;
    case SignalKind.CLIENT: return SpanKind.CLIENT;
    case SignalKind.SERVER: return SpanKind.SERVER;
    case SignalKind.PRODUCER: return SpanKind.PRODUCER;
    case SignalKind.CONSUMER: return SpanKind.CONSUMER;
    default: throw new ValidationFailure("INVALID_KIND");
  }
}

const SEVERITY_NUMBERS: Readonly<Record<LogSeverity, SeverityNumber>> = {
  [LogSeverity.TRACE]: SeverityNumber.TRACE,
  [LogSeverity.DEBUG]: SeverityNumber.DEBUG,
  [LogSeverity.INFO]: SeverityNumber.INFO,
  [LogSeverity.WARN]: SeverityNumber.WARN,
  [LogSeverity.ERROR]: SeverityNumber.ERROR,
  [LogSeverity.FATAL]: SeverityNumber.FATAL,
};

function severityFrom(severity: unknown): { number: SeverityNumber; text: LogSeverity } {
  if (typeof severity !== "string") throw new ValidationFailure("INVALID_ARGUMENT");
  const text = severity.toUpperCase() as LogSeverity;
  const number = SEVERITY_NUMBERS[text];
  if (number === undefined) throw new ValidationFailure("INVALID_ARGUMENT");
  return { number, text };
}
