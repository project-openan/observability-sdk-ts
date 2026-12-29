# SDK 输入到 OpenTelemetry 的映射

[English](../en/otel-mapping.md) · [信号目录](信号目录.md) · [API 参考](API参考.md) · [配置指南](配置指南.md)

SDK 先按随包 YAML 校验结构化输入，再创建 OpenTelemetry Span、Metric 与 LogRecord。名称、白名单、类型与单位以 YAML 为准；见 [信号目录](信号目录.md)。本页说明导出形态、Resource、Instrumentation Scope 与已知平台限制。

## Span

| SDK 输入 | OpenTelemetry 输出 | 说明 |
|---|---|---|
| `observe.trace("SendMessage", "CLIENT", attrs)` | 名为 `SendMessage`、Kind 为 `CLIENT` 的 Span | Span 名称原样导出。`SendMessage` 与 `SendStreamingMessage` 会合并所选扩展的 Span 属性。`GetExtendedAgentCard` 与 `SendPushNotification` 仅支持 `CLIENT`；其他 A2A 名称接受 `CLIENT` 或 `SERVER`。 |
| `observe.trace("workflow", "INTERNAL", attrs)` | 名为 `workflow`、Kind 为 `INTERNAL` 的 Span | `step.<name>` 与 `substep.<name>` 同样要求 `INTERNAL`。 |
| `observe.trace("SendStreamingMessage-event", "SERVER", attrs)` | 同名、Kind 为 `SERVER` 的 Span | 事件/结束 Span 是普通 Span：使用显式 parent 或 active context，没有有效上下文时自然成为根 Span；不会强制 root，也不会添加 Span Link。 |
| `extension.name=task-t` | `gen_ai.agent.a2at.extension.name=task-t` | 属性短名通过 YAML 映射到声明的 OpenTelemetry 名称。也接受全名；同一属性不要同时传入两种别名。 |
| `task.type=diagnosis` | `gen_ai.agent.a2at.task.type=diagnosis` | Task-T 要求非空 `task.type`。 |
| `operation.name=SendMessage` | `gen_ai.agent.a2a.operation.name=SendMessage` | A2A 协议属性。 |
| `task_id=task-001` | `gen_ai.agent.a2a.task_id=task-001` | A2A 协议属性。 |
| `workflow.id=wf-001` | `gen_ai.agent.a2at.workflow.id=wf-001` | Workflow 属性。 |
| `gen_ai.agent.name=collector-agent` | `gen_ai.agent.name=collector-agent` | OTel GenAI 标准属性。 |
| `gen_ai.system` | 仅可用于 Metric，且只接受 `a2a` | SDK 为 A2A 协议指标自动写入 `gen_ai.system=a2a`；Span 与 Log 不接受该属性。 |
| `span.ok()` | Span 状态 `OK` | 只调用 `end()`/`close()` 不会设置状态。 |
| `span.error()` / `span.error(err)` | Span 状态 `ERROR`；可选名为 `exception` 的事件 | `error(Error)` 只添加 `exception.type` 与清理后的 `exception.message`；不调用 `recordException`，也从不导出堆栈。 |

SDK 不会替换应用的 TracerProvider，也不会自动埋点 A2A 传输。请通过 `observe.trace` 创建 Span，或配合外部实现使用低层辅助能力（`enrichA2ASpan`、`borrowA2ASpan`、`A2AStreamCancellation`）。`kind` 接受 `SignalKind` 值或对应的 OpenTelemetry `SpanKind` 数值。

## Trace 采样

