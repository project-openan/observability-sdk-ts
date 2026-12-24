# TypeScript SDK documentation

[简体中文](../zh/README.md)

These pages describe the TypeScript SDK for OpenAN observability signals. For installation and a quick start, see the [English README](../../README.md) or the [Chinese README](../../README.zh-CN.md).

For a first integration, follow this order:

1. [Development guide](development-guide.md): build, test, module boundaries, and maintenance.
2. [Configuration guide](configuration.md): explicit options, environment variables, precedence, defaults, headers, TLS, batch/timeout, histograms, instance identity, exporter updates, and diagnostics.
3. [Signal catalog](signal-catalog.md): coverage, trace/metric/log names, units, `SignalNames`, extension rules, and the YAML source of truth.
4. [API reference](api-reference.md): public API, lifecycle, propagation, and the Java to TypeScript API mapping.
5. [OpenTelemetry mapping](otel-mapping.md): exported span kinds and names, metric types and units, log EventName, resource, instrumentation scope `a2at.observability`, and exemplar limitations.
6. [Durable tasks and webhooks](durable-task-context.md): `TaskTraceContext` capture/restore and host responsibilities.
7. [Operations and verification](operations.md): flush/close/updateExporters, failure counts, diagnostics, timeouts, and troubleshooting.
8. [Business metrics view](business-metrics-view.md): example query and dashboard definitions for Workflow, A2A-T and Agent execution; verify data sources and backend support before use. JavaScript exemplar limitations are called out.
9. [A2A adapter integration guide](a2a-integration.md): optional in-repo plugin package for the official A2A JavaScript SDK; dependency status, local preparation, registration, span/metric mapping, propagation, and limitations.

The current OpenTelemetry JS Metrics SDK does not export exemplars. Java's Log4j2 appender is not ported; the optional [A2A adapter integration guide](a2a-integration.md) covers the in-repo plugin package for the official JavaScript SDK. See the [API reference](api-reference.md#known-limitations) for the full list of known limitations.
