# OpenAN TypeScript 可观测性 SDK

[English](README.md) | 简体中文

OpenAN TypeScript 可观测性 SDK 用于记录 A2A/A2A-T、Workflow 和 Agent 的 Trace、Metric 与 Log。SDK 会校验信号名称和属性，将其映射为 OpenTelemetry 数据，并通过 OTLP 导出到 OpenTelemetry Collector。

## 文档导航

- [文档索引](doc/zh/README.md)
- [开发指南](doc/zh/开发指南.md)
- [配置指南](doc/zh/配置指南.md)
- [信号目录](doc/zh/信号目录.md)
- [API 参考](doc/zh/API参考.md)
- [OpenTelemetry 映射说明](doc/zh/OTel映射说明.md)
- [长周期任务与 Webhook](doc/zh/长周期任务与Webhook.md)
- [运维排障](doc/zh/运维排障.md)
- [A2A 集成指南](doc/zh/A2A集成指南.md)

## 对齐范围与模块边界

本包以 Java 核心 SDK v1.0.0（`observability-sdk-java/observability-sdk`，含随包发布的 `observability/zh/*.yaml` 信号定义）为行为基线：

- [src/config](src/config) 下的三个 YAML 文件与 Java v1.0.0 中文资源逐字节一致（`a2at.yaml`、`agent.yaml`、`workflow.yaml`，版本 `1.0.0`）。
- 属性校验与转换、脱敏、A2A 载荷策略、诊断 reason、Metric 维度、配置解析、实例标识、运行时生命周期、Histogram View 与 Exporter 替换均对齐 Java 核心行为。
- SDK 创建的 Trace、Metric 与 Log 使用与 Java 一致的 `a2at.observability` Instrumentation Scope 名称。
- Java 的 `observability-sdk-log4j2` Appender 与 Java 专用 A2A 适配模块（`observability-sdk-a2a-java`）**不移植**到核心。仓库内可选包 `openan-observability-sdk-a2a`（见 [A2A 集成指南](doc/zh/A2A集成指南.md)）通过官方 A2A JavaScript SDK 的 `A2APlugin` 钩子进行观测，核心不依赖 A2A。核心中面向其他外部 OpenTelemetry/A2A 实现的可移植能力通过 `enrichA2ASpan`、`borrowA2ASpan`、`A2AStreamCancellation` 与低层 Provider getter 提供。
- 行为对齐不等于源码级复刻。TypeScript 使用 Promise 生命周期、普通配置对象与基于回调的上下文作用域；当前 OpenTelemetry JS Metrics SDK 不导出 exemplars。移植 Java 代码前，请先阅读 [Java 到 TypeScript 的 API 映射](doc/zh/API参考.md) 及其中列出的已知限制。

## 信号范围

| 类别 | Traces | Metrics | Logs |
|---|---|---|---|
| A2A / A2A-T | A2A 消息、任务、流式与订阅 Span；Task-T、Negotiation-T、Notification-T、Authorization-T | A2A 操作/流式指标及七项 A2A-T 指标（task、negotiation、notification、authorization） | A2A-T 消息事件 |
| Workflow | Workflow 和 Step Span | Workflow 时长/计数与 Step 时长/计数 | Workflow 和 Step 事件 |
| Agent | Agent Substep Span | Substep 时长/计数与 Token 用量计数 | `agent.lcm` 与 Substep 事件 |

随包目录包含 65 个属性、17 个 Metric、5 个 Log 名称和 19 个 Trace 名称（16 个 A2A 协议名称加 `workflow`、`step.<name>`、`substep.<name>`）。信号定义位于 [src/config](src/config)，三份配置版本均为 `1.0.0`；覆盖范围、单位与扩展规则见 [信号目录](doc/zh/信号目录.md)。

**所有时长 Metric 的单位均为秒**（YAML `unit: s`）：`gen_ai.client.operation.duration`、`gen_ai.agent.a2a.streaming.duration`、`task.duration`、`authorization.duration`、`workflow.duration`、`step.duration` 和 `substep.duration`。例如 42 秒的任务写入 `42`，而不是 `42000`。TypeScript 配置 API 中的时长（`metricIntervalMillis`、`exportTimeoutMillis`、批处理字段）仍使用毫秒。

## 环境与安装

- Node.js 22.15 或更高版本
- OTLP Collector：gRPC 端口 4317，HTTP/protobuf 端口 4318

<pre><code>npm install openan-observability-sdk</code></pre>

