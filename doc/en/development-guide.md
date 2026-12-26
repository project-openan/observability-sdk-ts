# Development guide

[简体中文](../zh/开发指南.md) · [Configuration guide](configuration.md) · [Signal catalog](signal-catalog.md) · [API reference](api-reference.md) · [Operations](operations.md)

## Build and test

Install dependencies and build the ESM package:

<pre><code>npm install
npm run typecheck
npm run build
npm run typecheck:examples
npm test
npm run test:identity</code></pre>

`npm run typecheck:examples` resolves `openan-observability-sdk` through the built `dist` declarations, so run `npm run build` first. `npm test` and `npm run test:identity` also build the package before running.

The package uses strict TypeScript, NodeNext module resolution, and declaration output. The build copies the YAML signal catalog beside the compiled modules so installed packages can load it from `dist/config`.

`npm test` builds the package and runs the Node built-in test runner (`node:test`) over `test/*.test.mjs`. Tests use in-memory OpenTelemetry exporters/readers and do not require an external Collector; the HTTP/protobuf exporter test starts a local loopback HTTP server on an ephemeral port and verifies POST paths, content type, and custom headers. `npm run test:identity` is a separate instance-identity smoke script and is not part of `npm test`.

The logging bridge examples in [examples/pino_log_bridge.ts](../../examples/pino_log_bridge.ts) and [examples/winston_log_bridge.ts](../../examples/winston_log_bridge.ts) use optional dev dependencies (`pino`, `winston`, and `winston-transport`) that are not required by the SDK. Run `npm run typecheck:examples` after building, then execute either example with an OTLP endpoint configured through the environment.

Tests cover YAML parity, definitions, validation, streaming parent/child semantics, extension rules, payload/redaction behavior, general logs and exceptions, metrics, config/environment handling (including PEM and DER CA validation and client certificate/private key checks), HTTP exporter paths and headers, runtime lifecycle and enable toggles, exporter replacement and its failure paths, instance identity, instrumentation scope and provider getters, Java-style diagnostic formatting and raw endpoint authority, propagation wrappers, `TaskTraceContext`, and `A2AStreamCancellation`.

## Signal definitions

The three files under `src/config` are the bundled Java v1.0.0 Chinese resources (`observability/zh/a2at.yaml`, `agent.yaml`, `workflow.yaml`) copied verbatim; do not add a copyright header to YAML. They are the source of truth for signal names, allowed and required attributes, types, units, and extension allowlists. `test/signal-definitions.test.mjs` pins their SHA-256 hashes, so any update must intentionally update the parity hashes and the English and Chinese [signal catalog](signal-catalog.md), [API references](api-reference.md), and [development guides](development-guide.md). `src/definitions.ts` loads the catalog at runtime and parses:

- attributes (string, integer, boolean, string_array; signals mask; allowed values only for `extension.name`),
- metrics (histogram/counter, integer/number, unit, allowed/required dimensions, optional `protocol: a2a`),
- A2A traces (`special_traces` including `subscribe_event`/`subscribe_end`, `trace_names`, `client_only_traces`, `server_only_traces`, `span_attributes`, `stream_event_attributes`),
- named traces/logs (`name` or `name_prefix`), the `message` log, and extensions (`span_attributes`, `log_attributes`).

The loader rejects duplicate attributes/metrics/extensions/named signals/message logs, conflicting attribute definitions, duplicate list entries, missing special-trace entries, and overlapping client/server-only trace sets. Treat removing or tightening a published signal, attribute, required field, or metric dimension as a breaking change.

Version 1.0.0 definitions include `workflow.automated`, `workflow.step.automated`, `substep.automated`, the `agent.lcm` log, extension terminal fields (`task.status`, `notification.result`, `authorization.result`), and `authorization.count`/`authorization.duration` with required `authorization.stage`. All duration metrics use seconds. The old authorization preauthorize/execute metrics are intentionally absent.

### A2A span rules

`Definitions`-equivalent selection lives in `resolveSpanDefinition` in `src/definitions.ts`:

- No extension: event spans (`SendStreamingMessage-event`, `SubscribeToTask-event`) use `stream_event_attributes`; all other A2A spans use `span_attributes`.
- With an extension: `SendMessage` and `SendStreamingMessage` merge the extension attributes into the generic span set and keep the extension's required fields. `SendStreamingMessage-event`, `SendStreamingMessage-end`, and `SendPushNotification` accept only `extension.name` from the extension and require it. `SubscribeToTask-event`, `SubscribeToTask-end`, and other A2A names reject extensions.
- Event/end spans are ordinary children of an explicit parent or the current context and naturally become root spans without context. Never restore the PR4 root+Link behavior.

## Validation, redaction, and diagnostics

`src/_attributes.ts` mirrors Java `AttributesConverter`:

- `convertAttributes`/`convertSignal` validate the complete input atomically against the YAML attribute definitions, signal mask, allowed set, and required fields. Invalid input throws an internal `ValidationFailure` that the public facade catches.
- `clean(value, redact)` truncates to 2048; `cleanPayload(value, redact)` truncates to 16384 and preserves quotes around masked values. Redaction is performed only when `redact` is true; truncation always applies.
- `removeA2aPayloads` runs after validation and removes only `gen_ai.agent.a2a.request`/`response` when `captureA2aPayloads` is false.
- `convertGeneralLogAttributes` supports string, boolean, safe integer, finite number, and string arrays. With redaction enabled, `SENSITIVE_KEY` keys are masked as a whole value; null/blank keys, null values, non-finite numbers, unsafe integers, and other types reject the record.
- `src/validation.ts` defines fixed `ValidationReason` values and `warnRejected`, which writes only `Observation <signal> rejected reason=<REASON>` (no caller values). Keep new rejection paths value-free.

