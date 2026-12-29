# API reference

[简体中文](../zh/API参考.md) · [Development guide](development-guide.md) · [Configuration guide](configuration.md) · [Signal catalog](signal-catalog.md) · [OpenTelemetry mapping](otel-mapping.md) · [Durable tasks and webhooks](durable-task-context.md) · [Operations](operations.md)

## Compatibility

The TypeScript SDK targets behavioral parity with the Java core SDK v1.0.0. Signal definitions are the byte-identical Java `observability/zh/*.yaml` files (`a2at`, `agent`, `workflow`, version `1.0.0`). SDK-created traces, metrics, and logs use the `a2at.observability` instrumentation scope name. Java's `observability-sdk-a2a-java` adapter modules and `observability-sdk-log4j2` appender are outside this package; see the optional [A2A adapter](#a2a-adapter). The Log4j2 appender is replaced by the framework-agnostic [`OpenanLogBridge`](#log-bridge) exported from this package. The exported API keeps TypeScript names; it is not a source-level clone of Java. See the [Java to TypeScript API mapping](#java-to-typescript-api-mapping) for idiom differences and [Known limitations](#known-limitations) for capabilities that differ.

## Start and manage the SDK

`ObservabilitySdk.start(config?)` resolves explicit options and the supported OpenTelemetry environment variables, creates trace, metric, and log providers, and returns an SDK instance. Node.js 22.15 or later is required by the OpenTelemetry packages used by this release. `start(null)` throws a `TypeError`.

- `sdk.observe()` returns the `Observability` facade.
- `observe.getTracerProvider()`, `observe.getMeterProvider()`, and `observe.getLoggerProvider()` return the same provider instances as the corresponding `sdk` getters. A standalone `new Observability(...)` facade returns `undefined` from them.
- `sdk.setEnabled(value)` changes the recording switch. It is allowed after `close()`.
- `sdk.isEnabled()` reflects only the recording switch, including after `close()`. It is not a delivery-health indicator.
- `sdk.runtimeStatus()` returns a frozen `{ enabled, closed, reconfiguring }` snapshot.
- `sdk.signalDefinitionVersions()` returns a frozen `{ a2at: "1.0.0", agent: "1.0.0", workflow: "1.0.0" }`.
- `sdk.diagnosticSummary()` returns a frozen string map: `endpointOrigin`, `protocol`, `serviceName`, `metricInterval`, `exportTimeout`, `histogramAggregation`, `captureA2aPayloads`, `redactSensitiveData`, `sampler`, `endpointSource`, `protocolSource`, `serviceNameSource`, `metricIntervalSource`, `exportTimeoutSource`, `headersSource`, `histogramAggregationSource`, `samplerSource`, and `sdkVersion`. When the sampler is a ratio sampler, the map also contains `samplerArg` and `samplerArgSource`. `endpointOrigin` keeps the configured raw authority (`scheme://authority`, preserving host casing and explicit default ports), not a URL-normalized origin. `metricInterval` and `exportTimeout` use Java `Duration.toString()` style, for example `PT1M`, `PT1H`, `PT10S`, `PT1M30S`, and `PT0S`. Sources are `builder`, `environment`, or `default`. For provider-fixed diagnostic fields (`serviceName`, `metricInterval`, `histogramAggregation`, `sampler`, `samplerArg`), the reported sources remain the startup sources after `updateExporters`; export-setting sources reflect the active configuration. `sdkVersion` is read from `package.json` and is `"unknown"` when unavailable. Endpoint paths, header values, and TLS material are never included.
- `sdk.exportFailureCounts()` returns a frozen `{ trace, metric, log }` of cumulative failed export batches. The counts are never reset by flush or exporter updates. Queue drops, rejected inputs, and failures that never reach an exporter are not counted.
- `sdk.flush(timeoutMillis?)` and `sdk.forceFlush(timeoutMillis?)` flush all providers and return `false` when a provider flush fails or exceeds the timeout, or when an exporter failed since the previous flush. Default timeout is 30000 ms; `timeoutMillis` must be a finite non-negative number, otherwise a `TypeError` is thrown. A flush updates the failure baseline used by the next flush; it never resets `exportFailureCounts()`.
- `sdk.close()` flushes and shuts down providers and retires every exporter. It is idempotent, returns the same promise on repeated calls, and does not change the configured `enabled` switch. Export failures during the final flush are reported as `Observation export failed during close signal=<trace|metric|log>: buffered records were dropped` warnings and do not reject, because the buffered records are dropped anyway. Any other provider or exporter shutdown failure rejects the returned promise.
- `sdk.updateExporters(config)` replaces the exporters used by existing pipelines; see below.
- `sdk.getTracerProvider()`, `sdk.getMeterProvider()`, and `sdk.getLoggerProvider()` return the SDK-owned OpenTelemetry providers for third-party instrumentation. SDK-created telemetry uses scope `a2at.observability`; third-party instrumentation chooses its own scope name and controls its enablement and lifecycle.