该包尚未发布到 npm。发布前请先在仓库检出目录中打包，再安装生成的文件：

<pre><code>npm pack
npm install ./openan-observability-sdk-&lt;version&gt;.tgz</code></pre>

该包仅支持 ESM。导入它的项目需要在 `package.json` 中设置 `"type": "module"`（或采用其他 ESM 配置，例如 `.mts` 文件或能解析 ESM 的打包工具）；CommonJS 项目无法 `require()` 它。

## 快速开始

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
  observe.log("message", LogSeverity.INFO, "诊断完成", task, { span });
  const result = { "task.type": "diagnosis", "task.status": "completed" };
  // 时长 Metric 使用秒。
  observe.metric("task.duration", 42, result, span);
  observe.metric("task.count", 1, result, span);
  span.ok();
});
span.end();

if (!(await sdk.flush())) {
  throw new Error("OTLP flush failed or timed out");
}
await sdk.close();</code></pre>

`ObservationSpan.makeCurrent(callback)` 会在 OpenTelemetry 当前上下文中执行同步或异步任务。`ObservationSpan.error()` 仅把 Span 标记为失败；`ObservationSpan.error(error)` 会把 Span 标记为失败，并添加名为 `exception` 的事件，事件仅包含 `exception.type` 与清理后的 `exception.message`，不调用 `recordException`，也不导出堆栈。开启脱敏时消息会被脱敏。

`observe.metric` 的第四个可选参数既可以是 `ObservationSpan`，也可以是选项对象（`{ span }` 或 `{ context }`）。上下文会传给 OpenTelemetry JS Metrics API 供 exemplar 采样，但**当前 OpenTelemetry JS Metrics SDK 并不导出 exemplars**。这是 JS SDK 的限制，与 Java 行为无关。

## 流式与订阅 Span

`SendStreamingMessage-event`、`SendStreamingMessage-end`、`SubscribeToTask-event` 和 `SubscribeToTask-end` 都是普通 Span：

- 传入显式 parent（`observe.trace(name, kind, attributes, parent)`）时，它们是该 Span 的子 Span。
- 否则使用当前 active context 作为 parent。
- 没有有效上下文时自然成为根 Span。
- 不会强制使用 `ROOT_CONTEXT`，也不会添加指向调用方的 Span Link。

扩展选择严格对齐 Java `Definitions.span`：

| Span | `extension.name` | 属性 |
|---|---|---|
| `SendMessage`、`SendStreamingMessage` | 可选 | A2A Span 属性与所选扩展属性合并 |
| `SendStreamingMessage-event`、`SendStreamingMessage-end`、`SendPushNotification` | 可选 | 基础属性集仅额外允许 `extension.name`；不允许扩展的其他属性 |
| `SubscribeToTask-event`、`SubscribeToTask-end`、`SubscribeToTask` 及其他 A2A 名称 | 不支持 | 基础属性集 |

事件 Span（`SendStreamingMessage-event`、`SubscribeToTask-event`）使用 `stream_event_attributes` 属性集，其中包含 `streaming-event`、任务状态与 Artifact 字段。不带扩展的 `-end` Span 使用通用 A2A Span 属性集。`GetExtendedAgentCard` 与 `SendPushNotification` 仅支持 CLIENT；其余列表操作接受 CLIENT 或 SERVER，`-event`/`-end` 两者均接受。

## Workflow 与 Agent 信号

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

1.0.0 新增布尔自动化属性：`workflow.automated`（Workflow Trace/Log/Metric）、`workflow.step.automated`（仅 Step Trace/Log）与 `substep.automated`（仅 Substep Trace/Log）。`agent.lcm` 日志记录 Agent 生命周期事件（`gen_ai.agent.name`、`agent.role`、`agent.skills`、`agent.state`）。扩展也允许在 Trace 与 Log 上记录终态字段：`task.status`、`notification.result` 和 `authorization.result`。Authorization 指标为 `authorization.count` 与 `authorization.duration`，两者都要求 `authorization.stage`；旧的 preauthorize/execute 指标已移除。

## A2A-T 扩展

[`examples/extensions.ts`](examples/extensions.ts) 导出全部四类 A2A-T 扩展（`task-t`、`negotiation-t`、`notification-t` 和 `authorization-t`）的 Span、结构化 `message` 日志与 Metric，并提交四个故意非法的样本；这些样本只会产生诊断，不会被导出。

## 低层 A2A 集成

面向自行管理 Span 的外部 A2A 实现：

