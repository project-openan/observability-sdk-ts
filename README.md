# OpenAN Observability SDK for TypeScript

English | [简体中文](README.zh-CN.md)

The OpenAN Observability SDK records A2A/A2A-T, Workflow, and Agent traces, metrics, and logs. It validates signal names and attributes, maps them to OpenTelemetry data, and exports telemetry to an OpenTelemetry Collector over OTLP.

## Documentation

- [Documentation index](doc/en/README.md)
- [Development guide](doc/en/development-guide.md)
- [Configuration guide](doc/en/configuration.md)
- [Signal catalog](doc/en/signal-catalog.md)
- [API reference](doc/en/api-reference.md)
- [OpenTelemetry mapping](doc/en/otel-mapping.md)
- [Durable tasks and webhooks](doc/en/durable-task-context.md)
- [Operations and verification](doc/en/operations.md)
- [A2A adapter integration guide](doc/en/a2a-integration.md)

## Alignment and module boundaries

This package targets behavioral parity with the Java core SDK v1.0.0 (`observability-sdk-java/observability-sdk`, including the bundled `observability/zh/*.yaml` signal definitions):

- The three YAML files under [src/config](src/config) are byte-for-byte copies of the Java v1.0.0 Chinese resources (`a2at.yaml`, `agent.yaml`, `workflow.yaml`, version `1.0.0`).
- Validation, attribute conversion, redaction, A2A payload policy, diagnostic reasons, metric dimensions, config resolution, instance identity, runtime lifecycle, histogram views, and exporter replacement follow the Java core behavior.
- SDK-created traces, metrics, and logs use the `a2at.observability` instrumentation scope name, matching Java.
- Java's `observability-sdk-log4j2` appender and Java-specific A2A adapter modules (`observability-sdk-a2a-java`) are **not** ported into the core. The optional in-repo `openan-observability-sdk-a2a` package (see the [A2A adapter integration guide](doc/en/a2a-integration.md)) observes the official A2A JavaScript SDK through its `A2APlugin` hooks and keeps the core independent of A2A. Portable core capabilities for other external OpenTelemetry/A2A implementations are provided: `enrichA2ASpan`, `borrowA2ASpan`, `A2AStreamCancellation`, and low-level provider getters.
- Parity is behavioral, not a source-level clone. TypeScript uses promise-based lifecycle calls, plain option objects, and callback-based context scoping; the current OpenTelemetry JS Metrics SDK does not export exemplars. See the [Java to TypeScript API mapping](doc/en/api-reference.md) and the known limitations there before porting Java code.

## Signal coverage

| Category | Traces | Metrics | Logs |
|---|---|---|---|
| A2A / A2A-T | A2A messages, tasks, streaming and subscription spans; Task-T, Negotiation-T, Notification-T, Authorization-T | A2A operation/streaming metrics and seven A2A-T metrics (task, negotiation, notification, authorization) | A2A-T message events |
| Workflow | Workflow and step spans | Workflow duration/count and step duration/count | Workflow and step events |
| Agent | Agent substep spans | Substep duration/count and token usage counters | `agent.lcm` and substep events |

The bundled catalog contains 65 attributes, 17 metrics, 5 log names, and 19 trace names (16 A2A protocol names plus `workflow`, `step.<name>`, and `substep.<name>`). Signal definitions ship with the SDK in [src/config](src/config). All three configuration versions are `1.0.0`; see the [Signal catalog](doc/en/signal-catalog.md) for coverage, units, and extension rules.

**Duration metrics are expressed in seconds** (YAML `unit: s`): `gen_ai.client.operation.duration`, `gen_ai.agent.a2a.streaming.duration`, `task.duration`, `authorization.duration`, `workflow.duration`, `step.duration`, and `substep.duration`. For example, a 42-second task uses the value `42`, not `42000`. Configuration durations in the TypeScript API (`metricIntervalMillis`, `exportTimeoutMillis`, batch fields) remain milliseconds.

## Requirements and install

- Node.js 22.15 or later
- OTLP Collector accepting gRPC on port 4317 or HTTP/protobuf on port 4318

<pre><code>npm install openan-observability-sdk</code></pre>

The package is not published to npm yet. Until it is, build a tarball from a checkout and install that file:

