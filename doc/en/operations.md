# Operations and verification

[简体中文](../zh/运维排障.md) · [Configuration guide](configuration.md) · [Durable tasks and webhooks](durable-task-context.md) · [API reference](api-reference.md)

Use this checklist to find where a signal is lost: the recording switch, instrumentation, export, Collector, or backend. The SDK reports local state and exporter outcomes; it cannot prove that a Collector or backend stored a signal.

## Check each stage

1. **Effective configuration:** inspect `sdk.diagnosticSummary()` and `sdk.runtimeStatus()` for endpoint origin, protocol, service name, sources, trace sampler and ratio (when applicable), recording state, `closed`, and `reconfiguring`. Check `sdk.isEnabled()` and `observe.isEnabled()`. `sdk.signalDefinitionVersions()` reports the bundled YAML versions. The summary omits endpoint paths, headers, and TLS material, but host and service names can still be sensitive in your environment.
2. **Instrumentation:** confirm the real request reaches the code that calls `observe.trace`, `observe.metric`, `observe.log`, or `observe.logRecord`. Spans must be ended. Structured inputs must match the YAML allowlist, required fields, types, and dimensions. Rejected signals are dropped with a fixed-reason `console.warn` message that does not include caller names or values. Check whether `captureA2aPayloads` or `redactSensitiveData` intentionally removed content.
3. **Export:** call `await sdk.flush(timeoutMillis?)` before shutdown and check the boolean result. Inspect `sdk.exportFailureCounts()` and then `await sdk.close()`. `true` means no timeout or detected exporter failure was observed; it does not prove Collector or backend storage.
4. **Collector:** verify the receiver protocol and port, TLS, authentication headers, and that the traces, metrics, and logs pipelines are all configured. Inspect Collector logs or a debug exporter. For HTTP/protobuf, confirm the SDK's appended paths reach the right receiver.
5. **Backend:** query by service, instance, and time range. Check ingestion errors, retention, tenant routing, and query translation. An HTTP success from the Collector alone does not establish backend storage.

## Common symptoms

| Symptom | Check first | Next step |
|---|---|---|
| All three signals missing | `runtimeStatus()`, `isEnabled()`, endpoint and protocol, network reachability, TLS and authentication | Check the recording switch, then verify Collector reception with a debug exporter and inspect downstream export. |
| Traces present, metrics missing | Whether the application calls `observe.metric`, metric names and required dimensions, the export interval, and `flush()` | Inspect rejection warnings, Collector metric reception, and backend series names and time range. Metrics export periodically, not on every call. |
| Metrics present, traces missing | Span creation and `end()`/`close()`, rejection warnings, batch queue and `flush()` | Compare application and Collector logs; inspect `exportFailureCounts().trace` and connectivity. |
| Traces missing or only a fraction present | `diagnosticSummary().sampler` and `samplerArg`, `OTEL_TRACES_SAMPLER` / `OTEL_TRACES_SAMPLER_ARG`, and the parent span's sampled flag | Choose `always_on` for diagnosis, or a parent-based sampler for production. Remember that metrics and logs are not sampled by this setting. |
| Logs not correlated to a trace | Whether `{ span }` or `{ context }` was passed, or the correct span was active when logging | Use `span.makeCurrent(callback)` or `TraceContextPropagation` helpers; inspect actual W3C headers across processes. |
| A signal is present but an attribute is missing | Whether the real caller supplied it, whether the signal allows it, and when it was written | Check the YAML allowlist and required fields; for async work, make sure the attribute is written before the span ends. Payload capture or redaction may also remove it. |
| `updateExporters()` returns `false` | `runtimeStatus()` (`closed`, `reconfiguring`), provider-fixed settings, configuration/TLS errors, and pre-swap flush failures | Keep the current exporters; after an old-exporter shutdown failure, inspect `diagnosticSummary()` because the replacement may already be active. |
| Startup fails with a TLS or endpoint error | `https://` requirement, certificate file paths and format, client certificate/key pairing, endpoint syntax | Correct the setting named in the error. The error does not echo certificate or key contents. |
| HTTP/protobuf receives 404 | The configured base endpoint | Supply the Collector base URL without `/v1/traces`, `/v1/metrics`, or `/v1/logs`; the SDK appends them. |
| HTTP/protobuf receives 401 or 403 | Authentication headers | Check explicit headers or `OTEL_EXPORTER_OTLP_HEADERS` decoding and Collector authentication. |
| Signals disappear under load or at process exit | Queue limits, batch delay/timeout, `flush()` timeout, and abrupt termination | Flush before exit; tune batch settings; do not rely on the SDK for durable delivery. |

## Flush, close, and exporter replacement