- `observe.enrichA2ASpan(span, name, attributes): boolean` 按与 Java 相同的 Span 规则校验属性并写入已有的 recording A2A Span；不创建也不结束 Span，不强制必填字段。SDK 被禁用、Span 非 recording、名称不是 A2A 名称或属性被拒绝时返回 `false`。
- `observe.borrowA2ASpan(span, name, attributes): ObservationSpan | undefined` 为已有 recording A2A Span 返回句柄。关闭句柄永远不会结束底层 Span。其 `context` 包含被借用的 Span，`attributes()` 更新使用选定的属性定义。Span 生命周期由所有者控制；所有者结束后写入的属性无法导出。
- `A2AStreamCancellation.makeCurrent(extension?)` 标记同步流取消作用域。作用域内启动的 `SERVER` 类型 `SendStreamingMessage-end` Span 会写入 `gen_ai.agent.a2a.operation.name=SendStreamingMessage`、`a2a.stream.cancelled=true`，已知扩展还会写入 `gen_ai.agent.a2at.extension.name`。`ObservabilitySdk` 会自动注册该处理器。
- `sdk.getTracerProvider()`、`sdk.getMeterProvider()`、`sdk.getLoggerProvider()` 暴露 SDK 自有的 Provider 供第三方埋点使用。`observe` 门面也提供同样的三个 getter，并返回相同的 Provider 实例；独立构造的 `new Observability(...)` 门面返回 `undefined`。SDK 创建的遥测使用 `a2at.observability` Scope；第三方埋点自行选择 Scope 名称并控制启停与生命周期。

示例见 [examples/low_level_a2a.ts](examples/low_level_a2a.ts)。

仓库内可选包 `openan-observability-sdk-a2a`（位于 `a2a/`）通过 `A2APlugin` 钩子记录官方 A2A JavaScript SDK 的调用，核心包不变。该包尚未单独发布到 npm，且需要包含 plugins 入口的 `@a2a-js/sdk` 构建；已发布的 1.3.0 不提供 `A2APlugin`。固定官方提交的本地准备、客户端与服务端注册及记录内容见 [A2A 集成指南](doc/zh/A2A集成指南.md)。

## Trace 上下文传播

`TraceContextPropagation` 提供 W3C Trace Context 工具：

- `inject(carrier, setter?)` 注入当前上下文；`inject(context, carrier, setter?)` 注入已捕获的上下文。
- `extract(carrier, getter?)` 从 `ROOT_CONTEXT` 提取，不继承无关的工作线程上下文；没有有效 Header 时返回 `ROOT_CONTEXT`。
- `extractToCurrent(carrier, getter?)` 从当前 active context 提取，并 attach 到返回作用域释放为止。
- `runWithExtracted(carrier, callback, getter?)` 在从 root 提取的上下文中执行回调。
- `capture()` 返回 active context；`wrap(context, task)` 返回一个在指定上下文中执行任务并在结束后恢复原上下文的函数。
- `wrapConsumer(context, callback)` 与 `wrapBiConsumer(context, callback)` 返回接收一个或两个参数的回调；回调在捕获的上下文中执行，结束后恢复原上下文，回调抛错时也会恢复。
- `wrapExecutor(executor)` 返回一个执行器；其每次 `execute(task)` 调用都会在提交时捕获当前 active context，对应 Java `TraceContextPropagation.wrap(Executor)`。任务在该捕获上下文中执行，随后恢复工作线程上下文。

<pre><code>const span = observe.trace("SendMessage", SignalKind.CLIENT, {
  "extension.name": "task-t",
  "task.type": "diagnosis",
});
const executor = TraceContextPropagation.wrapExecutor({
  execute: (task) =&gt; setImmediate(task),
});
await span.makeCurrent(async () =&gt; {
  executor.execute(() =&gt; {
    // execute() 捕获的 Span 上下文在此处生效。
    observe.log("message", LogSeverity.INFO, "worker ran", {
      "extension.name": "task-t",
      "task.type": "diagnosis",
    });
  });
});
span.end();</code></pre>

`TaskTraceContext` 只为持久化任务保存 `traceparent` 与 `tracestate`：

<pre><code>import { TaskTraceContext } from "openan-observability-sdk";

const saved = TaskTraceContext.capture(span.context); // 省略参数则使用 active context
if (saved) {
  // saved.headers 是仅包含 W3C Trace Header 的冻结 map
  const restored = saved.restore(); // 独立于工作线程上下文的远端上下文
  // 例如通过 context.with(restored, ...) 执行下游工作
}</code></pre>