<pre><code>npm pack
npm install ./openan-observability-sdk-&lt;version&gt;.tgz</code></pre>

The package is ESM-only. The project that imports it needs `"type": "module"` in its `package.json` (or another ESM setting, such as `.mts` files or a bundler that resolves ESM); a CommonJS project cannot `require()` it.

## Quick start

<pre><code>import { LogSeverity, ObservabilitySdk, SignalKind } from "openan-observability-sdk";

const sdk = ObservabilitySdk.start({
  serviceName: "diagnosis-agent",
  endpoint: "http://localhost:4317",
  protocol: "grpc",
});

const observe = sdk.observe();
const task = { "extension.name": "task-t", "task.type": "diagnosis" };

const span = observe.trace("SendMessage", SignalKind.CLIENT, task);
await span.makeCurrent(async () =&gt; {
  observe.log("message", LogSeverity.INFO, "diagnosis completed", task, { span });
  const result = { "task.type": "diagnosis", "task.status": "completed" };
  // Duration metrics use seconds.
  observe.metric("task.duration", 42, result, span);
  observe.metric("task.count", 1, result, span);
  span.ok();
});
span.end();

if (!(await sdk.flush())) {
  throw new Error("OTLP flush failed or timed out");
}
await sdk.close();</code></pre>

`ObservationSpan.makeCurrent(callback)` runs synchronous or asynchronous work with the span active in OpenTelemetry context. `ObservationSpan.error()` marks the span as failed without an exception. `ObservationSpan.error(error)` marks it as failed and adds an `exception` event containing only `exception.type` and the cleaned `exception.message`; it does not call `recordException` and never exports a stack trace. When redaction is enabled, the message is sanitized.

The optional fourth argument to `observe.metric` accepts either an `ObservationSpan` or an options object (`{ span }` or `{ context }`). The context is passed to the OpenTelemetry JS Metrics API for exemplar sampling, but **the current OpenTelemetry JS Metrics SDK does not export exemplars**. This is a JS SDK limitation, not a change to the Java behavior.

## Streaming and subscription spans

`SendStreamingMessage-event`, `SendStreamingMessage-end`, `SubscribeToTask-event`, and `SubscribeToTask-end` are ordinary spans:

- With an explicit parent (`observe.trace(name, kind, attributes, parent)`) they are children of that span.
- Otherwise they use the current active context as their parent.
- With no valid context they naturally become root spans.
- They never force `ROOT_CONTEXT` and never add a Span Link to the caller.

Extension selection follows Java `Definitions.span`:

| Span | `extension.name` | Attributes |
|---|---|---|
| `SendMessage`, `SendStreamingMessage` | optional | A2A span attributes merged with the selected extension's attributes |
| `SendStreamingMessage-event`, `SendStreamingMessage-end`, `SendPushNotification` | optional | base set plus `extension.name` only; the extension's other attributes are not allowed |
| `SubscribeToTask-event`, `SubscribeToTask-end`, `SubscribeToTask`, other A2A names | not supported | base set |

Event spans (`SendStreamingMessage-event`, `SubscribeToTask-event`) use the `stream_event_attributes` set, which includes `streaming-event`, task status, and artifact fields. `-end` spans without an extension use the generic A2A span attribute set. `GetExtendedAgentCard` and `SendPushNotification` are client-only; all other listed operations accept CLIENT or SERVER, and event/end spans accept both.

## Workflow and agent signals

<pre><code>import { LogSeverity, ObservabilitySdk, SignalKind } from "openan-observability-sdk";

const sdk = ObservabilitySdk.start();
const observe = sdk.observe();
const workflow = {
  "workflow.id": "wf-001",
  "workflow.type": "fault-diagnosis",
  "workflow.status": "running",
  "workflow.automated": false,
};
const span = observe.trace("workflow", SignalKind.INTERNAL, workflow);
await span.makeCurrent(async () =&gt; {
  observe.metric("workflow.duration", 42, {
    "workflow.type": "fault-diagnosis",
    "workflow.status": "completed",
  }, span);
  observe.metric("workflow.count", 1, {
    "workflow.type": "fault-diagnosis",
    "workflow.status": "completed",
    "workflow.automated": false,
  }, span);
  observe.log("workflow", LogSeverity.INFO, "workflow completed", {
    ...workflow,
    "workflow.status": "completed",
  }, { span });
  span.ok();
});
span.end();
await sdk.close();</code></pre>

