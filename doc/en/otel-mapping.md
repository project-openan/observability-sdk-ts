# Mapping SDK inputs to OpenTelemetry

[简体中文](../zh/OTel映射说明.md) · [Signal catalog](signal-catalog.md) · [API reference](api-reference.md) · [Configuration guide](configuration.md)

The SDK validates structured inputs against the bundled YAML and then creates OpenTelemetry spans, metrics, and log records. The YAML is authoritative for names, allowlists, types, and units; see the [signal catalog](signal-catalog.md). This page shows the exported shape, resource, instrumentation scope, and known platform limitations.

## Spans

| SDK input | OpenTelemetry output | Notes |
|---|---|---|
| `observe.trace("SendMessage", "CLIENT", attrs)` | Span named `SendMessage`, kind `CLIENT` | The span name is exported verbatim. `SendMessage` and `SendStreamingMessage` merge the selected extension's span attributes. `GetExtendedAgentCard` and `SendPushNotification` are `CLIENT`-only; other A2A names accept `CLIENT` or `SERVER`. |
| `observe.trace("workflow", "INTERNAL", attrs)` | Span named `workflow`, kind `INTERNAL` | `step.<name>` and `substep.<name>` are also `INTERNAL`. |
| `observe.trace("SendStreamingMessage-event", "SERVER", attrs)` | Span with the same name, kind `SERVER` | Event and end spans are ordinary spans. They use an explicit parent or the active context and naturally become root spans without a valid context; they never force a root or add a Span Link. |
| `extension.name=task-t` | `gen_ai.agent.a2at.extension.name=task-t` | Attribute short names map through YAML to declared OpenTelemetry names. Full names are also accepted; do not pass both aliases for one attribute. |
| `task.type=diagnosis` | `gen_ai.agent.a2at.task.type=diagnosis` | Task-T requires a nonblank `task.type`. |
| `operation.name=SendMessage` | `gen_ai.agent.a2a.operation.name=SendMessage` | A2A protocol attribute. |
| `task_id=task-001` | `gen_ai.agent.a2a.task_id=task-001` | A2A protocol attribute. |
| `workflow.id=wf-001` | `gen_ai.agent.a2at.workflow.id=wf-001` | Workflow attribute. |
| `gen_ai.agent.name=collector-agent` | `gen_ai.agent.name=collector-agent` | OTel GenAI standard attribute. |
| `gen_ai.system` | Only valid on metrics, only as `a2a` | The SDK writes `gen_ai.system=a2a` for A2A protocol metrics; it is not accepted on spans or logs. |
| `span.ok()` | Span status `OK` | `end()`/`close()` alone does not set a status. |
| `span.error()` / `span.error(err)` | Span status `ERROR`; optional event named `exception` | `error(Error)` adds only `exception.type` and the cleaned `exception.message`; it does not call `recordException` and never exports a stack trace. |

The SDK does not replace the application's tracer provider or auto-instrument A2A transports. Create spans through `observe.trace` or use the low-level helpers (`enrichA2ASpan`, `borrowA2ASpan`, `A2AStreamCancellation`) with an external implementation. `SignalKind` values or matching OpenTelemetry `SpanKind` numbers are accepted for `kind`.

## Trace sampling