`TaskTraceContext.fromHeaders(headers)` 会校验存储的 Header，忽略其他字段（baggage、authorization、任务数据），没有有效 Span 上下文时返回 `undefined`。

## 日志桥接

`OpenanLogBridge`（也可通过工厂 `createLogBridge(observe, options)` 创建）用于把任意日志框架接入 SDK 的日志信号，不引入新依赖。它对齐 Java Log4j2 Appender 的 marker 过滤、MDC 转 attributes、远程 Trace 回退以及结构化/通用两种模式：

- `new OpenanLogBridge(observe, { eventName, general?, marker? })`：`eventName` 为配置的日志名称（`message`、`workflow`、`step`、`substep`、`agent.lcm` 或通用模式的自定义事件名）。`general: true` 使用 `observe.logRecord`（带时间戳与异常的通用日志）；默认结构化模式使用 `observe.log`（按配置的信号规则校验，不带时间戳与异常）。设置 `marker` 后，`emit` 只转发 `record.marker` 与之相等的记录；便捷方法（`trace` 至 `fatal`）默认附带配置的 marker。
- `emit({ severity, body, attributes?, timestamp?, exception?, context?, marker? })`：记录被桥接接受（marker 匹配且 SDK 启用）时返回 `true`；被过滤或 SDK 禁用时返回 `false`。桥接参数格式错误会抛出 `TypeError`；属性被 SDK 拒绝时保持原有不抛异常的行为，并输出既有的 `Observation ... rejected` 警告。
- `trace/debug/info/warn/error/fatal(body, attributes?, { timestamp?, exception?, context?, marker? })` 是映射到 `TRACE` 至 `FATAL` 的快捷方法；其他任意严重级别字符串（大小写不敏感）映射为 `TRACE`，与 Java Appender 的回退行为一致。

属性会被浅拷贝，`traceId`/`spanId` 始终从导出的属性中移除。若二者都是合法的小写 W3C hex（32 位与 16 位），桥接会构造 remote sampled `SpanContext` 并附加到日志上下文：结构化模式下该远程上下文覆盖当前 Span；通用模式下传入 `context`（或 active context）中存在有效 Span 时优先使用当前上下文，否则才使用远程上下文，与 Java Appender 一致。通用模式把 `timestamp` 与 `exception` 传给 `logRecord`；结构化模式会忽略它们，因为 `observe.log` 不接受这两个参数。`context` 可携带显式的 OpenTelemetry 上下文，缺省时使用 active context。SDK 关闭后的行为与门面本身一致：`isEnabled()` 仍为 `true`，因此 `emit` 返回 `true`，记录由 SDK 丢弃且不抛异常。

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

完整可运行的示例见 [examples/log_bridge.ts](examples/log_bridge.ts)，覆盖结构化与通用两种模式、marker 过滤、远程 Trace 回退以及时间戳/异常转发。

框架接入示例见 [examples/pino_log_bridge.ts](examples/pino_log_bridge.ts) 与 [examples/winston_log_bridge.ts](examples/winston_log_bridge.ts)（两种日志框架都是本仓库的可选开发依赖）：前者适配 pino 的目标流，后者适配 winston Transport；两者都会把框架字段映射为日志属性，仅在通用模式下转发时间戳与异常，并使用 marker 避免未 opt-in 的记录进入 OpenAN。

## OTLP 配置