Version 1.0.0 adds boolean automation attributes: `workflow.automated` (workflow trace/log/metric), `workflow.step.automated` (step trace/log only), and `substep.automated` (substep trace/log only). The `agent.lcm` log records Agent lifecycle events (`gen_ai.agent.name`, `agent.role`, `agent.skills`, `agent.state`). Extensions also accept terminal fields on traces and logs: `task.status`, `notification.result`, and `authorization.result`. Authorization metrics are `authorization.count` and `authorization.duration`, and both require `authorization.stage`; the old preauthorize/execute metrics are removed.

## A2A-T extensions

[`examples/extensions.ts`](examples/extensions.ts) exports spans, structured `message` logs, and metrics for all four A2A-T extensions (`task-t`, `negotiation-t`, `notification-t`, and `authorization-t`). It also submits four intentionally invalid samples that are rejected with diagnostics instead of being exported.

## Low-level A2A integration

For external A2A implementations that own their spans:

- `observe.enrichA2ASpan(span, name, attributes): boolean` validates attributes against the same Java span rules and writes them to an existing recording A2A span. It does not create or end the span and does not enforce required fields. It returns `false` for disabled SDKs, non-recording spans, non-A2A names, or rejected attributes.
- `observe.borrowA2ASpan(span, name, attributes): ObservationSpan | undefined` returns a handle for an existing recording A2A span. Closing the handle never ends the underlying span. Its `context` contains the borrowed span, and its `attributes()` updates use the selected definition. The owner controls the lifetime; attributes written after the owner ends the span cannot be exported.
- `A2AStreamCancellation.makeCurrent(extension?)` marks a synchronous stream cancellation scope. When a `SERVER` span named `SendStreamingMessage-end` starts inside that scope, the processor adds `gen_ai.agent.a2a.operation.name=SendStreamingMessage`, `a2a.stream.cancelled=true`, and, for a known extension, `gen_ai.agent.a2at.extension.name`. `ObservabilitySdk` registers this processor automatically.
- `sdk.getTracerProvider()`, `sdk.getMeterProvider()`, and `sdk.getLoggerProvider()` expose the SDK-owned providers for third-party instrumentation. The `observe` facade exposes the same three getters and returns the same provider instances; a standalone `new Observability(...)` facade returns `undefined` from them. SDK-created telemetry uses the `a2at.observability` scope; third-party instrumentation chooses its own scope name and controls its own enablement and lifecycle.

See [examples/low_level_a2a.ts](examples/low_level_a2a.ts).

The optional in-repo `openan-observability-sdk-a2a` package (in `a2a/`) records calls from the official A2A JavaScript SDK through its `A2APlugin` hooks, without changing the core package. It is not published separately on npm and requires an `@a2a-js/sdk` build with the plugins entry point; published 1.3.0 alone does not provide `A2APlugin`. See the [A2A adapter integration guide](doc/en/a2a-integration.md) for the pinned local SDK preparation, client and server registration, and recorded content.

## Trace context propagation

`TraceContextPropagation` provides W3C Trace Context helpers:

- `inject(carrier, setter?)` injects the active context; `inject(context, carrier, setter?)` injects a captured context.
- `extract(carrier, getter?)` extracts from `ROOT_CONTEXT`, so an unrelated worker context is never inherited. With no valid headers it returns `ROOT_CONTEXT`.
- `extractToCurrent(carrier, getter?)` extracts from the current active context and attaches the result until the returned scope is disposed.
- `runWithExtracted(carrier, callback, getter?)` runs a callback with the root-extracted context.
- `capture()` returns the active context; `wrap(context, task)` returns a function that runs the task with that context and restores the previous one afterwards.
- `wrapConsumer(context, callback)` and `wrapBiConsumer(context, callback)` return one- and two-argument callbacks that run with the captured context and restore the previous context, including when the callback throws.
- `wrapExecutor(executor)` returns an executor whose `execute(task)` captures the active context at each call (submission time), mirroring Java `TraceContextPropagation.wrap(Executor)`. The task runs with that captured context and the worker context is restored afterwards.

