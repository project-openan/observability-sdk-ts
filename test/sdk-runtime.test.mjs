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

import assert from "node:assert/strict";
import test from "node:test";
import { context, logs, metrics, trace, TraceFlags } from "@opentelemetry/api";
import { ExportResultCode } from "@opentelemetry/core";
import { AggregationTemporality, DataPointType, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { SdkConfig } from "../dist/config.js";
import { Observability, ObservabilitySdk } from "../dist/index.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function resolved(overrides = {}) {
  return new SdkConfig({
    endpoint: "http://127.0.0.1:4317",
    protocol: "grpc",
    serviceName: "sdk-test",
    metricIntervalMillis: 3_600_000,
    exportTimeoutMillis: 2000,
    spanBatch: { scheduleDelayMillis: 3_600_000, exportTimeoutMillis: 2000 },
    logBatch: { scheduleDelayMillis: 3_600_000, exportTimeoutMillis: 2000 },
    ...overrides,
  }).resolve({});
}

function createFakeExporter(kind) {
  const state = {
    kind,
    mode: "success",
    exported: [],
    pending: [],
    shutdownCalls: 0,
    shutdownError: null,
    forceFlushCalls: 0,
  };
  const exporter = {
    export(items, callback) {
      state.exported.push(items);
      if (state.mode === "manual") {
        state.pending.push({ items, callback });
        return;
      }
      if (state.mode === "fail") {
        callback({ code: ExportResultCode.FAILED, error: new Error("synthetic export failure") });
        return;
      }
      callback({ code: ExportResultCode.SUCCESS });
    },
    forceFlush() {
      state.forceFlushCalls += 1;
      return Promise.resolve();
    },
    shutdown() {
      state.shutdownCalls += 1;
      if (state.shutdownError) return Promise.reject(state.shutdownError);
      return Promise.resolve();
    },
  };
  if (kind === "metric") {
    exporter.selectAggregationTemporality = () => AggregationTemporality.CUMULATIVE;
  }
  return { exporter, state };
}

function captureWarnings(t) {
  const original = console.warn;
  const messages = [];
  console.warn = (...args) => { messages.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = original; });
  return messages;
}

function createSdk(overrides = {}) {
  const traces = createFakeExporter("trace");
  const metrics = createFakeExporter("metric");
  const logs = createFakeExporter("log");
  const sdk = new ObservabilitySdk(resolved(overrides), {
    traces: traces.exporter,
    metrics: metrics.exporter,
    logs: logs.exporter,
  });
  return { sdk, traces, metrics, logs };
}

function record(sdk) {
  const span = sdk.getTracerProvider().getTracer("test").startSpan("raw-span");
  span.end();
  sdk.getLoggerProvider().getLogger("test").emit({ body: "recorded" });
  sdk.getMeterProvider().getMeter("test").createCounter("raw.counter").add(1);
}