TypeScript 配置 API 中的时长单位为毫秒。显式 `SdkConfig` 选项优先于非空环境变量值，环境变量值优先于默认值；每个配置项独立解析。显式 `headers` 会整体替换环境变量 Header 集合，而不是与其合并。Trace 采样配置在输入无效时遵循 OpenTelemetry 回退语义，不抛出异常；见 [Trace 采样](#trace-采样)。

| 字段 | 环境变量 | 默认值 |
|---|---|---|
| `endpoint` | `OTEL_EXPORTER_OTLP_ENDPOINT` | gRPC：`http://localhost:4317`；HTTP/protobuf：`http://localhost:4318` |
| `protocol` | `OTEL_EXPORTER_OTLP_PROTOCOL` | `grpc`，也支持 `http/protobuf` |
| `sampler` | `OTEL_TRACES_SAMPLER` | `parentbased_always_on`；也支持 `always_on`、`always_off`、`traceidratio`、`parentbased_always_off` 与 `parentbased_traceidratio` |
| `samplerArg` | `OTEL_TRACES_SAMPLER_ARG` | 比例采样器默认 `1.0`；其他采样器忽略该值 |
| `serviceName` | `OTEL_SERVICE_NAME` | `unknown_service` |
| `metricIntervalMillis` | `OTEL_METRIC_EXPORT_INTERVAL` | `60000` |
| `exportTimeoutMillis` | `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000`；`0` 表示不设置 Exporter 截止时间 |
| `headers` | `OTEL_EXPORTER_OTLP_HEADERS` | 无请求 Header |
| `trustedCertificate` | `OTEL_EXPORTER_OTLP_CERTIFICATE` | 系统信任库；PEM Bundle 或 DER X.509 CA 文件路径；仅 HTTPS |
| `clientCertificate` + `clientPrivateKey` | — | 无；PEM 证书与私钥文件路径；必须同时配置；仅 HTTPS |
| `enabled` | — | `true` |
| `histogramAggregation` | `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION` | `explicit_bucket_histogram`；也支持 `base2_exponential_bucket_histogram` |
| `captureA2aPayloads` | — | `true` |
| `redactSensitiveData` | — | `false` |
| `spanBatch` | — | 队列 2048、批次 512、延迟 5000 毫秒、导出超时 30000 毫秒 |
| `logBatch` | — | 队列 2048、批次 512、延迟 1000 毫秒、导出超时 30000 毫秒 |

`metricIntervalMillis` 必须是正的安全整数（`>= 1`）。`exportTimeoutMillis` 必须是非负安全整数；`0` 表示不设置 Exporter 截止时间。`spanBatch` 与 `logBatch` 接受 `maxQueueSize`、`maxExportBatchSize`、`scheduleDelayMillis` 和 `exportTimeoutMillis`；队列与批次大小必须是正的安全整数，批次大小不得大于队列大小，延迟与超时必须是非负有限数值（允许 `0`）。HTTP/protobuf 请提供 Collector 基础 URL，SDK 会补上 `/v1/traces`、`/v1/metrics` 和 `/v1/logs`。双向 TLS 需要同时设置客户端证书和私钥。自定义信任证书或客户端证书要求使用 HTTPS。

环境变量中的 Header 值按 Java `URLDecoder` 语义解码：`%XX` 解码，`+` 解码为空格。直接传给 `SdkConfig.headers` 的值保持原样。Header 名称归一化为小写；归一化后重名、非法名称与控制字符会以不含值的错误信息拒绝。

`histogramAggregation`：

- `explicit_bucket_histogram`（默认）：为五个 A2A-T 时长指标（`task`、`authorization`、`workflow`、`step`、`substep`）配置固定的**秒**边界 `[0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1800, 3600]`。
- `base2_exponential_bucket_histogram`：所有 Histogram 指标使用指数直方图聚合。

该配置大小写不敏感。TypeScript 既支持显式 `histogramAggregation` 选项，也支持 `OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION` 环境变量；Java 仅通过环境变量提供。

### Trace 采样

`sampler` 与 `samplerArg` 通过 `OTEL_TRACES_SAMPLER`、`OTEL_TRACES_SAMPLER_ARG` 或显式选项配置 OpenTelemetry JS `TracerProvider` 的采样器。支持的名称包括 `always_on`、`always_off`、`traceidratio`、`parentbased_always_on`（默认）、`parentbased_always_off` 与 `parentbased_traceidratio`。名称大小写不敏感；JS SDK 不实现 `jaeger_remote` 与 `xray`。采样只影响 Trace，不影响 Metric 与 Log。

`samplerArg` 是 `[0, 1]` 内的有限比例（显式选项为数值；环境变量按十进制数值解析，支持科学计数法）。默认值为 `1.0`，且只有解析后的采样器为 `traceidratio` 或 `parentbased_traceidratio` 时才读取；其他采样器忽略该值。`0` 不采样，`1` 采样全部，中间比例按 Trace ID 决定。基于父级的采样器会从有效的父 Span 上下文继承采样标志。

无法识别的采样器名称或无效比例会输出 OpenTelemetry 诊断告警，并回退到 `parentbased_always_on` 或 `1.0`，而不是抛出异常；无效的显式值会回退到默认值，而不是环境变量值。`sampler` 与 `samplerArg` 在启动时固定，`updateExporters` 会拒绝修改它们。`diagnosticSummary()` 始终报告 `sampler` 与 `samplerSource`，对于比例采样器还报告 `samplerArg` 与 `samplerArgSource`。Java 核心 SDK v1.0.0 不提供采样器配置项。

### 实例标识

Trace、Metric、Log 三个 Provider 共用同一个 Resource。`service.instance.id` 按 Java 规则解析：

1. 若默认 Resource 已包含 `service.instance.id`，以其为起点。
2. 从左到右扫描 `OTEL_RESOURCE_ATTRIBUTES`，最后一个 `service.instance.id` 条目生效。
3. 对原始值做 trim，保留 `+`，并解码 `%XX`。
4. 结果为空、解码失败或长度超过 200 字符时回退为随机 UUID。

`service.name` 始终使用配置的 `serviceName`（显式选项或 `OTEL_SERVICE_NAME`，默认 `unknown_service`）。`OTEL_RESOURCE_ATTRIBUTES` 中的 `service.name` 不会覆盖它。

解析后的实例标识在启动时固定，`updateExporters` 不会改变它。

### 运行时与诊断

- `sdk.isEnabled()` 与 `sdk.runtimeStatus()` 只反映记录开关。`runtimeStatus()` 返回冻结的 `{ enabled, closed, reconfiguring }` 快照。`close()` 后仍可调用 `setEnabled()`，`close()` 不会强制把 `enabled` 设为 false。开关关闭时不创建新信号。
- `sdk.signalDefinitionVersions()` 返回冻结的 `{ a2at: "1.0.0", agent: "1.0.0", workflow: "1.0.0" }`。
- `sdk.diagnosticSummary()` 返回冻结的字符串 map，包含 Java `SdkConfig` 键以及 TypeScript 采样器键：`endpointOrigin`、`protocol`、`serviceName`、`metricInterval`、`exportTimeout`、`histogramAggregation`、`captureA2aPayloads`、`redactSensitiveData`、`sampler`、`endpointSource`、`protocolSource`、`serviceNameSource`、`metricIntervalSource`、`exportTimeoutSource`、`headersSource`、`histogramAggregationSource`、`samplerSource` 与 `sdkVersion`。对于比例采样器，还包含 `samplerArg` 与 `samplerArgSource`。`endpointOrigin` 保留配置的原始 authority（`scheme://authority`，保留主机大小写与显式默认端口），不是 URL 归一化后的 origin。`metricInterval` 与 `exportTimeout` 使用 Java `Duration.toString()` 风格，例如 `PT1M`、`PT1H`、`PT10S`、`PT1M30S`、`PT0S`。对于 Provider 固定项的诊断字段（`serviceName`、`metricInterval`、`histogramAggregation`、`sampler`、`samplerArg`），`updateExporters` 后报告的来源仍是启动时的来源；导出配置项的来源反映当前生效配置。`sdkVersion` 从 `package.json` 读取，不可用时为 `"unknown"`。不包含 Endpoint 路径、Header 或 TLS 材料。
- `sdk.exportFailureCounts()` 返回冻结的累计失败导出批次数 `{ trace, metric, log }`，不会因 `flush()` 或 `updateExporters()` 清零。
- `sdk.flush(timeoutMillis?)` / `sdk.forceFlush(timeoutMillis?)` 在 Provider `forceFlush` 失败或超时，或自上次 flush 以来有 Exporter 失败时返回 `false`。`sdk.close()` 幂等，会刷新并关闭 Provider、退役所有 Exporter；最后一次刷新中的导出失败以 `Observation export failed during close ...` 告警报告，其他关闭失败会使返回的 Promise reject。

`SdkConfig.diagnosticSummary(environ?)` 返回同样的字符串键配置摘要，但不含 SDK 版本与 Provider 固定来源覆盖。时长值使用 Java `Duration.toString()` 风格：`60000` 毫秒为 `PT1M`，`3600000` 毫秒为 `PT1H`，`10000` 毫秒为 `PT10S`，`90000` 毫秒为 `PT1M30S`，`0` 毫秒为 `PT0S`。

### 替换 Exporter

`sdk.updateExporters(config)` 会先构建替换 Exporter、刷新当前 Provider，再替换既有 Trace、Metric、Log 管线使用的 Exporter。未设置的选项沿用当前生效的 Exporter 配置，`{ headers }` 这样的部分更新只替换 Header。SDK 已关闭、正在重新配置、配置无法解析、Exporter 构建失败、Provider 固定项不同、切换前 Provider flush 失败或超时，或该 flush 期间 SDK 被关闭时，返回 `false`；每次失败的更新还会输出一行 `Observation exporter update failed reason=<REASON>` 告警，说明原因且不回显敏感信息。只允许修改 `endpoint`、`protocol`、`headers`、`exportTimeoutMillis` 与 TLS 凭据。Provider 固定项包括 `serviceName`、`metricIntervalMillis`、`histogramAggregation`、`captureA2aPayloads`、`redactSensitiveData`、`spanBatch`、`logBatch`、`sampler` 与 `samplerArg`。`enabled` 既不比较也不应用。


如果在切换前 flush 期间 SDK 被关闭，新 Exporter 会被关闭，更新失败且不会安装。安装完成后，旧 Exporter 关闭失败会让更新返回 `false`，但不会回滚替换；`diagnosticSummary()` 反映当前生效的配置。已退役 Exporter 会等待在途导出完成后再关闭。

## 脱敏、载荷与校验

- `redactSensitiveData` 默认为 `false`。只有设为 `true` 时，才会对结构化属性、日志正文、通用日志属性与异常消息中的凭据模式和 URL 用户信息/查询参数脱敏。清理始终执行长度限制：普通字符串 2048 字符，A2A request/response 载荷与消息日志正文 16384 字符。载荷清理保留引号，例如 `{"token":"[REDACTED]"}`。
- `captureA2aPayloads` 默认为 `true`。设为 `false` 时，在完整校验输入后，从 Trace、Span 属性更新、enrich 与结构化 Log 中移除 `gen_ai.agent.a2a.request` 和 `gen_ai.agent.a2a.response`，`message` 日志正文变为字面量 `[REDACTED]`。其他日志、通用日志正文与异常消息不受影响。
- 通用日志（`logRecord`）支持字符串、布尔值、安全整数、有限数值和字符串数组属性。开启脱敏时，匹配 Java `SENSITIVE_KEY` 模式的键会整值替换为 `[REDACTED]`。空/空白键、null/undefined 值、非有限数、非安全整数与不支持的类型会拒绝整条记录。
- 无效结构化信号不会向调用方抛异常。诊断只包含固定 reason：`UNKNOWN_SIGNAL`、`INVALID_KIND`、`INVALID_ATTRIBUTE`、`INVALID_TYPE`、`INVALID_VALUE`、`MISSING_REQUIRED_ATTRIBUTE`、`INVALID_EXTENSION`、`INVALID_ARGUMENT` 或 `INTERNAL_ERROR`。不会输出调用方传入的属性名或值。
- `gen_ai.system` 只接受且只写入小写 `a2a`。A2A 指标要求 `operation.name`，并自动写入 `gen_ai.system=a2a`；A2A 指标名不得带 `gen_ai.agent.a2at.` 前缀。非 A2A 指标的必填维度必须存在且不能是空白字符串。整数指标要求 JavaScript 安全整数；负数、`NaN` 与无穷大均被拒绝。
- 异常日志只导出 `exception.type` 与 `exception.message`，从不导出堆栈。`logRecord` 支持 `eventName`、`timestamp`（JavaScript `Date`）、`exception` 和 `context`。

## SignalNames 与随包定义

`SignalNames` 是导出的冻结命名空间对象，包含 `Trace`、`Metric`、`Log`、`Attribute` 四组。常量与 Java `SignalNames` 完全一致：19 个 Trace 常量（含 `step.`、`substep.` 和 `workflow`）、17 个 Metric、5 个 Log、65 个 Attribute。

<pre><code>import { SignalNames } from "openan-observability-sdk";

observe.metric(SignalNames.Metric.TASK_DURATION, 42, { "task.type": "diagnosis" });
observe.log(SignalNames.Log.AGENT_LCM, "INFO", "agent online", {
  "gen_ai.agent.name": "diagnosis-agent",
  "agent.state": "online",
});</code></pre>

YAML 目录在运行时从包的 `config` 目录加载。信号定义带版本（`1.0.0`）；维护方式与一致性测试见 [doc/zh/开发指南.md](doc/zh/开发指南.md)。

## 开发与测试

<pre><code>npm run typecheck
npm run build
npm run typecheck:examples
npm test
npm run test:identity
npm run check:docs
npm run check:signals</code></pre>

示例按包名导入，因此必须先运行 `npm run build` 生成 `dist` 声明文件，再运行 `npm run typecheck:examples`。

### 运行示例
`npm run build` 之后，可以直接用 Node 运行示例；运行前需有 Collector 监听示例使用的地址（除非示例另有说明，默认为 `http://localhost:4318`）。Node 22.6 至 23.5 需要加类型剥离参数，更高版本不需要：
<pre><code>node --experimental-strip-types examples/task_t_http.ts</code></pre>
`examples/extensions.ts` 在没有 Collector 时也会打印拒收诊断，但末尾的 `flush()` 会失败，示例以 `Flush failed or timed out` 退出。
`npm test` 会构建包并运行 `test/*.test.mjs` 中的 `node:test` 测试套件，不依赖外部 Collector；HTTP/protobuf 测试会启动本地回环 HTTP 服务。`npm run test:identity` 是独立的实例标识冒烟脚本。测试覆盖 YAML 一致性、信号校验、流式父子语义、扩展规则、载荷/脱敏行为、通用日志与异常、指标、配置/环境变量（含 PEM/DER CA 与客户端 TLS 校验）、HTTP Exporter 路径与 Header、运行时生命周期与启停开关、Exporter 替换与失败路径、实例标识、Instrumentation Scope 与 Provider getter、Java 风格诊断、传播包装器、`TaskTraceContext`、`A2AStreamCancellation`，以及 Collector 冒烟辅助函数（配置生成、参数构造、探针矩阵、NDJSON 解析与信号查找）。

真实链路集成冒烟测试是可选命令，默认 `npm test` 不依赖它们：

<pre><code>npm run test:collector   # 真实 Docker Collector：OTLP HTTP/protobuf + gRPC，覆盖明文、TLS 与 mTLS
npm run test:security    # 真实 Docker Collector：TLS/mTLS/主机名校验拒绝、认证 Header、故障恢复与 flush 超时
npm run test:integration # 依次运行以上两个脚本</code></pre>

`npm run test:collector` 需要 Docker 与已缓存的 `otel/opentelemetry-collector:0.139.0` 镜像（可用 `OPENAN_COLLECTOR_IMAGE` 覆盖），以及 OpenSSL（`PATH` 中的 `openssl`、`OPENSSL_BIN`，或 Git for Windows 自带的 `openssl.exe`）。脚本在临时目录生成一次性 CA、服务端证书与客户端证书，启动一个带六个 OTLP 接收端的 Collector，对每种模式通过公开的 `ObservabilitySdk` 导出 trace、counter 与 log，并断言 Collector `file` Exporter 写出的 JSON。`npm run test:security` 使用相同的前提与镜像：启动一个带明文、TLS、mTLS 与仅 `localhost` 证书接收端的核心 Collector，验证：Collector 尚未启动时导出快速失败、同一 Endpoint 在 Collector 就绪后恢复成功；正确的 CA、主机名与客户端证书在 HTTP/protobuf 下成功；错误的 CA、主机名不匹配、缺少客户端证书、来自另一无关 CA 的客户端证书在 HTTP/protobuf 与 gRPC 下均被拒绝，且没有任何遥测到达 Collector；客户端证书与私钥不匹配会被 SDK 拒绝；通过 `headers` 配置的 `Authorization: Bearer` 与自定义 `x-openan-api-key` 会到达 Collector 前置的本地 HTTPS 认证网关，缺失或错误的值得到 401 且不会被转发；接收端接受连接但永不响应时，短超时的 `flush()` 在有限时间内返回 `false`。Bearer 校验使用本地网关，是因为已缓存的核心 Collector 镜像不含 contrib 的 `bearertokenauth` 扩展；[examples/collector/collector-auth-tls-config.yaml](examples/collector/collector-auth-tls-config.yaml) 给出 contrib 部署形态，[examples/collector/collector-config.yaml](examples/collector/collector-config.yaml) 给出可直接用 Docker 运行的明文本地 Collector。退出时会清理容器、证书与输出（`-- --keep` 保留临时目录；`-- --strict` 让缺少前提条件直接失败而不是 `SKIP`）。两个冒烟脚本都不发布任何内容，也不修改包版本。


`npm run check:docs` 校验本地 Markdown 链接。`npm run check:signals` 将三份随包 YAML 与 Java 检出逐字节比较（默认使用同级目录 `../observability-sdk-java`，也可传入其他路径或设置 `JAVA_SDK_ROOT`）。CI 会运行这些检查，并在 Node 22 和 24 上执行类型检查、构建、核心与适配器测试；适配器消费者冒烟测试在 Node 24 上运行。

## 许可证

Apache License 2.0。详见 [LICENSE](LICENSE) 和 [NOTICE](NOTICE)。