<pre><code>const span = observe.trace("SendMessage", SignalKind.CLIENT, {
  "extension.name": "task-t",
  "task.type": "diagnosis",
});
const executor = TraceContextPropagation.wrapExecutor({
  execute: (task) =&gt; setImmediate(task),
});
await span.makeCurrent(async () =&gt; {
  executor.execute(() =&gt; {
    // The span context captured by execute() is active here.
    observe.log("message", LogSeverity.INFO, "worker ran", {
      "extension.name": "task-t",
      "task.type": "diagnosis",
    });
  });
});
span.end();</code></pre>

`TaskTraceContext` stores only `traceparent` and `tracestate` for durable tasks:

<pre><code>import { TaskTraceContext } from "openan-observability-sdk";

const saved = TaskTraceContext.capture(span.context); // or omit to use the active context
if (saved) {
  // saved.headers is a frozen map containing only W3C trace headers
  const restored = saved.restore(); // remote context, independent of the worker context
  // run downstream work with restored, for example via context.with(restored, ...)
}</code></pre>

`TaskTraceContext.fromHeaders(headers)` validates stored headers, ignores all other fields (baggage, authorization, task data), and returns `undefined` when no valid span context is present.

## Log bridge

`OpenanLogBridge` (also available through the `createLogBridge(observe, options)` factory) adapts any logging framework to the SDK's log signals without adding a dependency. It mirrors the Java Log4j2 appender's marker filtering, MDC-as-attributes, remote trace fallback, and structured/general modes:

- `new OpenanLogBridge(observe, { eventName, general?, marker? })`: `eventName` is the configured log name (`message`, `workflow`, `step`, `substep`, `agent.lcm`, or a custom general event name). `general: true` uses `observe.logRecord` (general log with timestamp and exception); the default structured mode uses `observe.log` (configured signal rules, no timestamp or exception). When `marker` is set, `emit` only forwards records whose `record.marker` equals it; the convenience methods (`trace` ... `fatal`) attach the configured marker by default.
- `emit({ severity, body, attributes?, timestamp?, exception?, context?, marker? })` returns `true` when the record was accepted by the bridge (marker matched and SDK enabled) and `false` when it was filtered or the SDK is disabled. Malformed bridge input throws `TypeError`; attribute rejection inside the SDK keeps its existing non-throwing behavior and logs the usual `Observation ... rejected` warning.
- `trace/debug/info/warn/error/fatal(body, attributes?, { timestamp?, exception?, context?, marker? })` are shortcuts that map to `TRACE` ... `FATAL`; any other severity string (case-insensitive) maps to `TRACE`, like the Java appender's fallback.

Attributes are shallow-copied and `traceId`/`spanId` are always removed from the exported attributes. If both are valid lowercase W3C hex IDs (32 and 16 characters), the bridge builds a remote sampled `SpanContext` and attaches it to the log context. In structured mode that remote context overrides the active span. In general mode an active span in the supplied `context` (or the active context) wins, and the remote context is used only when no span is active, matching the Java appender. In general mode `timestamp` and `exception` are forwarded to `logRecord`; structured mode ignores them because `observe.log` does not accept them. `context` may carry an explicit OpenTelemetry context; it defaults to the active context. Closing the SDK is handled like the facade itself: `isEnabled()` stays `true`, so `emit` returns `true` and the record is dropped by the SDK without throwing.

<pre><code>import { OpenanLogBridge } from "openan-observability-sdk";

const bridge = new OpenanLogBridge(observe, {
  eventName: "workflow",
  marker: "OPENAN",
});
bridge.info("workflow started", {
  "workflow.id": "wf-1",
  "workflow.type": "diagnosis",
  "workflow.status": "RUNNING",
});
</code></pre>

A complete runnable example covering both modes, marker filtering, the remote-trace fallback, and timestamp/exception forwarding is in [examples/log_bridge.ts](examples/log_bridge.ts).

Framework recipes are in [examples/pino_log_bridge.ts](examples/pino_log_bridge.ts) and [examples/winston_log_bridge.ts](examples/winston_log_bridge.ts) (both loggers are optional development dependencies of this repository). The pino example adapts a destination stream and the winston example adapts a transport; both map framework fields to log attributes, forward timestamps and exceptions only in general mode, and use markers to keep non-opted-in records out of OpenAN.

## OTLP configuration