## Configuration

Pass `SdkConfigOptions` to `ObservabilitySdk.start` or construct `new SdkConfig(options)`. `config.resolve(environ?)` returns the resolved configuration; `config.diagnosticSummary(environ?)` returns the string-keyed diagnostic summary. Explicit options override nonblank environment values, which override defaults; each option resolves independently. Explicit `headers` replace the environment header set rather than merging with it. Configuration durations are milliseconds; metric instruments use the YAML units (all duration metrics use seconds). Trace sampler settings are the exception to throwing configuration errors: invalid sampler names or ratio arguments emit a diagnostic warning and fall back to defaults, as described below.

| Option | Environment variable | Default | Notes |
|---|---|---|---|
| `endpoint` | `OTEL_EXPORTER_OTLP_ENDPOINT` | protocol-dependent | Collector base URL. HTTP(S) only, with a host and no user info, query, or fragment; trailing slashes are trimmed. HTTP/protobuf adds `/v1/traces`, `/v1/metrics`, and `/v1/logs`. |
| `protocol` | `OTEL_EXPORTER_OTLP_PROTOCOL` | `grpc` | Case-insensitive; supports `grpc` and `http/protobuf`. |
| `sampler` | `OTEL_TRACES_SAMPLER` | `parentbased_always_on` | Case-insensitive sampler name: `always_on`, `always_off`, `traceidratio`, `parentbased_always_on`, `parentbased_always_off`, or `parentbased_traceidratio`. Invalid values warn and fall back to `parentbased_always_on`. Fixed at startup. |
| `samplerArg` | `OTEL_TRACES_SAMPLER_ARG` | `1.0` | Finite ratio in `[0, 1]` for `traceidratio` and `parentbased_traceidratio`; ignored and normalized to `1.0` for other samplers. Invalid or out-of-range values warn and fall back to `1.0`. Explicit option is a number; environment parsing accepts base-10 numbers, including scientific notation. Fixed at startup. |
| `serviceName` | `OTEL_SERVICE_NAME` | `unknown_service` | Must be a nonblank string. Sets resource attribute `service.name` and always overrides `OTEL_RESOURCE_ATTRIBUTES` `service.name`. |
| `metricIntervalMillis` | `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | Positive safe integer (`>= 1`). |
| `exportTimeoutMillis` | `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000` | Non-negative safe integer; `0` means no exporter deadline. For periodic metrics, the effective reader timeout is bounded by `metricIntervalMillis`. |
| `headers` | `OTEL_EXPORTER_OTLP_HEADERS` | environment headers or empty | Explicit values are raw and replace the environment header set. Names are normalized to lowercase; duplicate normalized names, invalid names, and control characters are rejected. |
| `trustedCertificate` | `OTEL_EXPORTER_OTLP_CERTIFICATE` | system trust store | File path to a PEM bundle or DER X.509 CA certificate for HTTPS Collector TLS. |
| `clientCertificate`, `clientPrivateKey` | — | unset | PEM certificate and private key file paths for mutual TLS; both are required together and require HTTPS. |
| `enabled` | — | `true` | Initial recording state. |
| `histogramAggregation` | `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION` | `explicit_bucket_histogram` | Also supports `base2_exponential_bucket_histogram`; case-insensitive. TypeScript accepts an explicit option as well as the environment variable. |
| `captureA2aPayloads` | — | `true` | When false, omits A2A request/response attributes and replaces message log bodies with `[REDACTED]`. |
| `redactSensitiveData` | — | `false` | When true, masks credentials and URL user/query details. |
| `spanBatch`, `logBatch` | — | queue `2048`, batch `512` | Each accepts `maxQueueSize`, `maxExportBatchSize`, `scheduleDelayMillis` (defaults 5000 / 1000), and `exportTimeoutMillis` (default 30000). Queue and batch sizes must be positive safe integers with batch size no larger than queue size; delays and timeouts must be non-negative finite numbers, and zero is allowed. |

Environment header values use `%XX` decoding and `+` as space (Java `URLDecoder` semantics). Explicit header values are not decoded. Configuration errors name the setting without echoing caller values.

`histogramAggregation=explicit_bucket_histogram` installs fixed explicit boundaries in seconds `[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600]` for `gen_ai.agent.a2at.{task,authorization,workflow,step,substep}.duration`; the A2A protocol duration histograms keep the OpenTelemetry JS SDK default aggregation. `base2_exponential_bucket_histogram` applies exponential histogram aggregation to every histogram instrument.

Sources are reported as `builder` (explicit option), `environment`, or `default`.

`sampler` and `samplerArg` configure the OpenTelemetry JS tracer provider sampler and affect traces only; metrics and logs are not sampled. `always_on` and `always_off` use the corresponding samplers, `traceidratio` uses `TraceIdRatioBasedSampler`, and the three `parentbased_*` names wrap the corresponding root sampler in `ParentBasedSampler`. A parent-based sampler inherits the sampled flag from a valid parent span context and lets its root sampler decide when no parent exists. `jaeger_remote` and `xray` are not implemented by the JS SDK and are treated as unrecognized. Explicit options override nonblank environment values; an explicit ratio sampler can take its argument from `OTEL_TRACES_SAMPLER_ARG`. Invalid values emit an OpenTelemetry diagnostic warning and fall back to `parentbased_always_on` or `1.0` rather than throwing; an invalid explicit sampler falls back to the default, not to the environment value. The setting is fixed at startup and applies to spans created by the SDK or through its tracer provider getter, not to tracers from a separate or global provider. The Java core SDK v1.0.0 does not expose a sampler option.

### Instance identity

All three providers share one resource. `service.instance.id` starts from the default resource value when present, then scans `OTEL_RESOURCE_ATTRIBUTES` left to right. The last `service.instance.id` entry wins; its value is trimmed, `+` is preserved, and `%XX` is decoded. Blank, undecodable, or over-200-character values fall back to a random UUID. `service.name` is always the configured `serviceName`. The resolved instance identity is fixed at startup and is not changed by `updateExporters`.

### Replacing exporters

`sdk.updateExporters(config)` returns `Promise<boolean>`. It accepts a `SdkConfig` or an options object. Options that are not set keep the active exporter configuration, so a partial update such as `{ headers }` only replaces the headers; `SdkConfig` still merges with `process.env` like `start()` does. The update fails when the SDK is closed or already reconfiguring, when configuration resolution or exporter construction fails, when provider-fixed settings differ, or when the pre-swap provider flush fails or exceeds its timeout. Only `endpoint`, `protocol`, `headers`, `exportTimeoutMillis`, and TLS credentials may change. Provider-fixed settings are `serviceName`, `metricIntervalMillis`, `histogramAggregation`, `captureA2aPayloads`, `redactSensitiveData`, `spanBatch`, `logBatch`, `sampler`, and `samplerArg`. `enabled` is not compared and not applied. Every failed update writes one `console.warn` line, `Observation exporter update failed reason=<REASON>`, where the reason is one of `INVALID_CONFIG`, `SDK_CLOSED`, `UPDATE_IN_PROGRESS`, `PROVIDER_SETTINGS_CHANGED` (followed by `changed=<settings>`), `EXPORTER_INIT_FAILED`, `FLUSH_FAILED`, `EXPORTER_SHUTDOWN_FAILED`, or `INTERNAL_ERROR`; a configuration error adds a sanitized `error="<message>"` that never contains endpoints, header values, or file paths.


The method builds replacement exporters, flushes the current providers, then swaps all three exporters. The pre-swap flush uses the replacement `exportTimeoutMillis`; when it is `0`, it uses 30000 ms. If the flush fails or times out, or the SDK closes during the flush, the replacement exporters are shut down and the update fails without installing them. After installation, a failure to shut down an old exporter makes the update return `false` but does not roll back the replacement; `diagnosticSummary()` reports the active configuration. In-flight exports finish before a retired exporter is shut down.

## Observability

`observe.isEnabled()` returns the current recording switch.

`observe.getTracerProvider()`, `observe.getMeterProvider()`, and `observe.getLoggerProvider()` return the owning SDK providers; they are the same instances as the `sdk` getters. For a standalone `Observability` facade that was not created by the SDK, they return `undefined`.

### trace

`observe.trace(name, kind, attributes?, parent?)` starts a configured span and returns an `ObservationSpan`. Spans from an SDK-created facade use the SDK-owned tracer (scope `a2at.observability`). Invalid or unsupported spans produce an invalid no-op handle and a value-free warning. `kind` is a `SignalKind` (`INTERNAL`, `CLIENT`, `SERVER`, `PRODUCER`, `CONSUMER`) or the matching OpenTelemetry `SpanKind` value.

- A2A trace names use JSON-RPC method names. `GetExtendedAgentCard` and `SendPushNotification` are client-only. Other listed operations accept CLIENT or SERVER.
- `SendMessage` and `SendStreamingMessage` merge the selected extension's attributes into the A2A span set. `SendStreamingMessage-event`, `SendStreamingMessage-end`, and `SendPushNotification` accept only `extension.name` from the selected extension. `SubscribeToTask`, `SubscribeToTask-event`, `SubscribeToTask-end`, and other A2A names reject extensions.
- `SendStreamingMessage-event` and `SubscribeToTask-event` use the `stream_event_attributes` set (including `streaming-event`, task status, and artifact fields). Other A2A spans use `span_attributes` unless selected as the restricted extension case above.
- `SendStreamingMessage-event`, `SendStreamingMessage-end`, `SubscribeToTask-event`, and `SubscribeToTask-end` are ordinary spans. They use the explicit `parent` or the current active context as parent and naturally become root spans when no valid context exists. They never force a root context or add a Span Link.
- Workflow, step, and substep spans require `INTERNAL` kind. Named traces are `workflow`, `step.<name>`, and `substep.<name>`.

Attributes are validated atomically before the span starts. `gen_ai.system` is only valid on metrics and only as lowercase `a2a`.

### metric

`observe.metric(metricId, value, attributes?, spanOrOptions?)` records a configured counter or histogram sample. `metricId` is the YAML metric key (for example `task.duration`), the full A2A-T name (`gen_ai.agent.a2at.task.duration`), or the full A2A protocol metric name. A2A protocol metrics (`gen_ai.client.operation.duration`, `gen_ai.agent.a2a.streaming.duration`) reject the `gen_ai.agent.a2at.` prefix.

Values must be finite and non-negative. Integer metrics require safe JavaScript integers. A2A metrics require `operation.name` and always write `gen_ai.system=a2a`. Non-A2A required dimensions must be present and non-blank strings. The fourth argument accepts an `ObservationSpan` (PR4 form) or `{ span?, context? }`; when both are supplied, `span` takes precedence. The context is passed to the Metrics API for exemplar sampling, but the current OpenTelemetry JS Metrics SDK does not export exemplars.

### log

`observe.log(name, severity, body, attributes?, { span?, context? }?)` emits a structured log whose `eventName` is the log name. `severity` is one of `LogSeverity.TRACE`, `DEBUG`, `INFO`, `WARN`, `ERROR`, or `FATAL` (case-insensitive). Pass at most one of `span` or `context`. The `message` log name requires `extension.name` and selects the extension's log attribute set; named logs are `agent.lcm`, `step`, `substep`, and `workflow`. Message bodies are cleaned as payloads (limit 16384, or literal `[REDACTED]` when payload capture is off). Other structured log bodies use the 2048-character clean limit.

### logRecord

`observe.logRecord(severity, body, attributes?, { eventName?, timestamp?, exception?, context? }?)` emits a general OpenTelemetry log without a configured signal schema. `timestamp` is a JavaScript `Date`; `exception` is an `Error`. Attributes may contain strings, booleans, safe integers, finite numbers, and string arrays; empty/blank keys, null/undefined values, non-finite numbers, unsafe integers, and unsupported types reject the whole record. With redaction enabled, keys matching the Java `SENSITIVE_KEY` pattern are replaced as a whole with `[REDACTED]`.

Exceptions contribute only `exception.type` and cleaned `exception.message`; stack traces are never exported. `exception.type` is the error's constructor name (falling back to `name` or `Error`), and `exception.message` is `Type: message` when the error has a message, otherwise the type. A non-blank `eventName` is cleaned and set on the record. The body uses the 2048-character clean limit.

### enrichA2ASpan and borrowA2ASpan

`observe.enrichA2ASpan(span, name, attributes): boolean` writes configured A2A/A2A-T attributes to an existing recording span using the same span/extension rules as `trace`. It does not create or end the span, does not enforce required fields, and returns `false` for a disabled SDK, a non-recording span, a non-A2A name, or rejected attributes. A2A request/response attributes are removed when payload capture is disabled.

`observe.borrowA2ASpan(span, name, attributes): ObservationSpan | undefined` returns a handle for an existing recording A2A span. The handle is valid, its `context` contains the borrowed span, and it is not owned: `close()`/`end()` never ends the underlying span. The owner controls the lifetime; attributes written after the owner ends the span cannot be exported. `undefined` is returned when the SDK is disabled, the span is not recording, the name is not A2A, or the extension is rejected.

## ObservationSpan

`ObservationSpan` exposes `context`, `valid`, `spanContextInfo`, `attributes(attributes)`, `ok()`, `error(error?)`, `makeCurrent(callback)`, `close()`, and `end()`.

- `context` is the stored context containing the span. For no-op handles it dynamically follows the active context.
- `attributes()` validates and applies attributes atomically. Invalid input is rejected with a fixed-reason warning and never throws.
- `error()` marks the span failed with no exception event. `error(error)` also adds an event named `exception` containing only `exception.type` and the cleaned `exception.message`; it does not call `recordException` and does not include a stack trace. Passing a non-`Error` value (including `null`) throws a `TypeError`.
- `makeCurrent(callback)` runs a synchronous or asynchronous callback with the span active.
- `close()`/`end()` end an owned span once. A borrowed handle never ends its underlying span.

## Trace context propagation

`TraceContextPropagation` provides W3C Trace Context helpers:

- `inject(carrier, setter?)` injects the active context; `inject(context, carrier, setter?)` injects a captured context. Both return the carrier.
- `extract(carrier, getter?)` extracts from `ROOT_CONTEXT` and returns `ROOT_CONTEXT` when no valid headers are present.
- `extractToCurrent(carrier, getter?)` extracts from the current active context and attaches the result, returning `{ dispose() }`.
- `runWithExtracted(carrier, callback, getter?)` executes a synchronous or asynchronous callback in the root-extracted context.
- `capture()` returns the active `Context`.
- `wrap(context, task)` returns a function that runs `task` with the supplied context and restores the previous context afterwards.
- `wrapConsumer(context, callback)` returns a one-argument callback that runs with the supplied context and restores the previous context afterwards, including when the callback throws.
- `wrapBiConsumer(context, callback)` returns a two-argument callback with the same context-restoration behavior.
- `wrapExecutor(executor)` returns an executor whose `execute(task)` captures the active context at each call (submission time), mirroring Java `TraceContextPropagation.wrap(Executor)`. The task runs with that captured context and the worker context is restored afterwards.

The `wrap`, `wrapConsumer`, and `wrapBiConsumer` helpers correspond to Java `wrap(Context, Runnable/Callable)`, `wrapConsumer(Context, Consumer)`, and `wrapBiConsumer(Context, BiConsumer)`. `wrapExecutor` is the TypeScript equivalent of Java `wrap(Executor)`; unlike the callback wrappers, it captures the context on every `execute()` call rather than once when the wrapper is created.

<pre><code>const captured = TraceContextPropagation.capture();
const one = TraceContextPropagation.wrapConsumer(captured, (value: string) =&gt; {
  // Runs with the captured context.
  return value.length;
});
const two = TraceContextPropagation.wrapBiConsumer(captured, (value: string, error?: Error) =&gt; {
  // Runs with the captured context.
});
const executor = TraceContextPropagation.wrapExecutor({
  execute: (task) =&gt; setImmediate(task),
});
executor.execute(() =&gt; {
  // The active context at this execute() call is active inside the task.
});</code></pre>

`TaskTraceContext` stores only `traceparent` and `tracestate` for durable tasks:

- `TaskTraceContext.capture(context = context.active())` returns a `TaskTraceContext` or `undefined` when the context has no valid span.
- `TaskTraceContext.fromHeaders(headers)` validates stored headers, ignores all other fields, and returns `undefined` when no valid span context exists.
- `taskTraceContext.headers` is a frozen map containing only W3C trace headers.
- `taskTraceContext.restore()` returns a remote context extracted from `ROOT_CONTEXT`, independent of the current worker context.

## Log bridge

`OpenanLogBridge` and the `createLogBridge(observe, options)` factory provide a framework-agnostic, zero-dependency adapter for application loggers. They follow the Java `OpenanObservabilityLog4j2Appender` behavior:

- `new OpenanLogBridge(observe, { eventName, general?, marker? })` validates `observe` (it must expose `isEnabled`, `log`, and `logRecord`), requires a non-blank `eventName`, and accepts an optional non-blank `marker`. With `general: false` (default) records go through `observe.log(eventName, severity, body, attributes, { context })` using the configured structured signal rules; with `general: true` they go through `observe.logRecord(severity, body, attributes, { eventName, timestamp?, exception?, context })`.
- `emit(record)` accepts `{ severity, body, attributes?, timestamp?, exception?, context?, marker? }`. It returns `false` without calling the SDK when a `marker` is configured and `record.marker` differs, or when `observe.isEnabled()` is `false`; otherwise it returns `true` after calling the SDK. Invalid bridge input (missing severity/body, non-string body, non-object attributes, invalid `Date`/`Error`/context) throws `TypeError`. SDK-side attribute rejection remains non-throwing and logs the existing `Observation log rejected ...` / `Observation general_log rejected ...` warning.
- Convenience methods `trace`, `debug`, `info`, `warn`, `error`, and `fatal` take `(body, attributes?, options?)` and set the configured `marker` by default; `options.marker` overrides it. `options` also accepts `timestamp`, `exception`, and `context`. Severity strings are trimmed and upper-cased; `FATAL`, `ERROR`, `WARN`, `INFO`, and `DEBUG` map to `LogSeverity`; every other value, including `TRACE`, maps to `LogSeverity.TRACE`.
- `attributes` is shallow-copied; `traceId` and `spanId` are always deleted. When both are valid lowercase W3C hex (32 and 16 characters), the bridge creates a remote sampled `SpanContext` (`trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true })`). Structured mode uses that remote context in place of the active context. General mode uses `record.context` or the active context when it contains a valid span, otherwise the remote context.
- Structured mode never forwards `timestamp` or `exception`. General mode forwards both. A closed SDK keeps `isEnabled() === true` (same as calling the facade directly), so `emit` returns `true` and the SDK silently drops the record.

A complete runnable example is in [examples/log_bridge.ts](../../examples/log_bridge.ts).

## A2AStreamCancellation

`A2AStreamCancellation` is a `SpanProcessor` registered automatically by `ObservabilitySdk`. `A2AStreamCancellation.makeCurrent(extension?)` returns a disposable scope (`{ dispose() }`) that marks a synchronous stream cancellation. A `SERVER` span named `SendStreamingMessage-end` started inside that scope receives `gen_ai.agent.a2a.operation.name=SendStreamingMessage` and `a2a.stream.cancelled=true`; if `extension` is a known extension name, `gen_ai.agent.a2at.extension.name` is written in lowercase. The processor can also be installed manually on a `TracerProvider`.

<a id="a2a-adapter"></a>
## A2A adapter

The optional in-repo `openan-observability-sdk-a2a` package (in `a2a/`) observes the official A2A JavaScript SDK through its `A2APlugin` hooks. It is not part of the core package, is not separately published on npm, and does not change the core `openan-observability-sdk` dependency surface. It requires an `@a2a-js/sdk` build with the `@a2a-js/sdk/plugins` entry point: published 1.3.0 does not contain `A2APlugin`, so use a later official release or prepare the pinned official commit locally with `a2a/scripts/prepare-a2a-sdk.mjs`. Register the plugin on the official `Client`/`ClientFactory` config and in `DefaultRequestHandler` options; `createA2APlugin(observe, options)` accepts optional `attributeProvider` and `responseObserver` callbacks.

See the [A2A adapter integration guide](a2a-integration.md) for dependency status, build and test commands, client and server registration, recorded spans and metrics, W3C propagation, attribute mapping, and limitations.

## SignalNames

`SignalNames` is a frozen namespace object with `Trace`, `Metric`, `Log`, and `Attribute` frozen groups. The constants match Java `SignalNames`: 19 trace constants (16 A2A names plus `step.`, `substep.`, and `workflow`), 17 metrics, 5 logs, and 65 attributes.

## Validation, payloads, and diagnostics

Structured signal rejection never throws to the caller. `console.warn` receives a fixed message: `Observation <signal> rejected reason=<REASON> name="<signal name>" attribute="<attribute>"` for `trace`, `metric`, `log`, or `general_log`; `Observation span attributes rejected reason=<REASON> attribute="<attribute>"` for `ObservationSpan.attributes`; and `Observation A2A span attributes rejected ...` or `Observation A2A span handle rejected ...` for enrichment or borrowing. The `name` and `attribute` fields identify the rejected signal or attribute and are omitted when unknown; identifiers are cut at 128 characters and never contain attribute values, payloads, or header values. The reason is one of `UNKNOWN_SIGNAL`, `INVALID_KIND`, `INVALID_ATTRIBUTE`, `INVALID_TYPE`, `INVALID_VALUE`, `MISSING_REQUIRED_ATTRIBUTE`, `INVALID_EXTENSION`, `INVALID_ARGUMENT`, or `INTERNAL_ERROR`.

`redactSensitiveData` is opt-in. Cleaning always truncates normal strings to 2048 characters and A2A payloads/message bodies to 16384 characters. With redaction enabled, quoted credential values are masked while preserving quotes in payloads; URL user info, query, and fragment are removed. `captureA2aPayloads=false` removes `gen_ai.agent.a2a.request` and `gen_ai.agent.a2a.response` after full validation and replaces `message` log bodies with `[REDACTED]`.

<a id="java-to-typescript-api-mapping"></a>
## Java to TypeScript API mapping

The table maps common Java SDK idioms to TypeScript. It is a usage guide, not a claim that every Java type or method has an identical counterpart.

| Java API | TypeScript API | Notes |
|---|---|---|
| `SdkConfig.builder().serviceName(...).endpoint(...).protocol(...).build()` | `new SdkConfig({ serviceName, endpoint, protocol })` or a plain `SdkConfigOptions` object passed to `ObservabilitySdk.start(...)` | TypeScript uses an options object, not a builder. `SdkConfig` is optional; `start(options)` resolves it. |
| `BatchConfig.builder().maxQueueSize(...).maxExportBatchSize(...).scheduleDelay(Duration...).exportTimeout(Duration...).build()` | `spanBatch: { maxQueueSize, maxExportBatchSize, scheduleDelayMillis, exportTimeoutMillis }` and the same fields on `logBatch` | Java uses `Duration`; TypeScript uses milliseconds. |
| `SdkConfig.Builder.metricInterval(Duration)` / `exportTimeout(Duration)` | `metricIntervalMillis` / `exportTimeoutMillis` | TypeScript uses millisecond numbers; `0` export timeout means no exporter deadline. |
| `SdkConfig.Builder.header/headers` | `headers: { [name]: value }` | Explicit headers replace the environment header set in both SDKs; TypeScript values are raw. |
| `ObservabilitySdk.observe()` → `Observability` | `sdk.observe()` → `Observability` | Same role: structured `trace`/`metric`/`log`/`logRecord`, low-level A2A helpers, and `isEnabled()`. |
| `Observability.openTelemetry()` returning `OpenTelemetry` | `sdk.getTracerProvider()`, `sdk.getMeterProvider()`, `sdk.getLoggerProvider()` (also on `observe`) | There is no single `OpenTelemetry` wrapper object. Use the provider getter for the signal you need. `observe` getters return the same instances as `sdk` getters, or `undefined` for a standalone facade. |
| `ObservationSpan.makeCurrent()` returning `Scope` (try-with-resources) | `await span.makeCurrent(async () => { ... })` | TypeScript runs a callback in the span context and restores the previous context when it returns or throws; there is no `Scope` object for this call. |
| `TraceContextPropagation.extractToCurrent(...)` returning `Scope` | `const scope = TraceContextPropagation.extractToCurrent(...); scope.dispose()` | This TypeScript helper returns a disposable `{ dispose() }`; prefer `runWithExtracted` for async callbacks. |
| `A2AStreamCancellation.makeCurrent()` returning `Scope` | `const scope = A2AStreamCancellation.makeCurrent(...); scope.dispose()` | Returns a disposable `{ dispose() }`. |
| `TraceContextPropagation.wrap(Context, Runnable/Callable)` | `TraceContextPropagation.wrap(context, task)` | Task may be sync or async; the returned function restores the previous context. |
| `TraceContextPropagation.wrapConsumer(Context, Consumer)` / `wrapBiConsumer(Context, BiConsumer)` | `wrapConsumer(context, callback)` / `wrapBiConsumer(context, callback)` | One- and two-argument callbacks; previous context restored on return or throw. |
| `TraceContextPropagation.wrap(Executor)` | `wrapExecutor({ execute(task) { ... } })` | Each `execute(task)` captures the active context at submission time, not at wrapper creation. |
| `sdk.flush(long timeout, TimeUnit unit)` | `await sdk.flush(timeoutMillis?)` | Returns `Promise<boolean>`; default timeout 30000 ms. `true` means the flush completed without a detected exporter failure, not backend persistence. |
| `CompletableResultCode updateExporters(SdkConfig)` | `await sdk.updateExporters(config)` → `Promise<boolean>` | Java returns a `CompletableResultCode`; TypeScript returns a promise resolving to `boolean`. `false` reports failure; inspect `diagnosticSummary()` after an old-exporter shutdown failure because the replacement may already be active. |
| `sdk.close()` (try-with-resources) | `await sdk.close()` (for example in `finally`) | TypeScript has no `AutoCloseable`; `close()` is idempotent and returns a promise. |
| `ObservationSpan.close()` / try-with-resources | `span.end()` or `span.close()` (for example in `finally`) | TypeScript has no automatic span closing; end owned spans explicitly. Borrowed handles never end the underlying span. |
| `Throwable` in `span.error(Throwable)` / `logRecord(..., Throwable, ...)` | `Error` in `span.error(error)` / `logRecord(..., { exception: error })` | `ObservationSpan.error(nonError)` throws `TypeError`; general log exceptions are serialized to `exception.type` and cleaned `exception.message`, without a stack trace. |
| `java.time.Instant` for `logRecord` timestamps | JavaScript `Date` for `timestamp` | `logRecord` accepts `Date`; structured `log` uses record creation time. |
| `Map<String, ?>` attributes and `Context` | `Record<string, unknown>` attributes and OpenTelemetry JS `Context` | Attribute keys may be YAML short names or declared OTel names; do not pass both aliases for the same attribute. |
| `OpenanObservabilityLog4j2Appender` (`create` / `createGeneral`, marker, MDC) | `new OpenanLogBridge(observe, { eventName, general, marker })` / `createLogBridge(...)` | `emit(record)` replaces the Log4j2 event; `attributes` replaces MDC, `traceId`/`spanId` are removed, and a valid remote pair is attached as the log context. Convenience methods `trace` ... `fatal` set the configured marker by default. |
| Java `Duration` in diagnostics | `PT...` strings from `Duration.toString()` style | `diagnosticSummary()` reports `metricInterval` and `exportTimeout` as strings such as `PT1M`, `PT1H`, and `PT10S`; the configuration API itself uses milliseconds. |

## Known limitations

- The current OpenTelemetry JS Metrics SDK accepts a context on metric recording but does not export exemplars. The Java SDK can export exemplars.
- Java's `observability-sdk-log4j2` appender and the Java-specific `observability-sdk-a2a-java` adapter modules are not part of the core. Use the low-level A2A APIs and provider getters with external implementations, or the optional [A2A adapter](#a2a-adapter) for the official JavaScript SDK hooks. The Log4j2 appender is not bundled; [`OpenanLogBridge`](#log-bridge) provides the equivalent marker, attribute, severity, and remote-context behavior for any logging framework.
- The SDK does not replace the application's global tracer, meter, or logger providers. It installs the OpenTelemetry asynchronous context manager only when none is already registered.
- Very large timer values are clamped to the Node.js timer range for batch processors and the periodic metric reader.
- TypeScript uses promises and callbacks instead of Java's `CompletableResultCode`, `Scope`, and `AutoCloseable`; see the mapping table above.