- `sdk.flush(timeoutMillis?)` and `sdk.forceFlush(timeoutMillis?)` flush all three providers and return `Promise<boolean>`. The default timeout is 30000 ms. The value must be a finite non-negative number; otherwise a `TypeError` is thrown.
- A flush returns `false` when any provider's `forceFlush` rejects or does not settle within the timeout, or when an exporter failed since the previous flush. A failed flush still updates the failure baseline used by the next flush. `exportFailureCounts()` is never reset by a flush.
- `sdk.close()` is idempotent and returns the same promise on repeated calls. It flushes and shuts down all providers, retires every exporter even when a provider failed, and does not change the `enabled` switch. Export failures during the final flush are reported as `Observation export failed during close signal=<trace|metric|log>: buffered records were dropped` warnings and do not reject; any other provider or exporter shutdown failure rejects the returned promise. Do not rely on signals recorded after `close()`; `setEnabled()` remains callable but does not restart the providers.
- `sdk.updateExporters(config)` returns `Promise<boolean>`. It builds replacement exporters, flushes current providers using the replacement `exportTimeoutMillis` (or 30000 ms when that value is `0`), checks that the SDK did not close, then swaps all three exporters. Options that are not set keep the active exporter configuration, so a partial update only replaces what it specifies. Only `endpoint`, `protocol`, `headers`, `exportTimeoutMillis`, and TLS credentials may change. Provider-fixed settings are `serviceName`, `metricIntervalMillis`, `histogramAggregation`, `captureA2aPayloads`, `redactSensitiveData`, `spanBatch`, `logBatch`, `sampler`, and `samplerArg`. `enabled` is neither compared nor applied; use `setEnabled()` for the recording switch.

- The update returns `false` when the SDK is closed or already reconfiguring, when configuration resolution or exporter construction fails, when provider-fixed settings differ, when the pre-swap flush fails or exceeds its timeout, or when the SDK closes during the flush. Replacement exporters are shut down and not installed on failure before the swap.
- Every failed update writes one `console.warn` line: `Observation exporter update failed reason=<REASON>`, optionally followed by `changed=<settings>` or a sanitized `error="<message>"`. The reasons are `INVALID_CONFIG`, `SDK_CLOSED`, `UPDATE_IN_PROGRESS`, `PROVIDER_SETTINGS_CHANGED`, `EXPORTER_INIT_FAILED`, `FLUSH_FAILED`, `EXPORTER_SHUTDOWN_FAILED`, and `INTERNAL_ERROR`.
- After installation, a failure to shut down an old exporter makes the update return `false` without rolling back the replacement; `diagnosticSummary()` reports the active configuration. In-flight exports finish before a retired exporter is shut down. `runtimeStatus().reconfiguring` is `true` while an update is in progress, and a second concurrent update returns `false`.

```ts
const updated = await sdk.updateExporters({
  ...currentOptions, // keep the running SDK's provider-fixed settings
  endpoint: "https://collector-b.example:4318",
  protocol: "http/protobuf",
  headers: { authorization: "Bearer <token>" },
});
if (!updated) {
  console.error("exporter update failed", sdk.runtimeStatus(), sdk.diagnosticSummary());
}
```

## Diagnostics and failure counts

- `sdk.diagnosticSummary()` returns a frozen string map with `endpointOrigin`, `protocol`, `serviceName`, `metricInterval`, `exportTimeout`, `histogramAggregation`, `captureA2aPayloads`, `redactSensitiveData`, `sampler`, the source keys (including `samplerSource`), and `sdkVersion`. Ratio samplers also report `samplerArg` and `samplerArgSource`. `endpointOrigin` preserves the raw `scheme://authority` (host casing and explicit default ports). `metricInterval` and `exportTimeout` are Java `Duration.toString()` style strings such as `PT1M`, `PT1H`, `PT10S`, `PT1M30S`, and `PT0S`. Endpoint paths, header names and values, and TLS material are omitted. Do not log the summary blindly if the host or service name is sensitive.
- `sdk.exportFailureCounts()` returns frozen cumulative failed export batches per signal: `{ trace, metric, log }`. Counts are not reset by `flush()` or `updateExporters()`. Queue drops, validation rejections, and failures that never reach an exporter are not counted; exporter callback failures, thrown callbacks, and missing callback results are counted as failed batches. The counts cannot confirm backend storage.
- Structured signal rejections and general-log rejections produce a local `console.warn` diagnostic: `Observation <signal> rejected reason=<REASON> name="<signal name>" attribute="<attribute>"`. The reason is one of `UNKNOWN_SIGNAL`, `INVALID_KIND`, `INVALID_ATTRIBUTE`, `INVALID_TYPE`, `INVALID_VALUE`, `MISSING_REQUIRED_ATTRIBUTE`, `INVALID_EXTENSION`, `INVALID_ARGUMENT`, or `INTERNAL_ERROR`; `name` and `attribute` identify the rejected signal or attribute and are omitted when unknown. The message omits attribute values, bodies, and exception messages. A warning does not establish that the log exporter is operational.
- `ObservationSpan.error(error)` records an `exception` event with only `exception.type` and cleaned `exception.message`; general `logRecord` exceptions use `exception.type` and `exception.message` (`Type: message` when a message is present). Stack traces are never exported. Recorded values can still contain sensitive content when redaction is disabled.

## Timeouts and batch limits

