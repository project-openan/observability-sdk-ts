# Configuration guide

[简体中文](../zh/配置指南.md) · [API reference](api-reference.md) · [Operations](operations.md) · [Development guide](development-guide.md)

`ObservabilitySdk.start(options?)` resolves OTLP export settings from an explicit options object, supported environment variables, and defaults. Use `new SdkConfig(options)` when you want to resolve or inspect the configuration before starting. TypeScript uses a plain `SdkConfigOptions` object rather than a builder, and configuration durations are milliseconds.

## Precedence and sources

- For each option, an explicit non-`undefined` value wins. Otherwise a nonblank environment variable is used; otherwise the default applies.
- Options resolve independently: an explicit `serviceName` does not prevent `endpoint` or `protocol` from coming from the environment.
- Environment values are read when `start()` or `config.resolve(environ?)` runs. Changing `process.env` does not reconfigure a running SDK. `sdk.updateExporters(config)` resolves its argument again, but only export settings may change.
- Explicit `headers` replace the entire environment header set rather than merging entries.
- For most settings, an invalid explicit value throws a `TypeError` and does not silently fall back. Trace sampler values are the exception: an unrecognized sampler name or an invalid ratio argument emits an OpenTelemetry diagnostic warning and uses the fallback default described in [Trace sampling](#trace-sampling). Configuration errors name the setting and do not echo caller values.
- `config.resolve(environ?)` returns the resolved configuration; `config.diagnosticSummary(environ?)` returns the non-secret summary.

## Example

```ts
import { ObservabilitySdk, SdkConfig } from "openan-observability-sdk";

const config = new SdkConfig({
  serviceName: "diagnosis-agent",
  endpoint: "https://collector.example:4318",
  protocol: "http/protobuf",
  headers: { authorization: "Bearer <token>" },
  trustedCertificate: "certs/collector-ca.pem",
  exportTimeoutMillis: 15000,
  sampler: "parentbased_traceidratio",
  samplerArg: 0.25,
  histogramAggregation: "explicit_bucket_histogram",
});

const sdk = ObservabilitySdk.start(config);
// Record signals with sdk.observe().
if (!(await sdk.flush())) throw new Error("OTLP flush failed or timed out");
await sdk.close();
```

The equivalent environment setup, set before the Node.js process starts:

```powershell
$env:OTEL_SERVICE_NAME = 'diagnosis-agent'
$env:OTEL_EXPORTER_OTLP_PROTOCOL = 'http/protobuf'
$env:OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4318'
$env:OTEL_METRIC_EXPORT_INTERVAL = '10000'
$env:OTEL_EXPORTER_OTLP_TIMEOUT = '10000'
$env:OTEL_TRACES_SAMPLER = 'parentbased_traceidratio'
$env:OTEL_TRACES_SAMPLER_ARG = '0.25'
```

## Options

| Option | Environment variable | Default | Notes |
|---|---|---|---|
| `endpoint` | `OTEL_EXPORTER_OTLP_ENDPOINT` | gRPC: `http://localhost:4317`; HTTP/protobuf: `http://localhost:4318` | Collector base URL. HTTP(S) only, with a host and no user info, query, or fragment; trailing slashes are trimmed. HTTP/protobuf appends `/v1/traces`, `/v1/metrics`, and `/v1/logs`. |
| `protocol` | `OTEL_EXPORTER_OTLP_PROTOCOL` | `grpc` | `grpc` or `http/protobuf`; case-insensitive. |
| `sampler` | `OTEL_TRACES_SAMPLER` | `parentbased_always_on` | Trace sampler name; case-insensitive. Invalid values warn and fall back to `parentbased_always_on`. Fixed at startup. See [Trace sampling](#trace-sampling). |
| `samplerArg` | `OTEL_TRACES_SAMPLER_ARG` | `1.0` | Sampling ratio in `[0, 1]` for `traceidratio` and `parentbased_traceidratio`; ignored for other samplers. Invalid or out-of-range values warn and fall back to `1.0`. Fixed at startup. |
| `serviceName` | `OTEL_SERVICE_NAME` | `unknown_service` | Must be nonblank. Sets `service.name` and always overrides `OTEL_RESOURCE_ATTRIBUTES` `service.name`. |
| `metricIntervalMillis` | `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | Positive safe integer (`>= 1`); periodic metric export interval. |
| `exportTimeoutMillis` | `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000` | Non-negative safe integer; `0` means no exporter deadline. For periodic metrics, the effective reader timeout is bounded by `metricIntervalMillis`. |
| `headers` | `OTEL_EXPORTER_OTLP_HEADERS` | empty | Explicit values are raw and replace environment headers. See [Headers](#headers). |
| `trustedCertificate` | `OTEL_EXPORTER_OTLP_CERTIFICATE` | system trust store | File path to a PEM bundle or DER X.509 CA certificate; requires HTTPS. |
| `clientCertificate`, `clientPrivateKey` | — | unset | PEM certificate and private key file paths for mutual TLS; both are required together and require HTTPS. |
| `enabled` | — | `true` | Initial recording state; use `sdk.setEnabled()` at runtime. |
| `histogramAggregation` | `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION` | `explicit_bucket_histogram` | Also supports `base2_exponential_bucket_histogram`; case-insensitive. TypeScript also accepts the explicit option. |
| `captureA2aPayloads` | — | `true` | When false, omits A2A request/response attributes and replaces `message` log bodies with `[REDACTED]`. |
| `redactSensitiveData` | — | `false` | When true, masks credentials and URL user/query/fragment details. |
| `spanBatch`, `logBatch` | — | queue `2048`, batch `512`, span delay `5000`, log delay `1000`, export timeout `30000` | Each accepts `maxQueueSize`, `maxExportBatchSize`, `scheduleDelayMillis`, and `exportTimeoutMillis`. Queue and batch sizes must be positive safe integers with batch size no larger than queue size; delays and timeouts must be non-negative finite numbers and may be `0`. |

## Trace sampling

`sampler` and `samplerArg` configure the OpenTelemetry JS `TracerProvider` sampler. They follow the `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG` conventions and affect traces only; metrics and logs are not sampled.

| `sampler` value | OpenTelemetry sampler | `samplerArg` |
|---|---|---|
| `always_on` | `AlwaysOnSampler` | ignored |
| `always_off` | `AlwaysOffSampler` | ignored |
| `traceidratio` | `TraceIdRatioBasedSampler(arg)` | ratio in `[0, 1]`; default `1.0` |
| `parentbased_always_on` (default) | `ParentBasedSampler(AlwaysOnSampler)` | ignored |
| `parentbased_always_off` | `ParentBasedSampler(AlwaysOffSampler)` | ignored |
| `parentbased_traceidratio` | `ParentBasedSampler(TraceIdRatioBasedSampler(arg))` | ratio in `[0, 1]`; default `1.0` |

- Sampler names are case-insensitive. The explicit TypeScript `samplerArg` option must be a finite number in `[0, 1]`; the environment variable is parsed as a base-10 number (scientific notation is accepted). `0` samples no spans, `1` samples all spans, and an intermediate ratio samples a fraction determined by the trace ID.
- An omitted ratio argument defaults to `1.0`. `samplerArg` is ignored and normalized to `1.0` for the other four samplers.
- Explicit options take precedence over nonblank environment values, which take precedence over defaults. A blank environment value is treated as unset. `samplerArg` is read only when the resolved sampler is a ratio sampler; an explicit ratio sampler can therefore take its argument from `OTEL_TRACES_SAMPLER_ARG`.
- Unlike other configuration errors, an unrecognized sampler name or an invalid or out-of-range argument logs an OpenTelemetry diagnostic warning and falls back to `parentbased_always_on` (invalid sampler) or `1.0` (invalid argument); it does not throw. An invalid explicit sampler therefore falls back to the default rather than to an environment value.
- The parent-based samplers inherit the sampled flag from a valid parent span context; the root sampler decides when no parent exists. The SDK does not replace the application's global tracer provider, so this setting applies to spans created by the SDK and through its tracer provider getter, not to tracers obtained from a separate or global provider.
- `sampler` and `samplerArg` are fixed at startup. `updateExporters()` rejects a change to either as a provider-fixed difference.
- `diagnosticSummary()` always reports `sampler` and `samplerSource`; for ratio samplers it also reports `samplerArg` (as a decimal string) and `samplerArgSource`.
- The OpenTelemetry JS SDK implements the six samplers above; `jaeger_remote` and `xray` are not supported and are treated as unrecognized. The Java core SDK v1.0.0 does not expose a sampler option.

## Headers

- `OTEL_EXPORTER_OTLP_HEADERS` is a comma-separated list of `key=value` pairs. Values use `%XX` decoding, and `+` is decoded as a space (Java `URLDecoder` semantics). Percent-encode a literal comma in a value as `%2C`.
- Values passed in `SdkConfigOptions.headers` are raw and are not decoded. Passing explicit headers replaces the environment set.
- Header names are normalized to lowercase. Duplicate names after normalization, invalid names, non-string values, and control characters are rejected with value-free error messages.
- Keep credentials out of source control and logs. The diagnostic summary reports only the header source, not names or values.

## TLS and mutual TLS

- `trustedCertificate` and `OTEL_EXPORTER_OTLP_CERTIFICATE` are file paths. A PEM bundle (one or more `CERTIFICATE` blocks) or a DER X.509 CA certificate is accepted; PEM input is validated, and DER input is converted to PEM for Node TLS. This setting requires an `https://` endpoint.
- `clientCertificate` and `clientPrivateKey` are PEM file paths and must be supplied together. The certificate must be PEM X.509 and the key must be a PEM private key; Node's secure-context validation rejects invalid or mismatched pairs. Client TLS also requires an `https://` endpoint.
- For gRPC, the CA and client credentials are passed to the gRPC credentials used by all three exporters. For HTTP/protobuf, they are supplied to the Node HTTP agent for HTTPS requests.
- TLS material is omitted from `diagnosticSummary()`. Errors name the setting but do not echo certificate or key contents.

## Batch, timeouts, and histogram aggregation

- `spanBatch` and `logBatch` control the in-process batch processors. Defaults are `maxQueueSize: 2048`, `maxExportBatchSize: 512`, `scheduleDelayMillis: 5000` for spans and `1000` for logs, and `exportTimeoutMillis: 30000`. `maxQueueSize` and `maxExportBatchSize` must be positive safe integers with `maxExportBatchSize <= maxQueueSize`. `scheduleDelayMillis` and `exportTimeoutMillis` must be non-negative finite numbers; `0` is allowed.
- `metricIntervalMillis` controls periodic metric export and must be a positive safe integer. `exportTimeoutMillis` must be a non-negative safe integer; `0` means no exporter deadline for the OTLP exporters. In that case batch processors use the Node.js maximum timer value, while the periodic metric reader uses the export interval as its timeout. For a nonzero export timeout, the periodic reader timeout is `min(exportTimeoutMillis, metricIntervalMillis)` (at least 1 ms).
- `sdk.flush(timeoutMillis?)` has its own default timeout of 30000 ms and is not configured by `exportTimeoutMillis`. `sdk.updateExporters(config)` drains current providers using the replacement `exportTimeoutMillis`, or 30000 ms when that value is `0`. See [Operations](operations.md).
- `histogramAggregation` is case-insensitive and can be set explicitly or through `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION` (Java exposes it through the environment only). `explicit_bucket_histogram` (default) installs fixed boundaries in seconds `[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600]` for the five A2A-T duration metrics (`gen_ai.agent.a2at.{task,authorization,workflow,step,substep}.duration`). The A2A protocol duration histograms keep the OpenTelemetry JS SDK default aggregation. `base2_exponential_bucket_histogram` applies exponential histogram aggregation to every histogram instrument.
- Metric samples for duration metrics are in seconds (YAML `unit: s`); the configuration fields above are in milliseconds. Very large timer values are clamped to the Node.js timer range (`2147483647` ms) for batch processors and the periodic metric reader.

## Instance identity

All three providers share one OpenTelemetry `Resource`. `service.name` is always the configured `serviceName`. `service.instance.id` is resolved in this order:

1. Start from the default resource's `service.instance.id` when present.
2. Scan `OTEL_RESOURCE_ATTRIBUTES` left to right; the last `service.instance.id` entry wins.
3. Trim the raw value, preserve `+`, and decode `%XX` sequences.
4. Fall back to a random UUID when the result is blank, cannot be decoded, or exceeds 200 characters.

The resolved value is fixed at startup and is not changed by `updateExporters()`.

## Diagnostics and live exporter updates

`sdk.diagnosticSummary()` returns a frozen string map with these keys: `endpointOrigin`, `protocol`, `serviceName`, `metricInterval`, `exportTimeout`, `histogramAggregation`, `captureA2aPayloads`, `redactSensitiveData`, `sampler`, `endpointSource`, `protocolSource`, `serviceNameSource`, `metricIntervalSource`, `exportTimeoutSource`, `headersSource`, `histogramAggregationSource`, `samplerSource`, and `sdkVersion`. When `sampler` is `traceidratio` or `parentbased_traceidratio`, the map also contains `samplerArg` and `samplerArgSource`.

- `endpointOrigin` is the configured `scheme://authority` with the raw authority preserved (host casing and explicit default ports are not normalized). Endpoint paths, header values, and TLS material are omitted.
- `metricInterval` and `exportTimeout` use Java `Duration.toString()` style: `60000` ms is `PT1M`, `3600000` ms is `PT1H`, `10000` ms is `PT10S`, `90000` ms is `PT1M30S`, and `0` ms is `PT0S`.
- Sources are `builder`, `environment`, or `default`. For provider-fixed diagnostic fields (`serviceName`, `metricInterval`, `histogramAggregation`, `sampler`, `samplerArg`), the reported sources remain the startup sources after `updateExporters()`; export-setting sources reflect the active configuration.
- `sdkVersion` is read from `package.json` and is `"unknown"` when unavailable.
- `SdkConfig.diagnosticSummary(environ?)` returns the same configuration-only summary without `sdkVersion` or the provider-fixed source overrides.

`sdk.updateExporters(config)` returns `Promise<boolean>` and replaces the exporters of the existing trace, metric, and log pipelines. It first builds replacement exporters, flushes current providers, then swaps all three exporters. Only `endpoint`, `protocol`, `headers`, `exportTimeoutMillis`, and TLS credentials may change. Provider-fixed settings are `serviceName`, `metricIntervalMillis`, `histogramAggregation`, `captureA2aPayloads`, `redactSensitiveData`, `spanBatch`, `logBatch`, `sampler`, and `samplerArg`. `enabled` is neither compared nor applied; use `sdk.setEnabled()` for the recording switch.

Options that are not set keep the active exporter configuration, so a partial update such as `{ headers }` only replaces the headers. A `SdkConfig` passed to `updateExporters` merges with `process.env` the same way as `start()`; to force an explicit value, use a plain options object.

The update returns `false` when the SDK is closed or already reconfiguring, when configuration resolution or exporter construction fails, when provider-fixed settings differ, when the pre-swap provider flush fails or exceeds its timeout, or when the SDK closes during that flush. In the flush-failure and close-during-flush cases, replacement exporters are shut down and not installed. After installation, a failure to shut down an old exporter makes the update return `false` without rolling back the replacement; `diagnosticSummary()` reports the active configuration. In-flight exports finish before a retired exporter is shut down. `runtimeStatus().reconfiguring` is `true` while an update is in progress.

Every failed update writes one `console.warn` line, `Observation exporter update failed reason=<REASON>`, optionally followed by `changed=<settings>` or a sanitized `error="<message>"`. The reasons are `INVALID_CONFIG`, `SDK_CLOSED`, `UPDATE_IN_PROGRESS`, `PROVIDER_SETTINGS_CHANGED`, `EXPORTER_INIT_FAILED`, `FLUSH_FAILED`, `EXPORTER_SHUTDOWN_FAILED`, and `INTERNAL_ERROR`.

## Configuration errors

Invalid configuration throws a `TypeError` whose message has the form `Invalid <setting> (<origin>): <detail>`. The origin is the environment variable name, for example `Invalid OTLP protocol (OTEL_EXPORTER_OTLP_PROTOCOL): expected "grpc" or "http/protobuf", got "http"`, or `option "<name>"` for a value passed in code. For non-secret settings such as the protocol, histogram aggregation, service name, and numeric or boolean values, the detail repeats the rejected value (bounded to 64 characters). Endpoint URLs, header values, and file paths are never echoed; certificate errors only say that the file cannot be read or is not a PEM or DER X.509 certificate.
