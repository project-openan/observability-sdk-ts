# API 参考

[English](../en/api-reference.md) · [开发指南](开发指南.md) · [配置指南](配置指南.md) · [信号目录](信号目录.md) · [OTel 映射说明](OTel映射说明.md) · [长周期任务与 Webhook](长周期任务与Webhook.md) · [运维排障](运维排障.md)

## 兼容性

TypeScript SDK 以 Java 核心 SDK v1.0.0 为行为基线。信号定义与 Java `observability/zh/*.yaml` 逐字节一致（`a2at`、`agent`、`workflow`，版本 `1.0.0`）。SDK 创建的 Trace、Metric 与 Log 使用 `a2at.observability` Instrumentation Scope 名称。Java 的 `observability-sdk-a2a-java` 适配模块与 `observability-sdk-log4j2` Appender 不属于本包；A2A 集成见可选 [A2A 适配包](#a2a-adapter)。Log4j2 Appender 由本包导出的框架无关 [`OpenanLogBridge`](#log-bridge) 替代。下列 API 保留 TypeScript 命名；它不是 Java 的源码级复刻。语言习惯差异见 [Java 到 TypeScript 的 API 映射](#java-to-typescript-api-mapping)，能力差异见 [已知限制](#known-limitations)。

## 启动和管理 SDK

`ObservabilitySdk.start(config?)` 解析显式配置与支持的环境变量，创建 Trace、Metric、Log Provider 并返回 SDK 实例。当前依赖要求 Node.js 22.15 或更高版本。`start(null)` 抛出 `TypeError`。

- `sdk.observe()` 返回 `Observability` 门面。
- `observe.getTracerProvider()`、`observe.getMeterProvider()`、`observe.getLoggerProvider()` 返回与 `sdk` 对应 getter 相同的 Provider 实例；独立构造的 `new Observability(...)` 门面返回 `undefined`。
- `sdk.setEnabled(value)` 修改记录开关；`close()` 后仍可调用。
- `sdk.isEnabled()` 只反映记录开关（`close()` 后亦然），不代表导出健康状态。
- `sdk.runtimeStatus()` 返回冻结的 `{ enabled, closed, reconfiguring }` 快照。
- `sdk.signalDefinitionVersions()` 返回冻结的 `{ a2at: "1.0.0", agent: "1.0.0", workflow: "1.0.0" }`。
- `sdk.diagnosticSummary()` 返回冻结的字符串 map：`endpointOrigin`、`protocol`、`serviceName`、`metricInterval`、`exportTimeout`、`histogramAggregation`、`captureA2aPayloads`、`redactSensitiveData`、`sampler`、`endpointSource`、`protocolSource`、`serviceNameSource`、`metricIntervalSource`、`exportTimeoutSource`、`headersSource`、`histogramAggregationSource`、`samplerSource` 与 `sdkVersion`。当采样器是比例采样器时，map 还包含 `samplerArg` 与 `samplerArgSource`。`endpointOrigin` 保留配置的原始 authority（`scheme://authority`，保留主机大小写与显式默认端口），不是 URL 归一化后的 origin。`metricInterval` 与 `exportTimeout` 使用 Java `Duration.toString()` 风格，例如 `PT1M`、`PT1H`、`PT10S`、`PT1M30S`、`PT0S`。来源为 `builder`、`environment` 或 `default`。对于 Provider 固定项的诊断字段（`serviceName`、`metricInterval`、`histogramAggregation`、`sampler`、`samplerArg`），`updateExporters` 后报告的来源仍是启动时的来源；导出配置项的来源反映当前生效配置。`sdkVersion` 从 `package.json` 读取，不可用时为 `"unknown"`。不包含 Endpoint 路径、Header 值或 TLS 材料。
- `sdk.exportFailureCounts()` 返回冻结的累计失败导出批次数 `{ trace, metric, log }`，不会因 flush 或 Exporter 更新清零。队列丢弃、被拒绝的输入与未到达 Exporter 的失败不计入。
- `sdk.flush(timeoutMillis?)` / `sdk.forceFlush(timeoutMillis?)` 刷新所有 Provider；Provider flush 失败或超时，或自上次 flush 以来有 Exporter 失败时返回 `false`。默认超时 30000 毫秒；`timeoutMillis` 必须是非负有限数值，否则抛出 `TypeError`。每次 flush 会更新下一次 flush 使用的失败基线，但不会清零 `exportFailureCounts()`。
- `sdk.close()` 刷新并关闭 Provider，并退役所有 Exporter。它幂等，重复调用返回同一 Promise，且不会改变配置的 `enabled` 开关。最后一次刷新中的导出失败会以 `Observation export failed during close signal=<trace|metric|log>: buffered records were dropped` 告警报告且不会 reject（缓冲记录本就会丢弃）；其他 Provider 或 Exporter 关闭失败会使返回的 Promise reject。
- `sdk.updateExporters(config)` 替换既有管线使用的 Exporter，见下文。
- `sdk.getTracerProvider()`、`sdk.getMeterProvider()`、`sdk.getLoggerProvider()` 返回 SDK 自有的 OpenTelemetry Provider，供第三方埋点使用。SDK 创建的遥测使用 `a2at.observability` Scope；第三方埋点自行选择 Scope 名称并控制启停与生命周期。

## 配置

`ObservabilitySdk.start` 接受 `SdkConfigOptions`，也可传入 `new SdkConfig(options)`。`config.resolve(environ?)` 返回解析后的配置；`config.diagnosticSummary(environ?)` 返回字符串键诊断摘要。显式选项优先于非空环境变量值，环境变量值优先于默认值；每个配置项独立解析。显式 `headers` 会整体替换环境变量 Header 集合，而不是与其合并。配置中的时长单位为毫秒；Metric 仪器使用 YAML 单位（所有时长 Metric 使用秒）。Trace 采样配置不遵循“配置错误即抛异常”的规则：无效采样器名称或比例参数会输出诊断告警并回退到默认值，见下文。

| 配置项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `endpoint` | `OTEL_EXPORTER_OTLP_ENDPOINT` | 随协议选择 | Collector 基础 URL。仅支持 HTTP(S)，必须有主机名，且不能包含用户信息、查询参数或 fragment；末尾斜杠会被移除。HTTP/protobuf 会补上 `/v1/traces`、`/v1/metrics`、`/v1/logs`。 |
| `protocol` | `OTEL_EXPORTER_OTLP_PROTOCOL` | `grpc` | 大小写不敏感；支持 `grpc` 和 `http/protobuf`。 |
| `sampler` | `OTEL_TRACES_SAMPLER` | `parentbased_always_on` | 大小写不敏感的采样器名称：`always_on`、`always_off`、`traceidratio`、`parentbased_always_on`、`parentbased_always_off` 或 `parentbased_traceidratio`。无效值告警并回退到 `parentbased_always_on`。启动时固定。 |
| `samplerArg` | `OTEL_TRACES_SAMPLER_ARG` | `1.0` | `traceidratio` 与 `parentbased_traceidratio` 的有限比例，范围 `[0, 1]`；其他采样器忽略并归一化为 `1.0`。无效或越界值告警并回退到 `1.0`。显式选项为数值；环境变量按十进制数值解析，支持科学计数法。启动时固定。 |
| `serviceName` | `OTEL_SERVICE_NAME` | `unknown_service` | 必须是非空白字符串。设置资源属性 `service.name`，始终覆盖 `OTEL_RESOURCE_ATTRIBUTES` 中的 `service.name`。 |
| `metricIntervalMillis` | `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | 正的安全整数（`>= 1`）。 |
| `exportTimeoutMillis` | `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000` | 非负安全整数；`0` 表示不设置 Exporter 截止时间。周期 Metric Reader 的有效超时受 `metricIntervalMillis` 限制。 |
| `headers` | `OTEL_EXPORTER_OTLP_HEADERS` | 环境变量或空 | 显式值保持原样，并整体替换环境变量 Header 集合。名称归一化为小写；归一化后重名、非法名称与控制字符会被拒绝。 |
| `trustedCertificate` | `OTEL_EXPORTER_OTLP_CERTIFICATE` | 系统信任库 | PEM Bundle 或 DER X.509 CA 证书文件路径，用于 HTTPS Collector TLS 校验。 |
| `clientCertificate`、`clientPrivateKey` | — | 未设置 | 双向 TLS 的 PEM 证书与私钥文件路径；必须同时配置，且要求 HTTPS。 |
| `enabled` | — | `true` | 初始记录状态。 |
| `histogramAggregation` | `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION` | `explicit_bucket_histogram` | 也支持 `base2_exponential_bucket_histogram`；大小写不敏感。TypeScript 既接受显式选项，也接受环境变量。 |
| `captureA2aPayloads` | — | `true` | 为 false 时省略 A2A request/response 属性，并把 message 日志正文替换为 `[REDACTED]`。 |
| `redactSensitiveData` | — | `false` | 为 true 时脱敏凭据与 URL 用户信息/查询参数。 |
| `spanBatch`、`logBatch` | — | 队列 `2048`、批次 `512` | 支持 `maxQueueSize`、`maxExportBatchSize`、`scheduleDelayMillis`（默认 5000 / 1000）、`exportTimeoutMillis`（默认 30000）。队列与批次大小必须是正的安全整数，批次大小不得大于队列大小；延迟与超时必须是非负有限数值，允许为 0。 |

环境变量中的 Header 值按 Java `URLDecoder` 语义解码：`%XX` 解码，`+` 解码为空格。显式 Header 值不进行解码。配置错误会指出设置名，但不回显调用方传入的值。

`histogramAggregation=explicit_bucket_histogram` 为 `gen_ai.agent.a2at.{task,authorization,workflow,step,substep}.duration` 配置固定的**秒**边界 `[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600]`；A2A 协议时长直方图保留 OpenTelemetry JS SDK 的默认聚合。`base2_exponential_bucket_histogram` 对所有 Histogram 仪器应用指数直方图聚合。

来源以 `builder`（显式选项）、`environment` 或 `default` 表示。

`sampler` 与 `samplerArg` 配置 OpenTelemetry JS Tracer Provider 的采样器，只影响 Trace，Metric 与 Log 不会被采样。`always_on` 与 `always_off` 使用对应采样器，`traceidratio` 使用 `TraceIdRatioBasedSampler`，三个 `parentbased_*` 名称会把对应的根采样器包装为 `ParentBasedSampler`。基于父级的采样器从有效的父 Span 上下文继承采样标志，没有父级时由根采样器决定。JS SDK 不实现 `jaeger_remote` 与 `xray`，会将其视为无法识别的值。显式选项优先于非空环境变量；显式比例采样器可以使用来自 `OTEL_TRACES_SAMPLER_ARG` 的比例。无效值会输出 OpenTelemetry 诊断告警并回退到 `parentbased_always_on` 或 `1.0`，不抛出异常；无效的显式采样器会回退到默认值，而不是环境变量值。该配置在启动时固定，作用于 SDK 创建的 Span 以及通过其 Tracer Provider getter 获取的 Tracer，不作用于来自其他独立或全局 Provider 的 Tracer。Java 核心 SDK v1.0.0 不提供采样器配置项。

### 实例标识

三个 Provider 共用同一个 Resource。`service.instance.id` 先从默认 Resource 取值（若存在），再从 `OTEL_RESOURCE_ATTRIBUTES` 从左到右扫描。最后一个 `service.instance.id` 条目生效；原始值做 trim，保留 `+`，并解码 `%XX`。结果为空、无法解码或超过 200 字符时回退为随机 UUID。`service.name` 始终使用配置的 `serviceName`。解析后的实例标识在启动时固定，`updateExporters` 不会改变它。

### 替换 Exporter

`sdk.updateExporters(config)` 返回 `Promise<boolean>`，接受 `SdkConfig` 或普通选项对象。未设置的选项沿用当前生效的 Exporter 配置，因此 `{ headers }` 这样的部分更新只替换 Header；传入 `SdkConfig` 时仍像 `start()` 一样与 `process.env` 合并。SDK 已关闭、正在重新配置、配置解析或 Exporter 构建失败、Provider 固定项不同，或切换前 Provider flush 失败或超时时返回 `false`。只允许修改 `endpoint`、`protocol`、`headers`、`exportTimeoutMillis` 与 TLS 凭据。Provider 固定项为 `serviceName`、`metricIntervalMillis`、`histogramAggregation`、`captureA2aPayloads`、`redactSensitiveData`、`spanBatch`、`logBatch`、`sampler`、`samplerArg`。`enabled` 既不比较也不应用。每次失败的更新输出一行 `console.warn`：`Observation exporter update failed reason=<REASON>`，reason 为 `INVALID_CONFIG`、`SDK_CLOSED`、`UPDATE_IN_PROGRESS`、`PROVIDER_SETTINGS_CHANGED`（后接 `changed=<settings>`）、`EXPORTER_INIT_FAILED`、`FLUSH_FAILED`、`EXPORTER_SHUTDOWN_FAILED` 或 `INTERNAL_ERROR`；配置错误会附带脱敏后的 `error="<message>"`，不包含 Endpoint、Header 值或文件路径。


方法先构建替换 Exporter、刷新当前 Provider，再一次性替换三个 Exporter。切换前 flush 使用替换配置的 `exportTimeoutMillis`；为 `0` 时使用 30000 毫秒。若 flush 失败或超时，或刷新期间 SDK 关闭，新 Exporter 会被关闭，更新失败且不会安装。安装完成后，旧 Exporter 关闭失败会让更新返回 `false`，但不会回滚替换；`diagnosticSummary()` 反映当前生效配置。已退役 Exporter 会等待在途导出完成后再关闭。

## Observability

`observe.isEnabled()` 返回当前记录开关。

`observe.getTracerProvider()`、`observe.getMeterProvider()`、`observe.getLoggerProvider()` 返回所属 SDK 的 Provider，与 `sdk` getter 返回相同实例；对于不是由 SDK 创建的独立 `Observability` 门面，它们返回 `undefined`。

### trace

`observe.trace(name, kind, attributes?, parent?)` 启动配置的 Span 并返回 `ObservationSpan`。由 SDK 创建的门面使用 SDK 自有的 Tracer（Scope `a2at.observability`）。无效或不支持的 Span 返回无效 no-op 句柄并输出不含值的告警。`kind` 为 `SignalKind`（`INTERNAL`、`CLIENT`、`SERVER`、`PRODUCER`、`CONSUMER`）或对应的 OpenTelemetry `SpanKind` 数值。

- A2A Trace 名称使用 JSON-RPC 方法名。`GetExtendedAgentCard` 与 `SendPushNotification` 仅支持 CLIENT；其他列表操作接受 CLIENT 或 SERVER。
- `SendMessage` 与 `SendStreamingMessage` 会把所选扩展属性合并进 A2A Span 属性集。`SendStreamingMessage-event`、`SendStreamingMessage-end` 与 `SendPushNotification` 只接受所选扩展的 `extension.name`。`SubscribeToTask`、`SubscribeToTask-event`、`SubscribeToTask-end` 及其他 A2A 名称拒绝扩展。
- `SendStreamingMessage-event` 与 `SubscribeToTask-event` 使用 `stream_event_attributes` 属性集（含 `streaming-event`、任务状态与 Artifact 字段）。其他 A2A Span 使用 `span_attributes`，上述受限扩展情况除外。
- `SendStreamingMessage-event`、`SendStreamingMessage-end`、`SubscribeToTask-event`、`SubscribeToTask-end` 都是普通 Span：以显式 `parent` 或当前 active context 作为 parent，没有有效上下文时自然成为根 Span，不会强制 root，也不会添加 Span Link。
- Workflow、Step、Substep Span 要求 `INTERNAL` 类型。命名 Trace 为 `workflow`、`step.<name>`、`substep.<name>`。

属性在启动 Span 前原子校验。`gen_ai.system` 仅在 Metric 上有效，且只接受小写 `a2a`。

### metric

`observe.metric(metricId, value, attributes?, spanOrOptions?)` 记录配置的 Counter 或 Histogram 样本。`metricId` 可为 YAML Metric 键（如 `task.duration`）、完整 A2A-T 名称（`gen_ai.agent.a2at.task.duration`）或完整 A2A 协议 Metric 名称。A2A 协议指标（`gen_ai.client.operation.duration`、`gen_ai.agent.a2a.streaming.duration`）禁止使用 `gen_ai.agent.a2at.` 前缀。

数值必须有限且非负。整数指标要求 JavaScript 安全整数。A2A 指标要求 `operation.name` 并始终写入 `gen_ai.system=a2a`。非 A2A 指标的必填维度必须存在且为非空白字符串。第四个参数可为 `ObservationSpan`（PR4 形式）或 `{ span?, context? }`；两者同时传入时以 `span` 为准。上下文会传给 Metrics API 供 exemplar 采样，但当前 OpenTelemetry JS Metrics SDK 并不导出 exemplars。

### log

`observe.log(name, severity, body, attributes?, { span?, context? }?)` 发送结构化 Log，其 `eventName` 为日志名称。`severity` 可选 `LogSeverity.TRACE`、`DEBUG`、`INFO`、`WARN`、`ERROR` 或 `FATAL`（大小写不敏感）。`span` 与 `context` 最多传入一个。`message` 日志必须携带 `extension.name` 以选择扩展日志属性集；命名日志为 `agent.lcm`、`step`、`substep`、`workflow`。消息正文按载荷清理（上限 16384；关闭载荷捕获时为字面量 `[REDACTED]`）。其他结构化日志正文使用 2048 字符清理上限。

### logRecord

`observe.logRecord(severity, body, attributes?, { eventName?, timestamp?, exception?, context? }?)` 发送不使用预定义信号 Schema 的通用 OpenTelemetry Log。`timestamp` 为 JavaScript `Date`，`exception` 为 `Error`。属性支持字符串、布尔值、安全整数、有限数值和字符串数组；空/空白键、null/undefined 值、非有限数、非安全整数与不支持的类型会拒绝整条记录。开启脱敏时，匹配 Java `SENSITIVE_KEY` 模式的键会整值替换为 `[REDACTED]`。

异常只贡献 `exception.type` 与清理后的 `exception.message`，从不导出堆栈。`exception.type` 取错误的构造函数名（回退到 `name` 或 `Error`）；有消息时 `exception.message` 为 `Type: message`，否则为类型名。非空白的 `eventName` 会被清理并写入记录。正文使用 2048 字符清理上限。

### enrichA2ASpan 与 borrowA2ASpan

`observe.enrichA2ASpan(span, name, attributes): boolean` 按与 `trace` 相同的 Span/扩展规则，把配置的 A2A/A2A-T 属性写入已有 recording Span。它不创建也不结束 Span，不强制必填字段；SDK 被禁用、Span 非 recording、名称不是 A2A 名称或属性被拒绝时返回 `false`。关闭载荷捕获时会移除 A2A request/response 属性。

`observe.borrowA2ASpan(span, name, attributes): ObservationSpan | undefined` 为已有 recording A2A Span 返回句柄。句柄有效，其 `context` 包含被借用 Span，且不是所有者：`close()`/`end()` 永远不会结束底层 Span。Span 生命周期由所有者控制；所有者结束后写入的属性无法导出。SDK 被禁用、Span 非 recording、名称不是 A2A 名称或扩展被拒绝时返回 `undefined`。

## ObservationSpan

`ObservationSpan` 提供 `context`、`valid`、`spanContextInfo`、`attributes(attributes)`、`ok()`、`error(error?)`、`makeCurrent(callback)`、`close()` 和 `end()`。

- `context` 是包含该 Span 的已存上下文；no-op 句柄动态跟随 active context。
- `attributes()` 原子校验并写入属性；无效输入输出固定 reason 告警，不抛异常。
- `error()` 只标记失败；`error(error)` 额外添加名为 `exception` 的事件，仅含 `exception.type` 与清理后的 `exception.message`，不调用 `recordException`，不含堆栈。传入非 `Error` 值（包括 `null`）会抛出 `TypeError`。
- `makeCurrent(callback)` 在 Span 为 active 的上下文中执行同步或异步回调。
- `close()`/`end()` 对自有 Span 只结束一次；借用句柄不会结束底层 Span。

## Trace 上下文传播

`TraceContextPropagation` 提供 W3C Trace Context 工具：

- `inject(carrier, setter?)` 注入 active context；`inject(context, carrier, setter?)` 注入已捕获上下文。两者都返回 carrier。
- `extract(carrier, getter?)` 从 `ROOT_CONTEXT` 提取；没有有效 Header 时返回 `ROOT_CONTEXT`。
- `extractToCurrent(carrier, getter?)` 从当前 active context 提取并 attach，返回 `{ dispose() }`。
- `runWithExtracted(carrier, callback, getter?)` 在从 root 提取的上下文中执行同步或异步回调。
- `capture()` 返回 active `Context`。
- `wrap(context, task)` 返回一个在指定上下文中执行 `task`、结束后恢复原上下文的函数。
- `wrapConsumer(context, callback)` 返回接收一个参数的回调；回调在指定上下文中执行，结束后恢复原上下文，回调抛错时也会恢复。
- `wrapBiConsumer(context, callback)` 返回接收两个参数的回调，具有相同的上下文恢复行为。
- `wrapExecutor(executor)` 返回一个执行器；其每次 `execute(task)` 调用都会在提交时捕获当前 active context，对应 Java `TraceContextPropagation.wrap(Executor)`。任务在该捕获上下文中执行，随后恢复工作线程上下文。

`wrap`、`wrapConsumer` 与 `wrapBiConsumer` 分别对应 Java `wrap(Context, Runnable/Callable)`、`wrapConsumer(Context, Consumer)` 与 `wrapBiConsumer(Context, BiConsumer)`。`wrapExecutor` 是 Java `wrap(Executor)` 的 TypeScript 等价形式；与回调包装器不同，它在每次 `execute()` 调用时捕获上下文，而不是在创建包装器时只捕获一次。

<pre><code>const captured = TraceContextPropagation.capture();
const one = TraceContextPropagation.wrapConsumer(captured, (value: string) =&gt; {
  // 在捕获的上下文中执行。
  return value.length;
});
const two = TraceContextPropagation.wrapBiConsumer(captured, (value: string, error?: Error) =&gt; {
  // 在捕获的上下文中执行。
});
const executor = TraceContextPropagation.wrapExecutor({
  execute: (task) =&gt; setImmediate(task),
});
executor.execute(() =&gt; {
  // 本次 execute() 调用时的 active context 在任务内生效。
});</code></pre>

`TaskTraceContext` 只为持久化任务保存 `traceparent` 与 `tracestate`：

- `TaskTraceContext.capture(context = context.active())` 返回 `TaskTraceContext`；上下文没有有效 Span 时返回 `undefined`。
- `TaskTraceContext.fromHeaders(headers)` 校验存储的 Header，忽略其他字段；没有有效 Span 上下文时返回 `undefined`。
- `taskTraceContext.headers` 是仅包含 W3C Trace Header 的冻结 map。
- `taskTraceContext.restore()` 从 `ROOT_CONTEXT` 提取远端上下文，独立于当前工作线程上下文。

<a id="log-bridge"></a>
## 日志桥接

`OpenanLogBridge` 与工厂 `createLogBridge(observe, options)` 提供框架无关、零新增依赖的应用日志适配器，行为对齐 Java `OpenanObservabilityLog4j2Appender`：

- `new OpenanLogBridge(observe, { eventName, general?, marker? })` 会校验 `observe`（必须提供 `isEnabled`、`log` 与 `logRecord`），要求 `eventName` 为非空白字符串，并接受可选的非空白 `marker`。`general: false`（默认）时记录经 `observe.log(eventName, severity, body, attributes, { context })` 按配置的结构化信号规则发送；`general: true` 时经 `observe.logRecord(severity, body, attributes, { eventName, timestamp?, exception?, context })` 发送。
- `emit(record)` 接收 `{ severity, body, attributes?, timestamp?, exception?, context?, marker? }`。配置了 `marker` 且 `record.marker` 不相等，或 `observe.isEnabled()` 为 `false` 时，不调用 SDK 并返回 `false`；否则调用 SDK 后返回 `true`。桥接参数格式错误（缺少 severity/body、body 非字符串、attributes 非对象、`Date`/`Error`/context 非法等）抛出 `TypeError`；属性被 SDK 拒绝时保持不抛异常，并输出既有的 `Observation log rejected ...` / `Observation general_log rejected ...` 警告。
- 便捷方法 `trace`、`debug`、`info`、`warn`、`error` 与 `fatal` 接收 `(body, attributes?, options?)`，默认附带配置的 `marker`，`options.marker` 可覆盖；`options` 还支持 `timestamp`、`exception` 与 `context`。严重级别字符串会去除首尾空白并转大写：`FATAL`、`ERROR`、`WARN`、`INFO`、`DEBUG` 映射到对应的 `LogSeverity`，其余值（包括 `TRACE`）均映射为 `LogSeverity.TRACE`。
- `attributes` 会被浅拷贝，`traceId` 与 `spanId` 始终被删除。若二者都是合法的小写 W3C hex（32 位与 16 位），桥接会构造 remote sampled `SpanContext`（`trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true })`）。结构化模式用该远程上下文替代当前上下文；通用模式在 `record.context` 或 active context 中存在有效 Span 时使用当前上下文，否则使用远程上下文。
- 结构化模式从不转发 `timestamp` 与 `exception`；通用模式会转发两者。SDK 关闭后 `isEnabled()` 仍为 `true`（与直接调用门面一致），因此 `emit` 返回 `true`，记录由 SDK 静默丢弃。

完整可运行的示例见 [examples/log_bridge.ts](../../examples/log_bridge.ts)。

## A2AStreamCancellation

`A2AStreamCancellation` 是 `SpanProcessor`，由 `ObservabilitySdk` 自动注册。`A2AStreamCancellation.makeCurrent(extension?)` 返回可释放作用域（`{ dispose() }`），标记同步流取消。作用域内启动的 `SERVER` 类型 `SendStreamingMessage-end` Span 会写入 `gen_ai.agent.a2a.operation.name=SendStreamingMessage` 与 `a2a.stream.cancelled=true`；若 `extension` 是已知扩展名，还会以小写写入 `gen_ai.agent.a2at.extension.name`。该处理器也可手动安装到 `TracerProvider`。

<a id="a2a-adapter"></a>
## A2A 适配包

仓库内可选包 `openan-observability-sdk-a2a`（`a2a/` 目录）通过实现官方 A2A JavaScript SDK 的 `A2APlugin` 钩子进行观测。它不属于核心包，尚未单独发布到 npm，也不会改变核心 `openan-observability-sdk` 的依赖面。它需要包含 `@a2a-js/sdk/plugins` 入口的 `@a2a-js/sdk` 构建：已发布的 1.3.0 尚无 `A2APlugin`，请使用官方后续发布版本，或用 `a2a/scripts/prepare-a2a-sdk.mjs` 在本地准备固定的官方提交。将插件注册到官方 `Client`/`ClientFactory` 配置与 `DefaultRequestHandler` 的 options；`createA2APlugin(observe, options)` 支持可选的 `attributeProvider` 与 `responseObserver` 回调。

依赖现状、构建与测试命令、客户端与服务端注册、记录的 Span 与 Metric、W3C 传播、属性映射与限制见 [A2A 集成指南](A2A集成指南.md)。

## SignalNames

`SignalNames` 是冻结命名空间对象，含 `Trace`、`Metric`、`Log`、`Attribute` 冻结分组。常量与 Java `SignalNames` 一致：19 个 Trace 常量（16 个 A2A 名称加 `step.`、`substep.`、`workflow`）、17 个 Metric、5 个 Log、65 个 Attribute。

## 校验、载荷与诊断

结构化信号拒绝不会向调用方抛异常。`console.warn` 输出固定格式的消息：`trace`、`metric`、`log`、`general_log` 使用 `Observation <signal> rejected reason=<REASON> name="<signal name>" attribute="<attribute>"`；`ObservationSpan.attributes` 使用 `Observation span attributes rejected reason=<REASON> attribute="<attribute>"`；enrich/borrow 使用 `Observation A2A span attributes rejected ...` 或 `Observation A2A span handle rejected ...`。`name` 与 `attribute` 标识被拒绝的信号或属性，未知时省略；标识符最多 128 个字符，永不包含属性值、载荷或 Header 值。reason 为 `UNKNOWN_SIGNAL`、`INVALID_KIND`、`INVALID_ATTRIBUTE`、`INVALID_TYPE`、`INVALID_VALUE`、`MISSING_REQUIRED_ATTRIBUTE`、`INVALID_EXTENSION`、`INVALID_ARGUMENT` 或 `INTERNAL_ERROR` 之一。

`redactSensitiveData` 默认关闭。清理始终把普通字符串截断到 2048 字符、把 A2A 载荷/消息正文截断到 16384 字符。开启脱敏时，载荷中的带引号凭据值会被屏蔽并保留引号；URL 用户信息、查询参数与 fragment 会被移除。`captureA2aPayloads=false` 时，在完整校验后移除 `gen_ai.agent.a2a.request` 与 `gen_ai.agent.a2a.response`，并把 `message` 日志正文替换为 `[REDACTED]`。

<a id="java-to-typescript-api-mapping"></a>
## Java 到 TypeScript 的 API 映射

下表对照常见 Java SDK 用法与 TypeScript 写法。它是使用指南，不表示每个 Java 类型或方法都有完全相同的一一对应实现。

| Java API | TypeScript API | 说明 |
|---|---|---|
| `SdkConfig.builder().serviceName(...).endpoint(...).protocol(...).build()` | `new SdkConfig({ serviceName, endpoint, protocol })`，或把普通 `SdkConfigOptions` 对象传给 `ObservabilitySdk.start(...)` | TypeScript 使用配置对象而非 Builder。`SdkConfig` 可选；`start(options)` 会解析它。 |
| `BatchConfig.builder().maxQueueSize(...).maxExportBatchSize(...).scheduleDelay(Duration...).exportTimeout(Duration...).build()` | `spanBatch: { maxQueueSize, maxExportBatchSize, scheduleDelayMillis, exportTimeoutMillis }`，`logBatch` 字段相同 | Java 使用 `Duration`；TypeScript 使用毫秒数。 |
| `SdkConfig.Builder.metricInterval(Duration)` / `exportTimeout(Duration)` | `metricIntervalMillis` / `exportTimeoutMillis` | TypeScript 使用毫秒数；`exportTimeoutMillis` 为 `0` 表示不设置 Exporter 截止时间。 |
| `SdkConfig.Builder.header/headers` | `headers: { [name]: value }` | 两个 SDK 中显式 Header 都会替换环境变量 Header 集合；TypeScript 值保持原样。 |
| `ObservabilitySdk.observe()` → `Observability` | `sdk.observe()` → `Observability` | 角色相同：结构化 `trace`/`metric`/`log`/`logRecord`、低层 A2A 辅助方法与 `isEnabled()`。 |
| `Observability.openTelemetry()` 返回 `OpenTelemetry` | `sdk.getTracerProvider()`、`sdk.getMeterProvider()`、`sdk.getLoggerProvider()`（`observe` 上也有） | 没有单一的 `OpenTelemetry` 包装对象；按需获取对应信号的 Provider。`observe` getter 返回与 `sdk` getter 相同的实例；独立门面返回 `undefined`。 |
| `ObservationSpan.makeCurrent()` 返回 `Scope`（try-with-resources） | `await span.makeCurrent(async () => { ... })` | TypeScript 在 Span 上下文中运行回调，并在返回或抛错后恢复原上下文；该调用不返回 `Scope` 对象。 |
| `TraceContextPropagation.extractToCurrent(...)` 返回 `Scope` | `const scope = TraceContextPropagation.extractToCurrent(...); scope.dispose()` | 该 TypeScript 辅助方法返回可释放的 `{ dispose() }`；异步回调优先使用 `runWithExtracted`。 |
| `A2AStreamCancellation.makeCurrent()` 返回 `Scope` | `const scope = A2AStreamCancellation.makeCurrent(...); scope.dispose()` | 返回可释放的 `{ dispose() }`。 |
| `TraceContextPropagation.wrap(Context, Runnable/Callable)` | `TraceContextPropagation.wrap(context, task)` | 任务可为同步或异步；返回的函数在结束后恢复原上下文。 |
| `TraceContextPropagation.wrapConsumer(Context, Consumer)` / `wrapBiConsumer(Context, BiConsumer)` | `wrapConsumer(context, callback)` / `wrapBiConsumer(context, callback)` | 一参数与两参数回调；返回或抛错后恢复原上下文。 |
| `TraceContextPropagation.wrap(Executor)` | `wrapExecutor({ execute(task) { ... } })` | 每次 `execute(task)` 在提交时捕获 active context，而不是在创建包装器时捕获。 |
| `sdk.flush(long timeout, TimeUnit unit)` | `await sdk.flush(timeoutMillis?)` | 返回 `Promise<boolean>`，默认超时 30000 毫秒。`true` 表示 flush 完成且未检测到 Exporter 失败，不代表后端已持久化。 |
| `CompletableResultCode updateExporters(SdkConfig)` | `await sdk.updateExporters(config)` → `Promise<boolean>` | Java 返回 `CompletableResultCode`；TypeScript 返回解析为 `boolean` 的 Promise。`false` 表示失败；若旧 Exporter 关闭失败，替换可能已经生效，应检查 `diagnosticSummary()`。 |
| `sdk.close()`（try-with-resources） | `await sdk.close()`（例如放在 `finally` 中） | TypeScript 没有 `AutoCloseable`；`close()` 幂等并返回 Promise。 |
| `ObservationSpan.close()` / try-with-resources | `span.end()` 或 `span.close()`（例如放在 `finally` 中） | TypeScript 不会自动结束 Span；自有 Span 必须显式结束。借用句柄永远不会结束底层 Span。 |
| `span.error(Throwable)` / `logRecord(..., Throwable, ...)` 中的 `Throwable` | `span.error(error)` / `logRecord(..., { exception: error })` 中的 `Error` | `ObservationSpan.error` 传入非 `Error` 值会抛出 `TypeError`；通用日志异常会序列化为 `exception.type` 与清理后的 `exception.message`，不包含堆栈。 |
| `logRecord` 时间戳的 `java.time.Instant` | 时间戳的 JavaScript `Date` | `logRecord` 接受 `Date`；结构化 `log` 使用记录创建时间。 |
| `Map<String, ?>` 属性与 `Context` | `Record<string, unknown>` 属性与 OpenTelemetry JS `Context` | 属性键可使用 YAML 短名或声明的 OTel 全名；同一属性不要同时传入两种别名。 |
| `OpenanObservabilityLog4j2Appender`（`create` / `createGeneral`、marker、MDC） | `new OpenanLogBridge(observe, { eventName, general, marker })` / `createLogBridge(...)` | `emit(record)` 替代 Log4j2 事件；`attributes` 替代 MDC，`traceId`/`spanId` 会被移除，合法的远程 ID 对会作为日志上下文附加。便捷方法 `trace` 至 `fatal` 默认附带配置的 marker。 |
| 诊断摘要中的 Java `Duration` | Java `Duration.toString()` 风格的 `PT...` 字符串 | `diagnosticSummary()` 的 `metricInterval` 与 `exportTimeout` 为 `PT1M`、`PT1H`、`PT10S` 等字符串；配置 API 本身仍使用毫秒。 |

<a id="known-limitations"></a>
## 已知限制

- 当前 OpenTelemetry JS Metrics SDK 接受 Metric 记录时的上下文，但不导出 exemplars；Java SDK 可导出。
- Java 的 `observability-sdk-log4j2` Appender 与 Java 专用的 `observability-sdk-a2a-java` 适配模块不属于核心；外部实现可使用低层 A2A API 与 Provider getter，或使用面向官方 JavaScript SDK 钩子的可选 [A2A 适配包](#a2a-adapter)。Log4j2 Appender 不随包提供；[`OpenanLogBridge`](#log-bridge) 为任意日志框架提供等价的 marker、属性、严重级别与远程上下文行为。
- SDK 不会替换应用的全局 Tracer、Meter、Logger Provider；只有尚未注册 Context Manager 时才安装 OpenTelemetry 异步上下文管理器。
- 批处理器与周期 Metric Reader 的超大定时值会被限制到 Node.js 定时器范围内。
- TypeScript 使用 Promise 与回调，而不是 Java 的 `CompletableResultCode`、`Scope` 与 `AutoCloseable`；见上表。