SDK 将配置的采样器传给 OpenTelemetry JS `TracerProvider`。`always_on` 与 `always_off` 使用 `AlwaysOnSampler` 和 `AlwaysOffSampler`；`traceidratio` 使用 `TraceIdRatioBasedSampler(ratio)`；每个 `parentbased_*` 名称把对应的根采样器包装为 `ParentBasedSampler`。默认的 `parentbased_always_on` 会从有效的父 Span 上下文继承采样标志，并采样根 Span。采样发生在 Span 创建与处理之前，因此被丢弃的 Span 不会到达 SpanProcessor 或 Exporter；Metric 与 Log 不受该设置影响。优先级、校验与诊断信息见 [配置指南](配置指南.md#trace-采样)。

## Metric

`observe.metric(metricId, value, attributes?, spanOrOptions?)` 记录配置的 Counter 或 Histogram 样本。Metric 类型与单位来自 YAML：

- 时长直方图单位为 `s`，值使用**秒**。例如 `observe.metric("task.duration", 42, { "task.type": "diagnosis" }, span)` 在 `gen_ai.agent.a2at.task.duration` 直方图上记录样本 `42`。
- `observe.metric("task.count", 1, { "task.type": "diagnosis" }, span)` 向 Counter `gen_ai.agent.a2at.task.count` 加 `1`（无单位）。
- `observe.metric("negotiation.rounds", 3, ...)` 在单位为 `{round}` 的 Histogram `gen_ai.agent.a2at.negotiation.rounds` 上记录整数样本。
- Token Counter `gen_ai.client.inference.usage.input_tokens` 与 `gen_ai.client.inference.usage.output_tokens` 是单位为 `{token}` 的整数 Counter。
- A2A 协议指标 `gen_ai.client.operation.duration` 与 `gen_ai.agent.a2a.streaming.duration` 是以秒为单位的 Histogram；要求 `operation.name`，并自动写入 `gen_ai.system=a2a`。

所有七个时长 Metric 都使用秒；完整 Metric 表见 [信号目录](信号目录.md#metrics)。整数 Metric 要求 JavaScript 安全整数，`observe.metric` 会拒绝负数、非有限值或非数值。第四个参数可为 `ObservationSpan` 或 `{ span?, context? }`；两者同时传入时以 `span` 为准。Span 或 Context 会传给 OpenTelemetry JS Metrics API 用于关联，但**当前 OpenTelemetry JS Metrics SDK 并不导出 exemplars**（见下文）。导出的 Metric 点是聚合快照；不要盲目累加累计导出批次。

## Log

| SDK 输入 | OpenTelemetry 输出 | 说明 |
|---|---|---|
| `observe.log("message", LogSeverity.INFO, body, attrs, { span })` | EventName 为 `message` 的 LogRecord | `eventName` 为结构化日志名称。`message` 要求 `extension.name`，并使用所选扩展的日志白名单。Span 提供 trace/span ID；未提供 `span` 或 `context` 时使用 active context。 |
| `observe.log("workflow", ...)` / `observe.log("step", ...)` / `observe.log("agent.lcm", ...)` / `observe.log("substep", ...)` | EventName 与日志名称相同的 LogRecord | 必填与允许属性来自 YAML。`span` 与 `context` 互斥。 |
| `observe.logRecord(LogSeverity.INFO, body, attrs, options)` | 通用 LogRecord | 支持 `options.eventName`（非空白时）、`timestamp`（`Date`）、`exception`（`Error`）与 `context`。通用属性遵循通用日志值规则，不使用结构化白名单。 |

结构化日志正文清理到 2048 字符；`message` 正文按载荷清理到 16384 字符，`captureA2aPayloads` 为 false 时变为字面量 `[REDACTED]`。开启脱敏时会屏蔽凭据与 URL 细节。结构化 `log` 使用记录创建时间，不接受调用方时间戳。通用 `logRecord` 接受 `Date` 时间戳；提供 `exception` 时写入 `exception.type` 与清理后的 `exception.message`（有消息时为 `Type: message`），从不导出堆栈。

Trace/Log 关联来自 LogRecord 携带的 OpenTelemetry Context。传入 `{ span }` 或 `{ context }`，或通过 `span.makeCurrent(callback)` 与 `TraceContextPropagation` 辅助方法让 Span 上下文处于 active 状态。结构化日志不能同时传入 `span` 与 `context`。

## Resource 与实例标识

Trace、Metric、Log 三个 Provider 共用同一个 OpenTelemetry `Resource`，由默认 Resource 加上以下内容构成：

- `service.name` 设为配置的 `serviceName`（显式选项或 `OTEL_SERVICE_NAME`，默认 `unknown_service`）。`OTEL_RESOURCE_ATTRIBUTES` 无法覆盖它。
- `service.instance.id` 先从默认 Resource 的值出发（若存在），再从 `OTEL_RESOURCE_ATTRIBUTES` 从左到右扫描：最后一个匹配的 `service.instance.id` 条目生效（trim、保留 `+`、解码 `%XX`）。结果为空、无法解码或超过 200 字符时回退为随机 UUID。该值在启动时固定，`updateExporters` 不会改变它。

其他 Resource 属性来自 OpenTelemetry 默认 Resource。

## Instrumentation Scope

SDK 使用 Instrumentation Scope 名称 `a2at.observability` 创建 Tracer、Meter 与 Logger，不传 Scope 版本。因此导出的 Trace、Metric 与 Log 都带有 `instrumentationScope.name = "a2at.observability"`，与 Java 一致。通过 Provider getter 获得的第三方埋点自行选择 Scope 名称；SDK 不会改写它。`diagnosticSummary()` 中的 `sdkVersion` 是包元数据，与 Instrumentation Scope 分开。

## Exemplars 与平台限制

- 记录 Metric 时，SDK 会把 Span 或 Context 传给 OpenTelemetry JS Metrics API。当前 OpenTelemetry JS Metrics SDK 接受该 Context，但不导出 exemplars。Java 可以导出 exemplars；这是 JavaScript SDK 的平台限制，不是信号定义变更。在 TypeScript SDK 中不要承诺 Metric 到 Trace 的 exemplar 链接。
- 通过显式 span/context 关联 Log，以及通过 W3C Header 传播 Trace，独立于 exemplar 导出，按上文所述工作。
- Java 的 `observability-sdk-log4j2` Appender 不移植。可选的 `a2a/` 包提供基于官方 `@a2a-js/sdk` 插件 API 的 A2A 适配器，见 [A2A 集成指南](A2A集成指南.md)。Log4j2 Appender 由框架无关的 [`OpenanLogBridge`](API参考.md#log-bridge) 替代，把日志记录映射到 `observe.log` 或 `observe.logRecord`。核心还导出 `enrichA2ASpan`、`borrowA2ASpan`、`A2AStreamCancellation` 与 Provider getter，供外部实现使用。
- SDK 不会替换应用的全局 Tracer、Meter、Logger Provider；只有尚未注册 Context Manager 时才安装 OpenTelemetry 异步上下文管理器。

交付验证见 [运维排障](运维排障.md)，导出配置见 [配置指南](配置指南.md)。