Durations in the TypeScript configuration API are milliseconds. Explicit `SdkConfig` options take precedence over nonblank environment values, which take precedence over defaults; each option is resolved independently. Explicit `headers` replace the environment header set rather than merging with it. Trace sampler values follow OpenTelemetry fallback behavior rather than throwing on invalid input; see [Trace sampling](#trace-sampling).

| Field | Environment variable | Default |
|---|---|---|
| `endpoint` | `OTEL_EXPORTER_OTLP_ENDPOINT` | gRPC: `http://localhost:4317`; HTTP/protobuf: `http://localhost:4318` |
| `protocol` | `OTEL_EXPORTER_OTLP_PROTOCOL` | `grpc`; also supports `http/protobuf` |
| `sampler` | `OTEL_TRACES_SAMPLER` | `parentbased_always_on`; also supports `always_on`, `always_off`, `traceidratio`, `parentbased_always_off`, and `parentbased_traceidratio` |
| `samplerArg` | `OTEL_TRACES_SAMPLER_ARG` | `1.0` for ratio samplers; ignored by the other samplers |
| `serviceName` | `OTEL_SERVICE_NAME` | `unknown_service` |
| `metricIntervalMillis` | `OTEL_METRIC_EXPORT_INTERVAL` | `60000` |
| `exportTimeoutMillis` | `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000`; `0` means no exporter deadline |
| `headers` | `OTEL_EXPORTER_OTLP_HEADERS` | no request headers |
| `trustedCertificate` | `OTEL_EXPORTER_OTLP_CERTIFICATE` | system trust store; file path to a PEM bundle or DER X.509 CA; HTTPS only |
| `clientCertificate` + `clientPrivateKey` | — | none; PEM certificate and private key file paths; both required; HTTPS only |
| `enabled` | — | `true` |
| `histogramAggregation` | `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION` | `explicit_bucket_histogram`; also supports `base2_exponential_bucket_histogram` |
| `captureA2aPayloads` | — | `true` |
| `redactSensitiveData` | — | `false` |
| `spanBatch` | — | queue 2048, batch 512, delay 5000 ms, export timeout 30000 ms |
| `logBatch` | — | queue 2048, batch 512, delay 1000 ms, export timeout 30000 ms |

`metricIntervalMillis` must be a positive safe integer (`>= 1`). `exportTimeoutMillis` must be a non-negative safe integer; `0` means no exporter deadline. `spanBatch` and `logBatch` accept `maxQueueSize`, `maxExportBatchSize`, `scheduleDelayMillis`, and `exportTimeoutMillis`; queue and batch sizes must be positive safe integers, batch size must not exceed queue size, and delays/timeouts must be non-negative finite numbers (`0` is allowed). For HTTP/protobuf, provide the Collector base URL; the SDK appends `/v1/traces`, `/v1/metrics`, and `/v1/logs`. Mutual TLS requires both client certificate and private key. Custom trust or client certificates require an HTTPS endpoint.

Environment header values use `%XX` decoding and `+` is decoded as a space (Java `URLDecoder` semantics). Values passed through `SdkConfig.headers` are raw. Header names are normalized to lowercase; duplicates after normalization, invalid names, and control characters are rejected with value-free messages.

`histogramAggregation`:

- `explicit_bucket_histogram` (default) configures fixed explicit boundaries in **seconds** `[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600]` for the five A2A-T duration metrics (`task`, `authorization`, `workflow`, `step`, `substep`).
- `base2_exponential_bucket_histogram` configures every histogram instrument as an exponential histogram.

The setting is case-insensitive. TypeScript accepts it as the explicit `histogramAggregation` option as well as through `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION`; Java exposes it through the environment only.

### Trace sampling

`sampler` and `samplerArg` configure the OpenTelemetry JS `TracerProvider` sampler from `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG`, or from explicit options. Supported names are `always_on`, `always_off`, `traceidratio`, `parentbased_always_on` (default), `parentbased_always_off`, and `parentbased_traceidratio`. Names are case-insensitive; the JS SDK does not implement `jaeger_remote` or `xray`. Sampling affects traces only, not metrics or logs.

`samplerArg` is a finite ratio in `[0, 1]` (explicit option: number; environment: base-10 number, including scientific notation). It defaults to `1.0` and is read only when the resolved sampler is `traceidratio` or `parentbased_traceidratio`; other samplers ignore it. `0` samples nothing, `1` samples everything, and intermediate ratios sample by trace ID. Parent-based samplers inherit the sampled flag from a valid parent span context.

An unrecognized sampler name or invalid ratio logs an OpenTelemetry diagnostic warning and falls back to `parentbased_always_on` or `1.0` instead of throwing; an invalid explicit value falls back to the default, not to the environment value. `sampler` and `samplerArg` are fixed at startup and changes are rejected by `updateExporters`. `diagnosticSummary()` always reports `sampler` and `samplerSource`, and for ratio samplers also `samplerArg` and `samplerArgSource`. The Java core SDK v1.0.0 does not expose a sampler option.

### Instance identity

The trace, metric, and log providers share one resource. `service.instance.id` is resolved like Java:

1. Start from the default resource's `service.instance.id` when present.
2. Scan `OTEL_RESOURCE_ATTRIBUTES` left to right; the last `service.instance.id` entry wins.
3. Trim the raw value, preserve `+`, and decode `%XX` sequences.
4. Fall back to a random UUID when the result is blank, fails decoding, or exceeds 200 characters.

`service.name` is always the configured `serviceName` (explicit option or `OTEL_SERVICE_NAME`, default `unknown_service`). A `service.name` entry in `OTEL_RESOURCE_ATTRIBUTES` never overrides it.

The resolved instance identity is fixed at startup and is not changed by `updateExporters`.

### Runtime and diagnostics

- `sdk.isEnabled()` and `sdk.runtimeStatus()` reflect the configured recording switch only. `runtimeStatus()` returns a frozen `{ enabled, closed, reconfiguring }` snapshot. `setEnabled()` works even after `close()`, and `close()` does not force `enabled` to false. New signals are skipped whenever the switch is off.
- `sdk.signalDefinitionVersions()` returns a frozen `{ a2at: "1.0.0", agent: "1.0.0", workflow: "1.0.0" }`.
- `sdk.diagnosticSummary()` returns a frozen string map with the Java `SdkConfig` keys plus the TypeScript sampler keys: `endpointOrigin`, `protocol`, `serviceName`, `metricInterval`, `exportTimeout`, `histogramAggregation`, `captureA2aPayloads`, `redactSensitiveData`, `sampler`, `endpointSource`, `protocolSource`, `serviceNameSource`, `metricIntervalSource`, `exportTimeoutSource`, `headersSource`, `histogramAggregationSource`, `samplerSource`, and `sdkVersion`. For ratio samplers it also includes `samplerArg` and `samplerArgSource`. `endpointOrigin` keeps the configured raw authority (`scheme://authority`, preserving host casing and explicit default ports) rather than a URL-normalized origin. `metricInterval` and `exportTimeout` use Java `Duration.toString()` style, for example `PT1M`, `PT1H`, `PT10S`, `PT1M30S`, and `PT0S`. For provider-fixed diagnostic fields (`serviceName`, `metricInterval`, `histogramAggregation`, `sampler`, `samplerArg`), the reported sources remain the startup sources after `updateExporters`; export-setting sources reflect the active configuration. `sdkVersion` is read from `package.json` and is `"unknown"` when unavailable. Endpoint paths, headers, and TLS material are omitted.
- `sdk.exportFailureCounts()` returns frozen cumulative failed export batches `{ trace, metric, log }`. Counts are never reset by `flush()` or `updateExporters()`.
- `sdk.flush(timeoutMillis?)` / `sdk.forceFlush(timeoutMillis?)` return `false` when a provider's `forceFlush` fails or exceeds the timeout, or when an exporter has failed since the previous flush. `sdk.close()` is idempotent, flushes/shuts down providers, and retires every exporter; export failures during the final flush are reported as `Observation export failed during close ...` warnings, while any other shutdown failure rejects the returned promise.

`SdkConfig.diagnosticSummary(environ?)` returns the same string-keyed configuration summary without the SDK version or provider source overrides. Duration values use Java `Duration.toString()` style: `60000` ms is `PT1M`, `3600000` ms is `PT1H`, `10000` ms is `PT10S`, `90000` ms is `PT1M30S`, and `0` ms is `PT0S`.

### Replacing exporters

`sdk.updateExporters(config)` builds replacement exporters, flushes the current providers, and swaps the exporters used by the existing trace, metric, and log pipelines. Options that are not set keep the active exporter configuration, so a partial update such as `{ headers }` only replaces the headers. It returns `false` when the SDK is closed or already reconfiguring, when the configuration cannot be resolved, when exporter construction fails, when provider-fixed settings differ, when the pre-swap provider flush fails or exceeds its timeout, or when the SDK closes during that flush; every failed update also writes one `Observation exporter update failed reason=<REASON>` warning that names the cause without echoing secrets. Only `endpoint`, `protocol`, `headers`, `exportTimeoutMillis`, and TLS credentials may change. Provider-fixed settings are `serviceName`, `metricIntervalMillis`, `histogramAggregation`, `captureA2aPayloads`, `redactSensitiveData`, `spanBatch`, `logBatch`, `sampler`, and `samplerArg`. `enabled` is neither compared nor applied.


If the SDK closes while the pre-swap flush is in progress, the replacement exporters are shut down and the update fails without installing them. After installation, a failure to shut down an old exporter makes the update return `false`, but the replacement remains active; `diagnosticSummary()` reports the active configuration. In-flight exports are allowed to finish before a retired exporter is shut down.

## Redaction, payloads, and validation

- `redactSensitiveData` defaults to `false`. Only when it is `true` are credential patterns and URL user/query details masked in structured attributes, log bodies, general log attributes, and exception messages. Cleaning always enforces length limits: 2048 characters for normal strings and 16384 for A2A request/response payloads and message log bodies. Payload cleaning preserves quotes, for example `{"token":"[REDACTED]"}`.
- `captureA2aPayloads` defaults to `true`. When `false`, `gen_ai.agent.a2a.request` and `gen_ai.agent.a2a.response` are removed from traces, span attribute updates, enrichment, and structured logs (after validating the complete input), and `message` log bodies become the literal `[REDACTED]`. Other logs, general log bodies, and exception messages are unaffected.
- General logs (`logRecord`) accept string, boolean, safe integer, finite number, and string array attributes. When redaction is enabled, keys matching the Java `SENSITIVE_KEY` pattern are masked as a whole value with `[REDACTED]`. Empty/blank keys, null/undefined values, non-finite numbers, unsafe integers, and unsupported types reject the whole record.
- Invalid structured signals never throw to the caller. Diagnostics contain only a fixed reason: `UNKNOWN_SIGNAL`, `INVALID_KIND`, `INVALID_ATTRIBUTE`, `INVALID_TYPE`, `INVALID_VALUE`, `MISSING_REQUIRED_ATTRIBUTE`, `INVALID_EXTENSION`, `INVALID_ARGUMENT`, or `INTERNAL_ERROR`. Attribute values and names from the caller are not logged.
- `gen_ai.system` accepts and is written only as lowercase `a2a`. A2A metrics require `operation.name` and are written with `gen_ai.system=a2a`; A2A metric names must not use the `gen_ai.agent.a2at.` prefix. Non-A2A metric required dimensions must exist and must not be blank strings. Integer metrics require safe JavaScript integers; negative, `NaN`, and infinite values are rejected.
- Log records only export `exception.type` and `exception.message` for exceptions; stack traces are never exported. `logRecord` supports `eventName`, `timestamp` (JavaScript `Date`), `exception`, and `context`.

## SignalNames and bundled definitions

`SignalNames` is an exported frozen namespace object with `Trace`, `Metric`, `Log`, and `Attribute` groups. The constants match Java `SignalNames` exactly: 19 trace constants (including `step.`, `substep.`, and `workflow`), 17 metrics, 5 logs, and 65 attributes.

<pre><code>import { SignalNames } from "openan-observability-sdk";

observe.metric(SignalNames.Metric.TASK_DURATION, 42, { "task.type": "diagnosis" });
observe.log(SignalNames.Log.AGENT_LCM, "INFO", "agent online", {
  "gen_ai.agent.name": "diagnosis-agent",
  "agent.state": "online",
});</code></pre>

The YAML catalog is loaded at runtime from the package's `config` directory. Signal definitions are versioned (`1.0.0`); see [doc/en/development-guide.md](doc/en/development-guide.md) for maintenance and parity tests.

## Development and tests

<pre><code>npm run typecheck
npm run build
npm run typecheck:examples
npm test
npm run test:identity
npm run check:docs
npm run check:signals</code></pre>

The examples import the package by name, so `npm run build` must run before `npm run typecheck:examples` to produce the `dist` declarations.

### Running the examples
After `npm run build`, run an example directly with Node and a Collector listening on the endpoint the example uses (`http://localhost:4318` unless the example says otherwise). Node 22.6 through 23.5 needs the type-stripping flag; later versions do not:
<pre><code>node --experimental-strip-types examples/task_t_http.ts</code></pre>
`examples/extensions.ts` also prints its rejection diagnostics when no Collector is listening, but its final `flush()` then fails and the example exits with `Flush failed or timed out`.
`npm test` builds the package and runs the `node:test` suite in `test/*.test.mjs` without an external Collector; the HTTP/protobuf test starts a local loopback HTTP server. `npm run test:identity` is a separate instance-identity smoke script. Tests cover YAML parity, signal validation, streaming parent/child semantics, extension rules, payload/redaction behavior, general logs and exceptions, metrics, config/environment handling including PEM/DER CA and client TLS validation, HTTP exporter paths and headers, runtime lifecycle and enable toggles, exporter replacement and failure paths, instance identity, instrumentation scope and provider getters, Java-style diagnostics, propagation wrappers, `TaskTraceContext`, `A2AStreamCancellation`, and the Collector smoke helpers (config generation, argument building, probe matrix, NDJSON parsing, and signal lookup).

Real-chain integration smoke tests are opt-in and never required by `npm test`:

<pre><code>npm run test:collector   # real Docker Collector: OTLP HTTP/protobuf + gRPC over plaintext, TLS, and mTLS
npm run test:security    # real Docker Collector: TLS/mTLS/hostname rejection, auth headers, recovery, flush timeout
npm run test:integration # both in order</code></pre>

`npm run test:collector` requires Docker with the cached `otel/opentelemetry-collector:0.139.0` image (or `OPENAN_COLLECTOR_IMAGE`) and OpenSSL (`openssl` on `PATH`, `OPENSSL_BIN`, or Git for Windows' bundled `openssl.exe`). It generates a throwaway CA, server, and client certificate in a temporary directory, starts one Collector with six OTLP receivers, exports a trace, a counter, and a log through the public `ObservabilitySdk` for every mode, and asserts the JSON written by the Collector `file` exporter. `npm run test:security` uses the same prerequisites and image: it starts one core Collector with plaintext, TLS, mTLS, and `localhost`-only receivers, then proves that exports to a not-yet-running Collector fail fast and succeed at the same endpoint once it is up; that the correct CA, hostname, and client certificate work over HTTP/protobuf; that a wrong CA, a hostname mismatch, a missing client certificate, and a client certificate from a second, unrelated CA are rejected over both HTTP/protobuf and gRPC without any telemetry reaching the Collector; that a mismatched client certificate/key pair is rejected by the SDK; that `Authorization: Bearer` and a custom `x-openan-api-key` header configured through `headers` reach a local HTTPS authentication gateway in front of the Collector while missing or wrong values are answered with 401 and never forwarded; and that `flush()` with a short timeout returns `false` in bounded time when a receiver accepts connections but never responds. The bearer check uses a local gateway because the cached core Collector image does not ship the contrib `bearertokenauth` extension; [examples/collector/collector-auth-tls-config.yaml](examples/collector/collector-auth-tls-config.yaml) shows the contrib deployment shape and [examples/collector/collector-config.yaml](examples/collector/collector-config.yaml) a plaintext local Collector, both ready to run with Docker. The container, certificates, and output are removed on exit (`-- --keep` keeps the temporary directory; `-- --strict` turns a missing prerequisite into a failure instead of `SKIP`). Neither smoke test publishes anything or changes the package version.


`npm run check:docs` verifies local Markdown links. `npm run check:signals` compares the three bundled YAML files byte-for-byte with a Java checkout (the sibling `../observability-sdk-java` by default; pass another path or set `JAVA_SDK_ROOT`). CI runs these checks, type checks, builds, core and adapter tests on Node 22 and 24, and the adapter consumer smoke test on Node 24.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