| Setting | Default | Constraint |
|---|---|---|
| `metricIntervalMillis` | `60000` | Positive safe integer (`>= 1`); values above `2147483647` are clamped for the periodic reader. |
| `exportTimeoutMillis` | `10000` | Non-negative safe integer; `0` means no exporter deadline for OTLP exporters. Batch processors use the maximum Node.js timer value; the periodic metric reader uses the export interval as its timeout. For nonzero values, the periodic reader timeout is `min(exportTimeoutMillis, metricIntervalMillis)`. |
| `spanBatch.maxQueueSize`, `logBatch.maxQueueSize` | `2048` | Positive safe integer. |
| `spanBatch.maxExportBatchSize`, `logBatch.maxExportBatchSize` | `512` | Positive safe integer and no larger than the queue size. |
| `spanBatch.scheduleDelayMillis` | `5000` | Non-negative finite number; `0` allowed; clamped to `2147483647` ms. |
| `logBatch.scheduleDelayMillis` | `1000` | Non-negative finite number; `0` allowed; clamped to `2147483647` ms. |
| `spanBatch.exportTimeoutMillis`, `logBatch.exportTimeoutMillis` | `30000` | Non-negative finite number; `0` maps to the maximum Node.js timer value. |
| `flush(timeoutMillis?)` | `30000` | Finite non-negative number; `0` leaves no waiting budget. Independent of `exportTimeoutMillis`. |
| `updateExporters()` drain timeout | replacement `exportTimeoutMillis` or `30000` when `0` | Uses the replacement configuration. |

Trace and log batches use in-process queues; metrics aggregate and export periodically. Abrupt termination, a full queue, or an unreachable Collector can lose data. The SDK has no durable queue and no local replay. A flush cannot recover already lost records. Deployments that require durable delivery need a separately designed and tested forwarding path.

## TLS, endpoint, and Collector checks

- `endpoint` must be `http://` or `https://` with a host and no user info, query, or fragment. Trailing slashes are trimmed. For HTTP/protobuf, supply the base URL; the SDK appends `/v1/traces`, `/v1/metrics`, and `/v1/logs`. The conventional ports are 4317 for gRPC and 4318 for HTTP/protobuf, but match the Collector's actual receiver configuration. `localhost` means the application process's network namespace.
- `protocol` must be `grpc` or `http/protobuf` (case-insensitive). A wrong protocol can produce connection errors or HTTP 404 responses even when the Collector is healthy.
- `trustedCertificate` (or `OTEL_EXPORTER_OTLP_CERTIFICATE`) is a file path to a PEM bundle or DER X.509 CA certificate and requires HTTPS. `clientCertificate` and `clientPrivateKey` are PEM file paths; both are required, must form a valid pair, and require HTTPS. Check that the process can read the files and that the certificate is the expected CA or client identity. Errors name the setting but never echo key or certificate contents.
- Header authentication: explicit `headers` values are raw; environment values use `%XX` decoding and `+` as space. Names are normalized to lowercase, and duplicate normalized names, invalid names, and control characters are rejected. Confirm the header reaches the Collector and that the Collector's authentication extension expects it.
- Collector checks: verify the receiver listens on the selected protocol and port, TLS server settings and client CA, authentication, and pipelines for traces, metrics, and logs. Use a debug exporter or Collector logs to confirm reception, then inspect downstream exporter errors separately.
- To reproduce these checks against a real Collector, run `npm run test:collector` (plaintext, TLS, and mTLS receivers over OTLP HTTP/protobuf and gRPC) and `npm run test:security` (wrong CA, hostname mismatch, missing or wrong client certificates, header authentication through a local gateway, recovery after a failed startup, and a bounded `flush()` timeout). Both need Docker and OpenSSL and are described in the [development guide](development-guide.md#integration-smoke-tests).
- Backend checks: verify tenant, service name, instance ID, time window, retention, and query permissions. Collector HTTP success alone does not prove storage.

## Enable/disable and instance identity

- `sdk.setEnabled(false)` stops creation of new signals (traces, metrics, logs, and general log records); existing spans can still be ended. `sdk.setEnabled(true)` resumes recording. `sdk.isEnabled()`, `sdk.runtimeStatus().enabled`, and `observe.isEnabled()` reflect only this switch, not Collector health. `close()` does not force the switch to `false`, and `setEnabled()` is allowed after `close()`.
- The `enabled` option sets the initial state. `updateExporters()` ignores `enabled`; use `setEnabled()` instead.
- `service.instance.id` distinguishes instances. It is resolved at startup from the default resource and the last `service.instance.id` entry in `OTEL_RESOURCE_ATTRIBUTES` (trimmed, `+` preserved, `%XX` decoded), falling back to a random UUID when blank, undecodable, or over 200 characters. It is fixed at startup and is not changed by `updateExporters()`. Set `OTEL_RESOURCE_ATTRIBUTES` before starting the process for a stable identity; restarts with a random ID appear as new instances. `service.name` is always the configured `serviceName`; `OTEL_RESOURCE_ATTRIBUTES` cannot override it.

See [Durable tasks and webhooks](durable-task-context.md) for cross-process trace recovery and host responsibilities.