The SDK passes the configured sampler to the OpenTelemetry JS `TracerProvider`. `always_on` and `always_off` use `AlwaysOnSampler` and `AlwaysOffSampler`; `traceidratio` uses `TraceIdRatioBasedSampler(ratio)`; each `parentbased_*` name wraps the matching root sampler in `ParentBasedSampler`. The default `parentbased_always_on` inherits the sampled flag from a valid parent span context and samples root spans. Sampling happens before span creation and processing, so dropped spans never reach the span processor or exporter; metrics and logs are not sampled by this setting. See [Configuration](configuration.md#trace-sampling) for precedence, validation, and diagnostics.

## Metrics

`observe.metric(metricId, value, attributes?, spanOrOptions?)` records a configured counter or histogram sample. The metric type and unit come from YAML:

- Duration histograms use unit `s` and expect values in **seconds**. For example, `observe.metric("task.duration", 42, { "task.type": "diagnosis" }, span)` records a sample of `42` on histogram `gen_ai.agent.a2at.task.duration`.
- `observe.metric("task.count", 1, { "task.type": "diagnosis" }, span)` adds `1` to counter `gen_ai.agent.a2at.task.count` (no unit).
- `observe.metric("negotiation.rounds", 3, ...)` records integer samples on histogram `gen_ai.agent.a2at.negotiation.rounds` with unit `{round}`.
- Token counters `gen_ai.client.inference.usage.input_tokens` and `gen_ai.client.inference.usage.output_tokens` are integer counters with unit `{token}`.
- A2A protocol metrics `gen_ai.client.operation.duration` and `gen_ai.agent.a2a.streaming.duration` are histograms in seconds. They require `operation.name` and automatically write `gen_ai.system=a2a`.

All seven duration metrics use seconds; the complete metric table is in the [signal catalog](signal-catalog.md#metrics). Integer metrics require safe JavaScript integers, and `observe.metric` rejects negative, non-finite, or non-numeric values. The fourth argument may be an `ObservationSpan` or `{ span?, context? }`; if both are supplied, `span` takes precedence. The span or context is passed to the OpenTelemetry JS Metrics API for correlation, but **the current OpenTelemetry JS Metrics SDK does not export exemplars** (see below). Exported metric points are aggregation snapshots; do not sum cumulative export batches blindly.

## Logs

| SDK input | OpenTelemetry output | Notes |
|---|---|---|
| `observe.log("message", LogSeverity.INFO, body, attrs, { span })` | LogRecord with EventName `message` | `eventName` is the structured log name. `message` requires `extension.name` and uses the selected extension's log allowlist. The span supplies trace and span IDs; without `span` or `context`, the active context is used. |
| `observe.log("workflow", ...)` / `observe.log("step", ...)` / `observe.log("agent.lcm", ...)` / `observe.log("substep", ...)` | LogRecord with the matching EventName | Required and allowed attributes come from YAML. `span` and `context` are mutually exclusive. |
| `observe.logRecord(LogSeverity.INFO, body, attrs, options)` | General LogRecord | `options.eventName` (when nonblank), `timestamp` (a `Date`), `exception` (an `Error`), and `context` are supported. General attributes follow the general-log value rules, not a structured allowlist. |

Structured log bodies are cleaned to 2048 characters; `message` bodies are cleaned as payloads to 16384 characters and become the literal `[REDACTED]` when `captureA2aPayloads` is false. With redaction enabled, credentials and URL details are masked. Structured `log` records use the record creation time and do not accept a caller timestamp. General `logRecord` accepts a `Date` timestamp and, when `exception` is supplied, writes `exception.type` and a cleaned `exception.message` (`Type: message` when the error has a message); stack traces are never exported.

Trace/log correlation comes from the OpenTelemetry context attached to the log record. Pass `{ span }` or `{ context }`, or make the span context active with `span.makeCurrent(callback)` or `TraceContextPropagation` helpers. `span` and `context` cannot be combined for structured logs.

## Resource and instance identity

The trace, metric, and log providers share one OpenTelemetry `Resource`, created from the default resource plus:

- `service.name` set to the configured `serviceName` (explicit option or `OTEL_SERVICE_NAME`, default `unknown_service`). `OTEL_RESOURCE_ATTRIBUTES` cannot override it.
- `service.instance.id`, starting from the default resource's value when present and then scanning `OTEL_RESOURCE_ATTRIBUTES` left to right: the last matching `service.instance.id` entry wins (trimmed, `+` preserved, `%XX` decoded). Blank, undecodable, or over-200-character results fall back to a random UUID. The value is fixed at startup and is not changed by `updateExporters`.

Other resource attributes come from the OpenTelemetry default resource.

## Instrumentation scope

The SDK creates its tracer, meter, and logger with the instrumentation scope name `a2at.observability` and passes no scope version. Exported traces, metrics, and logs therefore carry `instrumentationScope.name = "a2at.observability"`, matching Java. Third-party instrumentation obtained through the provider getters chooses its own scope name; the SDK does not rewrite it. `sdkVersion` in `diagnosticSummary()` is package metadata and is separate from the instrumentation scope.

## Exemplars and platform limitations

- The SDK passes the span or context to the OpenTelemetry JS Metrics API when recording a metric. The current OpenTelemetry JS Metrics SDK accepts that context but does not export exemplars. Java can export exemplars; this is a JavaScript SDK platform limitation, not a signal-definition change. Do not promise metric-to-trace exemplar links in the TypeScript SDK.
- Log correlation through an explicit span/context and trace propagation through W3C headers are separate from exemplar export and work as described above.
- Java's `observability-sdk-log4j2` appender is not ported. The optional `a2a/` package provides the A2A adapter built on the official `@a2a-js/sdk` plugin API; see [A2A integration](a2a-integration.md). The Log4j2 appender is replaced by the framework-agnostic [`OpenanLogBridge`](api-reference.md#log-bridge), which maps logger records to `observe.log` or `observe.logRecord`. The core also exports `enrichA2ASpan`, `borrowA2ASpan`, `A2AStreamCancellation`, and provider getters for external implementations.
- The SDK does not replace the application's global tracer, meter, or logger providers. It installs the OpenTelemetry asynchronous context manager only when none is already registered.

See [Operations](operations.md) for delivery verification and [Configuration](configuration.md) for export settings.