async function waitFor(predicate, timeoutMillis = 3000) {
  const deadline = Date.now() + timeoutMillis;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition was not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("runtime status, versions, diagnostics, and provider getters are immutable snapshots", async (t) => {
  const { sdk, traces, metrics, logs } = createSdk();
  t.after(() => sdk.close());
  assert.deepEqual(sdk.runtimeStatus(), { enabled: true, closed: false, reconfiguring: false });
  assert.equal(Object.isFrozen(sdk.runtimeStatus()), true);
  const versions = sdk.signalDefinitionVersions();
  assert.deepEqual(versions, { a2at: "1.0.0", agent: "1.0.0", workflow: "1.0.0" });
  assert.equal(Object.isFrozen(versions), true);
  assert.throws(() => { versions.agent = "wrong"; }, TypeError);

  const summary = sdk.diagnosticSummary();
  assert.equal(summary.sdkVersion, "1.0.0");
  assert.equal(summary.endpointOrigin, "http://127.0.0.1:4317");
  assert.equal(summary.protocol, "grpc");
  assert.equal(summary.serviceName, "sdk-test");
  assert.equal(summary.metricInterval, "PT1H");
  assert.equal(summary.exportTimeout, "PT2S");
  assert.equal(summary.histogramAggregation, "explicit_bucket_histogram");
  assert.equal(summary.histogramAggregationSource, "default");
  assert.equal(summary.captureA2aPayloads, "true");
  assert.equal(summary.redactSensitiveData, "false");
  assert.equal(summary.sampler, "parentbased_always_on");
  assert.equal(summary.samplerSource, "default");
  assert.equal(summary.endpointSource, "builder");
  assert.equal(summary.serviceNameSource, "builder");
  assert.equal(summary.metricIntervalSource, "builder");
  assert.equal(summary.exportTimeoutSource, "builder");
  assert.equal(summary.protocolSource, "builder");
  assert.equal(summary.headersSource, "default");
  assert.equal(Object.isFrozen(summary), true);
  for (const value of Object.values(summary)) assert.equal(typeof value, "string");

  const failures = sdk.exportFailureCounts();
  assert.deepEqual(failures, { trace: 0, metric: 0, log: 0 });
  assert.equal(Object.isFrozen(failures), true);
  assert.equal(sdk.getTracerProvider(), sdk.traceProvider);
  assert.equal(sdk.getMeterProvider(), sdk.meterProvider);
  assert.equal(sdk.getLoggerProvider(), sdk.loggerProvider);
  assert.equal(sdk.observe().getTracerProvider(), sdk.getTracerProvider());
  assert.equal(sdk.observe().getMeterProvider(), sdk.getMeterProvider());
  assert.equal(sdk.observe().getLoggerProvider(), sdk.getLoggerProvider());

  sdk.setEnabled(false);
  assert.equal(sdk.isEnabled(), false);
  assert.equal(sdk.runtimeStatus().enabled, false);
  sdk.setEnabled(true);
  assert.equal(sdk.isEnabled(), true);

  const first = sdk.close();
  const second = sdk.close();
  assert.equal(first, second);
  await first;
  assert.equal(sdk.runtimeStatus().closed, true);
  assert.equal(sdk.runtimeStatus().enabled, true);
  assert.equal(sdk.isEnabled(), true);
  sdk.setEnabled(false);
  assert.equal(sdk.isEnabled(), false);
  assert.equal(sdk.runtimeStatus().enabled, false);
  sdk.setEnabled(true);
  assert.equal(sdk.isEnabled(), true);
  assert.equal(traces.state.shutdownCalls, 1);
  assert.equal(metrics.state.shutdownCalls, 1);
  assert.equal(logs.state.shutdownCalls, 1);
  await sdk.close();
  assert.equal(traces.state.shutdownCalls, 1);
});

test("standalone Observability keeps optional provider getters undefined", () => {
  const facade = new Observability(
    trace.getTracer("test"),
    metrics.getMeter("test"),
    logs.getLogger("test"),
    () => true,
  );
  assert.equal(facade.getTracerProvider(), undefined);
  assert.equal(facade.getMeterProvider(), undefined);
  assert.equal(facade.getLoggerProvider(), undefined);
});

test("SDK instrumentation scope name matches Java across traces, metrics, and logs", async (t) => {
  const { sdk, traces, metrics: metricExports, logs: logExports } = createSdk();
  t.after(() => sdk.close());
  const observe = sdk.observe();
  const task = { "extension.name": "task-t", "task.type": "diagnosis" };
  observe.trace("SendMessage", "CLIENT", { "operation.name": "SendMessage" }).end();
  observe.log("message", "INFO", "completed", task);
  observe.metric("task.count", 1, { "task.type": "diagnosis" });
  assert.equal(await sdk.flush(2000), true);

  const exportedSpans = traces.state.exported.flat();
  const exportedLogs = logExports.state.exported.flat();
  const scopeMetrics = metricExports.state.exported.flatMap((resource) => resource.scopeMetrics);
  assert.ok(exportedSpans.length > 0);
  assert.ok(exportedLogs.length > 0);
  assert.ok(scopeMetrics.length > 0);
  assert.deepEqual(
    [...new Set(exportedSpans.map((span) => span.instrumentationScope.name))],
    ["a2at.observability"],
  );
  assert.deepEqual(
    [...new Set(exportedLogs.map((record) => record.instrumentationScope.name))],
    ["a2at.observability"],
  );
  assert.deepEqual(
    [...new Set(scopeMetrics.map((scope) => scope.scope.name))],
    ["a2at.observability"],
  );
});

test("trace sampler configuration controls exported spans and preserves parent-based decisions", async (t) => {
  const cases = [
    { sampler: "always_on", samplerArg: 1, expectRoot: true },
    { sampler: "always_off", samplerArg: 1, expectRoot: false },
    { sampler: "traceidratio", samplerArg: 0, expectRoot: false },
    { sampler: "traceidratio", samplerArg: 1, expectRoot: true },
    { sampler: "parentbased_always_on", samplerArg: 1, expectRoot: true },
    { sampler: "parentbased_always_off", samplerArg: 1, expectRoot: false },
    { sampler: "parentbased_traceidratio", samplerArg: 0, expectRoot: false },
    { sampler: "parentbased_traceidratio", samplerArg: 1, expectRoot: true },
  ];
  for (const { sampler, samplerArg, expectRoot } of cases) {
    const { sdk, traces } = createSdk({ sampler, samplerArg });
    try {
      const span = sdk.getTracerProvider().getTracer("test").startSpan("root");
      span.end();
      assert.equal(await sdk.flush(2000), true, sampler);
      assert.equal(traces.state.exported.flat().length, expectRoot ? 1 : 0, sampler);
    } finally {
      await sdk.close();
    }
  }

  const { sdk, traces } = createSdk({ sampler: "parentbased_always_off" });
  t.after(() => sdk.close());
  const parentContext = trace.setSpanContext(context.active(), {
    traceId: "0123456789abcdef0123456789abcdef",
    spanId: "0123456789abcdef",
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
  const child = sdk.getTracerProvider().getTracer("test").startSpan(
    "child-of-sampled-remote",
    undefined,
    parentContext,
  );
  child.end();
  assert.equal(await sdk.flush(2000), true);
  const exported = traces.state.exported.flat();
  assert.equal(exported.length, 1);
  assert.equal(exported[0].name, "child-of-sampled-remote");
});

test("flush reports exporter failures per signal and counts are never reset", async (t) => {
  const { sdk, traces, metrics, logs } = createSdk();
  t.after(() => sdk.close());
  traces.state.mode = "fail";
  metrics.state.mode = "fail";
  logs.state.mode = "fail";
  record(sdk);
  assert.equal(await sdk.flush(2000), false);
  const failed = sdk.exportFailureCounts();
  assert.ok(failed.trace > 0);
  assert.ok(failed.metric > 0);
  assert.ok(failed.log > 0);
  assert.equal(Object.isFrozen(failed), true);
  assert.throws(() => { failed.trace = 0; }, TypeError);

  traces.state.mode = "success";
  metrics.state.mode = "success";
  logs.state.mode = "success";
  record(sdk);
  assert.equal(await sdk.flush(2000), true);
  assert.deepEqual(sdk.exportFailureCounts(), failed);
  assert.equal(await sdk.flush(2000), true);
  assert.deepEqual(sdk.exportFailureCounts(), failed);
});

test("flush honors its timeout and succeeds once a delayed export completes", async (t) => {
  const { sdk, traces } = createSdk();
  t.after(() => sdk.close());
  traces.state.mode = "manual";
  record(sdk);
  const started = Date.now();
  assert.equal(await sdk.flush(60), false);
  assert.ok(Date.now() - started < 1500);
  await waitFor(() => traces.state.pending.length === 1);
  traces.state.pending.shift().callback({ code: ExportResultCode.SUCCESS });
  assert.equal(await sdk.flush(2000), true);
  assert.deepEqual(sdk.exportFailureCounts(), { trace: 0, metric: 0, log: 0 });
});

test("updateExporters rejects provider-fixed changes and invalid configuration", async (t) => {
  const { sdk } = createSdk();
  t.after(() => sdk.close());
  const initial = sdk.diagnosticSummary();
  const rejected = [
    { serviceName: "different" },
    { metricIntervalMillis: 7_200_000 },
    { histogramAggregation: "base2_exponential_bucket_histogram" },
    { captureA2aPayloads: false },
    { redactSensitiveData: true },
    { sampler: "always_off" },
    { spanBatch: { scheduleDelayMillis: 1000, exportTimeoutMillis: 2000 } },
    { logBatch: { scheduleDelayMillis: 2000, exportTimeoutMillis: 2000 } },
  ];
  for (const overrides of rejected) {
    assert.equal(await sdk.updateExporters(resolved(overrides)), false, JSON.stringify(overrides));
    assert.equal(sdk.runtimeStatus().reconfiguring, false);
    assert.equal(sdk.diagnosticSummary().serviceName, initial.serviceName);
    assert.equal(sdk.diagnosticSummary().histogramAggregation, initial.histogramAggregation);
    assert.equal(sdk.diagnosticSummary().captureA2aPayloads, initial.captureA2aPayloads);
  }
  assert.equal(await sdk.updateExporters({ protocol: "http/json" }), false);
  assert.equal(sdk.runtimeStatus().reconfiguring, false);
  assert.equal(await sdk.updateExporters(null), false);
  assert.equal(sdk.runtimeStatus().reconfiguring, false);

  const ratio = createSdk({ sampler: "traceidratio", samplerArg: 0.5 });
  t.after(() => ratio.sdk.close());
  assert.equal(await ratio.sdk.updateExporters(resolved({ sampler: "traceidratio", samplerArg: 0.25 })), false);
  assert.equal(await ratio.sdk.updateExporters(resolved({ sampler: "traceidratio", samplerArg: 0.5 })), true);
});

test("updateExporters installs new exporters, ignores enabled, and reports old shutdown failures", async (t) => {
  const { sdk, traces, metrics, logs } = createSdk();
  t.after(() => sdk.close());
  const update = resolved({ endpoint: "http://127.0.0.1:4417", enabled: false });
  assert.equal(await sdk.updateExporters(update), true);
  assert.equal(sdk.diagnosticSummary().endpointOrigin, "http://127.0.0.1:4417");
  assert.equal(sdk.isEnabled(), true);
  assert.equal(sdk.runtimeStatus().enabled, true);
  assert.equal(traces.state.shutdownCalls, 1);
  assert.equal(metrics.state.shutdownCalls, 1);
  assert.equal(logs.state.shutdownCalls, 1);
  assert.equal(sdk.runtimeStatus().reconfiguring, false);
  await sdk.close();
  assert.equal(await sdk.updateExporters(resolved({ endpoint: "http://127.0.0.1:4418" })), false);
});

test("setEnabled gates observe signals end to end and runtimeStatus reflects the switch", async (t) => {
  const { sdk, traces, metrics, logs } = createSdk();
  t.after(() => sdk.close());
  const observe = sdk.observe();
  const task = { "extension.name": "task-t", "task.type": "diagnosis" };
  const emit = () => {
    const span = observe.trace("SendMessage", "CLIENT", { "operation.name": "SendMessage" });
    observe.log("message", "INFO", "completed", task);
    observe.metric("task.count", 1, { "task.type": "diagnosis" });
    return span;
  };

  sdk.setEnabled(false);
  assert.deepEqual(sdk.runtimeStatus(), { enabled: false, closed: false, reconfiguring: false });
  const disabled = emit();
  assert.equal(disabled.valid, false);
  assert.equal(disabled.spanContextInfo, undefined);
  disabled.end();
  assert.equal(await sdk.flush(2000), true);
  assert.equal(traces.state.exported.length, 0);
  assert.equal(logs.state.exported.length, 0);
  assert.equal(metrics.state.exported.length, 0);
  assert.deepEqual(sdk.exportFailureCounts(), { trace: 0, metric: 0, log: 0 });

  sdk.setEnabled(true);
  assert.deepEqual(sdk.runtimeStatus(), { enabled: true, closed: false, reconfiguring: false });
  const enabled = emit();
  assert.equal(enabled.valid, true);
  enabled.end();
  assert.equal(await sdk.flush(2000), true);
  assert.equal(traces.state.exported.flat().length, 1);
  assert.equal(logs.state.exported.flat().length, 1);
  assert.ok(metrics.state.exported.flatMap((resource) => resource.scopeMetrics).length > 0);

  sdk.setEnabled(false);
  const disabledAgain = emit();
  assert.equal(disabledAgain.valid, false);
  disabledAgain.end();
  assert.equal(await sdk.flush(2000), true);
  assert.equal(traces.state.exported.flat().length, 1);
  assert.equal(logs.state.exported.flat().length, 1);
  assert.equal(sdk.runtimeStatus().enabled, false);
  assert.throws(() => sdk.setEnabled("true"), TypeError);
});

test("updateExporters keeps active exporters when replacement exporters cannot be built", async (t) => {
  class UnbuildableExporterConfig extends SdkConfig {
    resolve(environ = {}) {
      return { ...super.resolve(environ), protocol: "http/protobuf", endpoint: "not a valid url" };
    }
  }
  const { sdk, traces, metrics, logs } = createSdk();
  t.after(() => sdk.close());
  const before = sdk.diagnosticSummary();
  const broken = new UnbuildableExporterConfig({
    endpoint: "http://127.0.0.1:4317",
    protocol: "grpc",
    serviceName: "sdk-test",
    metricIntervalMillis: 3_600_000,
    exportTimeoutMillis: 2000,
    spanBatch: { scheduleDelayMillis: 3_600_000, exportTimeoutMillis: 2000 },
    logBatch: { scheduleDelayMillis: 3_600_000, exportTimeoutMillis: 2000 },
  });

  assert.equal(await sdk.updateExporters(broken), false);
  assert.equal(sdk.runtimeStatus().reconfiguring, false);
  assert.deepEqual(sdk.diagnosticSummary(), before);
  assert.equal(sdk.spanExporter.holder.exporter, traces.exporter);
  assert.equal(sdk.metricExporter.holder.exporter, metrics.exporter);
  assert.equal(sdk.logExporter.holder.exporter, logs.exporter);
  assert.equal(traces.state.shutdownCalls, 0);
  assert.equal(metrics.state.shutdownCalls, 0);
  assert.equal(logs.state.shutdownCalls, 0);
  record(sdk);
  assert.equal(await sdk.flush(2000), true);
  assert.equal(traces.state.exported.flat().length, 1);
});

test("updateExporters installs replacements even when an old exporter fails to shut down", async (t) => {
  const { sdk, traces, metrics, logs } = createSdk();
  t.after(() => sdk.close());
  traces.state.shutdownError = new Error("synthetic trace shutdown failure");
  assert.equal(await sdk.updateExporters(resolved({ endpoint: "http://127.0.0.1:4417" })), false);
  assert.equal(sdk.runtimeStatus().reconfiguring, false);
  assert.equal(sdk.diagnosticSummary().endpointOrigin, "http://127.0.0.1:4417");
  assert.equal(traces.state.shutdownCalls, 1);
  assert.equal(metrics.state.shutdownCalls, 1);
  assert.equal(logs.state.shutdownCalls, 1);
  assert.notEqual(sdk.spanExporter.holder.exporter, traces.exporter);
  assert.notEqual(sdk.metricExporter.holder.exporter, metrics.exporter);
  assert.notEqual(sdk.logExporter.holder.exporter, logs.exporter);
});

test("a second updateExporters call fails while the first is reconfiguring", async (t) => {
  const { sdk, traces } = createSdk();
  t.after(() => sdk.close());
  traces.state.mode = "manual";
  record(sdk);
  const first = sdk.updateExporters(resolved({ endpoint: "http://127.0.0.1:4417" }));
  await waitFor(() => traces.state.pending.length === 1);
  assert.equal(sdk.runtimeStatus().reconfiguring, true);
  assert.equal(await sdk.updateExporters(resolved({ endpoint: "http://127.0.0.1:4418" })), false);
  traces.state.pending.shift().callback({ code: ExportResultCode.SUCCESS });
  assert.equal(await first, true);
  assert.equal(sdk.runtimeStatus().reconfiguring, false);
  assert.equal(sdk.diagnosticSummary().endpointOrigin, "http://127.0.0.1:4417");
});

test("close during updateExporters shuts down the replacement without installing it", async (t) => {
  const { sdk, traces } = createSdk();
  t.after(() => sdk.close());
  traces.state.mode = "manual";
  record(sdk);
  const update = sdk.updateExporters(resolved({ endpoint: "http://127.0.0.1:4417" }));
  await waitFor(() => traces.state.pending.length === 1);
  const closing = sdk.close();
  assert.equal(sdk.runtimeStatus().closed, true);
  traces.state.pending.shift().callback({ code: ExportResultCode.SUCCESS });
  assert.equal(await update, false);
  await closing;
  assert.equal(sdk.diagnosticSummary().endpointOrigin, "http://127.0.0.1:4317");
  assert.equal(sdk.spanExporter.holder.exporter, traces.exporter);
  assert.equal(sdk.runtimeStatus().reconfiguring, false);
  assert.equal(sdk.runtimeStatus().closed, true);
});

test("updateExporters merges a partial update with the active exporter options", async (t) => {
  const { sdk } = createSdk();
  t.after(() => sdk.close());
  assert.equal(await sdk.updateExporters(resolved({
    endpoint: "http://127.0.0.1:4417",
    protocol: "http/protobuf",
    headers: { "x-test": "first" },
  })), true);
  // Only the fields that are set are replaced; the endpoint and protocol stay active.
  assert.equal(await sdk.updateExporters(new SdkConfig({ headers: { "x-test": "second" } })), true);
  const summary = sdk.diagnosticSummary();
  assert.equal(summary.endpointOrigin, "http://127.0.0.1:4417");
  assert.equal(summary.protocol, "http/protobuf");
  assert.equal(summary.serviceName, "sdk-test");
  assert.equal(sdk.runtimeStatus().reconfiguring, false);
});

test("exporter update and close diagnostics name the failure without echoing secrets", async (t) => {
  const warnings = captureWarnings(t);
  const { sdk, traces, logs } = createSdk();
  assert.equal(await sdk.updateExporters(new SdkConfig({ endpoint: "http://user:secret@127.0.0.1:4317" })), false);
  assert.equal(warnings.at(-1),
    'Observation exporter update failed reason=INVALID_CONFIG error="Invalid OTLP endpoint (option "endpoint"): ' +
    'user information is not allowed; pass credentials through headers"');
  assert.equal(warnings.at(-1).includes("secret"), false);

  // Buffered records that fail to export during close are reported once per signal
  // and never reject; an exporter whose shutdown fails still rejects.
  traces.state.mode = "fail";
  logs.state.shutdownError = new Error("synthetic log shutdown failure");
  record(sdk);
  await assert.rejects(sdk.close(), /synthetic log shutdown failure/);
  assert.equal(sdk.runtimeStatus().closed, true);
  assert.equal(traces.state.shutdownCalls, 1);
  assert.equal(logs.state.shutdownCalls, 1);
  const text = warnings.join("\n");
  assert.match(text, /Observation export failed during close signal=trace: buffered records were dropped/);
  assert.doesNotMatch(text, /signal=metric: buffered records/);
  assert.doesNotMatch(text, /signal=log: buffered records/);
  // close() is idempotent and keeps reporting the same shutdown failure.
  await assert.rejects(sdk.close(), /synthetic log shutdown failure/);
  assert.equal(logs.state.shutdownCalls, 1);
});

test("close succeeds when buffered records export cleanly and is idempotent", async (t) => {
  const warnings = captureWarnings(t);
  const { sdk, traces, metrics, logs } = createSdk();
  record(sdk);
  await sdk.close();
  await sdk.close();
  assert.equal(sdk.runtimeStatus().closed, true);
  assert.equal(traces.state.shutdownCalls, 1);
  assert.equal(metrics.state.shutdownCalls, 1);
  assert.equal(logs.state.shutdownCalls, 1);
  assert.equal(warnings.join("\n").includes("during close"), false);
});

test("histogramAggregation selects explicit seconds buckets or exponential histograms", async (t) => {
  for (const aggregation of ["explicit_bucket_histogram", "base2_exponential_bucket_histogram"]) {
    const { sdk } = createSdk({ histogramAggregation: aggregation });
    t.after(() => sdk.close());
    const inMemory = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    await sdk.metricExporter.replace(inMemory);
    const histogram = sdk.getMeterProvider().getMeter("test").createHistogram(
      "gen_ai.agent.a2at.task.duration",
      { unit: "s" },
    );
    histogram.record(0.042, { "task.type": "diagnosis", "task.object": "demo" });
    assert.equal(await sdk.flush(2000), true);
    const metrics = inMemory.getMetrics().flatMap((resource) =>
      resource.scopeMetrics.flatMap((scope) => scope.metrics));
    const metric = metrics.find((item) => item.descriptor.name.endsWith("task.duration"));
    assert.ok(metric, aggregation);
    assert.equal(metric.descriptor.name, "gen_ai.agent.a2at.task.duration");
    assert.equal(metric.descriptor.unit, "s");
    if (aggregation === "base2_exponential_bucket_histogram") {
      assert.equal(metric.dataPointType, DataPointType.EXPONENTIAL_HISTOGRAM);
    } else {
      assert.equal(metric.dataPointType, DataPointType.HISTOGRAM);
      const point = metric.dataPoints[0];
      assert.equal(point.value.count, 1);
      assert.equal(point.value.sum, 0.042);
      const boundaries = point.value.buckets.boundaries;
      assert.ok(boundaries.includes(0.001));
      assert.ok(boundaries.includes(0.05));
      assert.ok(boundaries.includes(3600));
      assert.equal(boundaries.includes(5000), false);
    }
    const other = aggregation === "explicit_bucket_histogram"
      ? "base2_exponential_bucket_histogram"
      : "explicit_bucket_histogram";
    assert.equal(await sdk.updateExporters(resolved({ histogramAggregation: other })), false);
  }
});

test("start shares one resource across providers and keeps the configured service.name", async (t) => {
  const previous = process.env.OTEL_RESOURCE_ATTRIBUTES;
  const previousServiceName = process.env.OTEL_SERVICE_NAME;
  t.after(() => {
    if (previous === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
    else process.env.OTEL_RESOURCE_ATTRIBUTES = previous;
    if (previousServiceName === undefined) delete process.env.OTEL_SERVICE_NAME;
    else process.env.OTEL_SERVICE_NAME = previousServiceName;
  });
  delete process.env.OTEL_SERVICE_NAME;
  process.env.OTEL_RESOURCE_ATTRIBUTES = "service.name=env-name,service.instance.id=node%2Fa+b,service.instance.id=last";
  const sdk = ObservabilitySdk.start({
    endpoint: "http://127.0.0.1:4317",
    protocol: "grpc",
    serviceName: "configured",
    metricIntervalMillis: 3_600_000,
  });
  try {
    const traceAttributes = sdk.traceProvider._resource.attributes;
    const meterAttributes = sdk.meterProvider._sharedState.resource.attributes;
    const loggerAttributes = sdk.loggerProvider._sharedState.resource.attributes;
    for (const attributes of [traceAttributes, meterAttributes, loggerAttributes]) {
      assert.equal(attributes["service.name"], "configured");
      assert.equal(attributes["service.instance.id"], "last");
    }
    assert.equal(traceAttributes["service.instance.id"], meterAttributes["service.instance.id"]);
    assert.equal(traceAttributes["service.instance.id"], loggerAttributes["service.instance.id"]);
  } finally {
    await sdk.close();
  }
  process.env.OTEL_RESOURCE_ATTRIBUTES = `service.instance.id=${"x".repeat(201)}`;
  const fallback = ObservabilitySdk.start({
    endpoint: "http://127.0.0.1:4317",
    protocol: "grpc",
    serviceName: "configured",
    metricIntervalMillis: 3_600_000,
  });
  try {
    const id = fallback.traceProvider._resource.attributes["service.instance.id"];
    assert.match(id, UUID);
    assert.equal(fallback.meterProvider._sharedState.resource.attributes["service.instance.id"], id);
    assert.equal(fallback.loggerProvider._sharedState.resource.attributes["service.instance.id"], id);
  } finally {
    await fallback.close();
  }
  assert.throws(() => ObservabilitySdk.start(null), TypeError);
});
