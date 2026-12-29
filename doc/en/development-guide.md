# Development guide

[简体中文](../zh/开发指南.md) · [Configuration guide](configuration.md) · [Signal catalog](signal-catalog.md) · [API reference](api-reference.md) · [Operations](operations.md)

## Build and test

Install dependencies and build the ESM package:

<pre><code>npm install
npm run typecheck
npm run build
npm run typecheck:examples
npm test
npm run test:identity
npm run check:docs
npm run check:signals</code></pre>

`npm run typecheck:examples` resolves `openan-observability-sdk` through the built `dist` declarations, so run `npm run build` first. `npm test` and `npm run test:identity` also build the package before running.

The package uses strict TypeScript, NodeNext module resolution, and declaration output. The build copies the YAML signal catalog beside the compiled modules so installed packages can load it from `dist/config`.

`npm test` builds the package and runs the Node built-in test runner (`node:test`) over `test/*.test.mjs`. Tests use in-memory OpenTelemetry exporters/readers and do not require an external Collector; the HTTP/protobuf exporter test starts a local loopback HTTP server on an ephemeral port and verifies POST paths, content type, and custom headers. `npm run test:identity` is a separate instance-identity smoke script and is not part of `npm test`.

`npm run check:docs` scans local Markdown links without following symlinks. `npm run check:signals` compares the three bundled YAML files byte-for-byte with a Java checkout; it defaults to the sibling `../observability-sdk-java` and also accepts a path argument or `JAVA_SDK_ROOT`. `.github/workflows/ci.yml` runs these checks, type checks, builds, core and adapter tests on Node 22 and 24, and the adapter consumer smoke test on Node 24.

Tests cover YAML parity, definitions, validation, streaming parent/child semantics, extension rules, payload/redaction behavior, general logs and exceptions, metrics, config/environment handling (including PEM and DER CA validation and client certificate/private key checks), HTTP exporter paths and headers, runtime lifecycle and enable toggles, exporter replacement and its failure paths, instance identity, instrumentation scope and provider getters, Java-style diagnostic formatting and raw endpoint authority, propagation wrappers, `TaskTraceContext`, `A2AStreamCancellation`, and the Collector smoke helpers (config generation, `docker run` arguments, probe matrix, NDJSON parsing, and signal lookup).

### Integration smoke tests

The default `npm test` stays offline and Docker-free. Two opt-in scripts exercise the real network path end to end:

| Command | What it runs | Requirements |
| :--- | :--- | :--- |
| `npm run test:collector` | One real `otel/opentelemetry-collector:0.139.0` container with OTLP gRPC and HTTP/protobuf receivers for plaintext, server TLS, and mutual TLS (six modes), then a trace, a `workflow.count` counter, and a log exported through the public `ObservabilitySdk` for each mode | Docker with the image cached or pullable (`OPENAN_COLLECTOR_IMAGE` overrides the image), OpenSSL (`openssl` on `PATH`, `OPENSSL_BIN`, or Git for Windows' bundled `openssl.exe`) |
| `npm run test:security` | One real core Collector with plaintext, TLS, mTLS, and `localhost`-only receivers: failed export before startup and recovery, wrong CA, hostname mismatch, missing/wrong client certificate, mismatched client key, bearer and custom-header authentication through a local HTTPS gateway, and a bounded `flush()` timeout | Same as `npm run test:collector`; no contrib image needed |
| `npm run test:integration` | Both scripts in order | Both of the above |

`npm run test:collector` generates a throwaway CA, a server certificate (SAN `localhost` + `127.0.0.1`, EKU serverAuth), and a client certificate (EKU clientAuth) in a temporary directory with OpenSSL. It waits for the six receiver ports, exports the signals for each mode, then reads the JSON written by the Collector `file` exporter and asserts the resource `service.name`, instrumentation scope, signal names, attributes, trace correlation, log body/severity/event name, and span status. It exits with `SKIP:` and status 0 when Docker or OpenSSL is missing unless `-- --strict` is passed; `-- --keep` keeps the temporary directory for inspection. The container is removed in a `finally` block.

`npm run test:security` generates a throwaway CA, a second unrelated CA, a server certificate for `localhost` + `127.0.0.1`, a `localhost`-only server certificate, and client certificates from both CAs, then runs one core Collector with plaintext, TLS, mTLS, and `localhost`-only receivers. Its 21 checks cover: exports to a not-yet-running Collector fail fast and the same endpoint succeeds after startup; correct CA, hostname, and client certificate work over HTTP/protobuf; wrong CA, hostname mismatch, missing client certificate, and wrong-CA client certificate are rejected over HTTP/protobuf and gRPC with no telemetry reaching the Collector; a client certificate with a non-matching private key is rejected by `ObservabilitySdk.start` with a `TypeError`; `Authorization: Bearer` and a custom `x-openan-api-key` header configured through `headers` reach a local HTTPS authentication gateway in front of the Collector's plaintext OTLP HTTP receiver, while missing or wrong values receive 401 and are never forwarded; and `flush(300)` returns `false` in bounded time when a TCP server accepts connections but never responds, followed by a bounded `close()`. The gateway is used for the bearer check because the cached core Collector image does not ship the contrib `bearertokenauth` extension; `examples/collector/collector-auth-tls-config.yaml` shows that contrib deployment (validated and exercised against `otel/opentelemetry-collector-contrib:0.139.0`), and `examples/collector/collector-config.yaml` is a plaintext local Collector example. Both use the same temporary-directory, `-- --keep`, and `-- --strict` conventions as `npm run test:collector`.

The optional adapter under `a2a/` is built and tested separately: run `npm test` in `a2a/` (30 tests). Its tests cover the real official Client and server handler hooks with an in-memory exporter, client and server unary/streaming spans, early stream stop, error and cancellation status, attribute inheritance, provider attributes and hooks, trace-header propagation, enable toggling, and the package boundary. End-to-end adapter tests use a fake transport; they do not start a Collector.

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
- `src/validation.ts` defines fixed `ValidationReason` values and `warnRejected`, which writes `Observation <signal> rejected reason=<REASON>` plus the rejected signal name and attribute name when known (`ValidationFailure` carries an optional identifier `subject`, bounded by `diagnosticIdentifier`: control characters become `?`, 128-character limit). Identifiers only: attribute values, payloads, and header values never reach the diagnostic channel. Keep new rejection paths value-free.

`Observability` receives `{ captureA2aPayloads, redactSensitiveData }` as its final optional constructor argument; the default is `{ captureA2aPayloads: true, redactSensitiveData: false }`. The SDK passes the resolved values when it creates the facade.

## Providers, exporters, and context

The SDK owns trace, metric, and log providers and does not replace the application's global tracer, meter, or logger providers. It installs the OpenTelemetry asynchronous context manager only when no context manager is already registered.

- All three providers share one `Resource`: default resource plus `service.name` from `SdkConfig.serviceName` and `service.instance.id` resolved from the default resource / last `OTEL_RESOURCE_ATTRIBUTES` entry (trim, keep `+`, decode `%XX`; blank/invalid/>200 characters fall back to a UUID).
- The trace provider uses the resolved sampler (`parentbased_always_on` by default) and registers `A2AStreamCancellation` before the batch span processor.
- Histogram views are installed on the `MeterProvider`: explicit seconds boundaries for the five A2A-T duration metrics by default, or exponential histograms for all histogram instruments with `base2_exponential_bucket_histogram`.
- `Switching*Exporter` holders keep in-flight exports alive and delay old exporter shutdown until those exports complete. `ExportFailures` keeps per-signal cumulative counters; `flush()` compares the shared total with the last reported count and never resets the counters.
- `updateExporters` compares only provider-fixed settings (service name, metric interval, histogram aggregation, payload/redaction policy, span batch, log batch, trace sampler, sampler ratio). Unset options keep the active exporter configuration (`mergeOptions`); `SdkConfig` arguments still merge with `process.env`. It builds replacements, drains current providers, checks `closed` after the drain, installs synchronously, and updates the active config. Old exporter shutdown failure returns `false` without rollback. `enabled` is not compared or applied. Every failure path goes through `rejectUpdate`, which writes one `Observation exporter update failed reason=<REASON>` warning with a fixed reason and, for configuration errors, a sanitized message.

- `setEnabled`/`isEnabled`/`runtimeStatus().enabled` reflect only the switch. `close()` is idempotent and does not force `enabled` to false. The `Observability` enabled callback depends only on the switch.
- `shutdownProviders` shuts down every provider and exporter even when one of them fails. A provider shutdown that rejected with new export failures (the final flush dropped buffered records) is reported as `Observation export failed during close signal=<signal>: buffered records were dropped`; any other provider or exporter shutdown failure rejects `close()`.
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

This repository is the TypeScript port of the Java core module. Java's `observability-sdk-log4j2` appender is not ported. The optional `a2a/` package adapts the official A2A SDK through its plugin API (see [A2A integration](a2a-integration.md)); it is separate from the core package. The Log4j2 appender is replaced by the framework-agnostic `OpenanLogBridge`/`createLogBridge` in the core. Portable core integration points are exported: `OpenanLogBridge`, `createLogBridge`, `enrichA2ASpan`, `borrowA2ASpan`, `A2AStreamCancellation`, and provider getters on both `ObservabilitySdk` and `Observability`. The current OpenTelemetry JS Metrics SDK does not export exemplars even though the metric APIs accept a span/context; document this limitation rather than claiming exemplar support. Parity is behavioral rather than a source-level clone: TypeScript uses promises, plain option objects, and callback-based context scoping instead of Java's `CompletableResultCode`, builders, and `Scope`; use the [API reference](api-reference.md) mapping when porting code.

## Commits and pull requests

- Use Conventional Commit messages, such as `feat(sdk): add TypeScript observability SDK`.
- Sign commits off with DCO: `git commit -s -m "..."`.
- Keep each commit within 1000 added+deleted lines and split by feature.
- Add the 2026 Huawei Apache-2.0 copyright header to new source, test, example, and script files; do not add it to YAML, Markdown, or JSON files.
- Submit pull requests from a personal fork; do not push commits directly to the upstream repository.
- Write pull request titles and descriptions in English and include the verification performed.
- For documentation-only changes, run `git diff --check`, check Markdown links, and run the tests and typechecks as well: documentation-only branches are based on `main` and include the test suite. If the environment prevents running them, state which commands could not run and why.