`Observability` receives `{ captureA2aPayloads, redactSensitiveData }` as its final optional constructor argument; the default is `{ captureA2aPayloads: true, redactSensitiveData: false }`. The SDK passes the resolved values when it creates the facade.

## Providers, exporters, and context

The SDK owns trace, metric, and log providers and does not replace the application's global tracer, meter, or logger providers. It installs the OpenTelemetry asynchronous context manager only when no context manager is already registered.

- All three providers share one `Resource`: default resource plus `service.name` from `SdkConfig.serviceName` and `service.instance.id` resolved from the default resource / last `OTEL_RESOURCE_ATTRIBUTES` entry (trim, keep `+`, decode `%XX`; blank/invalid/>200 characters fall back to a UUID).
- The trace provider registers `A2AStreamCancellation` before the batch span processor.
- Histogram views are installed on the `MeterProvider`: explicit seconds boundaries for the five A2A-T duration metrics by default, or exponential histograms for all histogram instruments with `base2_exponential_bucket_histogram`.
- `Switching*Exporter` holders keep in-flight exports alive and delay old exporter shutdown until those exports complete. `ExportFailures` keeps per-signal cumulative counters; `flush()` compares the shared total with the last reported count and never resets the counters.
- `updateExporters` compares only provider-fixed settings (service name, metric interval, histogram aggregation, payload/redaction policy, span batch, log batch). It builds replacements, drains current providers, checks `closed` after the drain, installs synchronously, and updates the active config. Old exporter shutdown failure returns `false` without rollback. `enabled` is not compared or applied.
- `setEnabled`/`isEnabled`/`runtimeStatus().enabled` reflect only the switch. `close()` is idempotent and does not force `enabled` to false. The `Observability` enabled callback depends only on the switch.
- `close()` during an update causes the replacement to be shut down and the update to fail without installation.
- Very large configuration timers are clamped to the Node.js timer range so they do not overflow to immediate timers.

Additional provider and diagnostics details:

- The SDK creates its tracer, meter, and logger with instrumentation scope `a2at.observability`; `test/sdk-runtime.test.mjs` checks the exported scope for traces, metrics, and logs.
- `ObservabilitySdk` and its `Observability` facade both expose `getTracerProvider()`, `getMeterProvider()`, and `getLoggerProvider()`. The facade returns the same provider instances as the SDK; a standalone facade returns `undefined`. Third-party instrumentation controls its own enablement and lifecycle.
- `trustedCertificate` (and `OTEL_EXPORTER_OTLP_CERTIFICATE`) is a file path to a PEM bundle or DER X.509 CA; DER input is converted to PEM for Node TLS. `clientCertificate` and `clientPrivateKey` are PEM file paths and must be supplied together. Custom CA and client TLS settings require an HTTPS endpoint.
- `diagnosticSummary()` reports Java `Duration.toString()` style values (`PT1M`, `PT1H`, `PT10S`, `PT1M30S`, `PT0S`) and preserves the raw endpoint authority (host casing and explicit default ports) in `endpointOrigin`.
- `TraceContextPropagation.wrapConsumer` and `wrapBiConsumer` restore the previous context after one- or two-argument callbacks, including on errors. `wrapExecutor` captures the active context at each `execute()` call (submission time), matching Java `wrap(Executor)`.

`TraceContextPropagation.extract` and `TaskTraceContext` extract from `ROOT_CONTEXT`; `extractToCurrent` extracts from the active context and attaches. `TaskTraceContext` retains only `traceparent`/`tracestate` and exposes a frozen headers map.

## Module boundaries

This repository is the TypeScript port of the Java core module only. The Java-only `observability-sdk-a2a-java` module is not ported; the optional in-repo `openan-observability-sdk-a2a` package adapts the official JavaScript SDK's `A2APlugin` hooks. The Log4j2 appender is replaced by the framework-agnostic `OpenanLogBridge`/`createLogBridge` in the core. Portable core integration points are exported: `OpenanLogBridge`, `createLogBridge`, `enrichA2ASpan`, `borrowA2ASpan`, `A2AStreamCancellation`, and provider getters on both `ObservabilitySdk` and `Observability`. The current OpenTelemetry JS Metrics SDK does not export exemplars even though the metric APIs accept a span/context; document this limitation rather than claiming exemplar support. Parity is behavioral rather than a source-level clone: TypeScript uses promises, plain option objects, and callback-based context scoping instead of Java's `CompletableResultCode`, builders, and `Scope`; use the [API reference](api-reference.md) mapping when porting code.

## Commits and pull requests

- Use Conventional Commit messages, such as `feat(sdk): add TypeScript observability SDK`.
- Sign commits off with DCO: `git commit -s -m "..."`.
- Keep each commit within 1000 added+deleted lines and split by feature.
- Add the 2026 Huawei Apache-2.0 copyright header to new source, test, example, and script files; do not add it to YAML, Markdown, or JSON files.
- Submit pull requests from a personal fork; do not push commits directly to the upstream repository.
- Write pull request titles and descriptions in English and include the verification performed.
- For documentation-only changes, run `git diff --check`, check Markdown links, and run the tests and typechecks as well: documentation-only branches are based on `main` and include the test suite. If the environment prevents running them, state which commands could not run and why.
