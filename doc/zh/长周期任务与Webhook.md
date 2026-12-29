# 长周期任务与 Webhook 的 Trace 上下文

[English](../en/durable-task-context.md) · [API 参考](API参考.md) · [运维排障](运维排障.md)

`TaskTraceContext` 只携带经过校验的 W3C `traceparent` 与 `tracestate`。宿主负责认证、按可信任务 ID 查找、访问控制、持久化、过期、并发与幂等。不要信任未认证回调提供的载体，也绝不要把某个任务的载体附加到另一个任务上。

## API

- `TaskTraceContext.capture(context = context.active())` 把传入或 active OpenTelemetry Context 注入 W3C 载体，返回 `TaskTraceContext | undefined`。没有有效 Span 上下文时返回 `undefined`；`context` 不是 OpenTelemetry `Context` 时抛出 `TypeError`。
- `TaskTraceContext.fromHeaders(input)` 只读取字符串类型的 `traceparent` 与 `tracestate` 字段，通过 W3C 提取校验它们，忽略其他所有字段（baggage、authorization、任务数据等），返回 `TaskTraceContext | undefined`。没有有效 Span 上下文时返回 `undefined`；`input` 为 `null`、`undefined`、非对象或数组时抛出 `TypeError`。
- `headers` 是冻结的 `Readonly<Record<string, string>>`，只包含校验后的 W3C Trace Header。持久化这个值，而不是 `ObservationSpan` 或整个请求。
- `restore()` 返回从 `ROOT_CONTEXT` 提取的远端 OpenTelemetry `Context`，独立于当前工作线程上下文。可通过 `context.with(restored, ...)` 使用它，或将其作为下游 Span 的父作用域。

```ts
import { TaskTraceContext } from "openan-observability-sdk";

// 表示任务的 Span 处于 current 状态时：
const saved = TaskTraceContext.capture();
// 把 saved?.headers 与已认证的任务 ID 原子地持久化。
```

## 接受任务

在表示任务的 Span 处于 current 状态时捕获，例如在 `span.makeCurrent(async () => { ... })` 内。按任务的访问控制与保留策略，只持久化 `headers` 返回的 W3C 字段。`tracestate` 是厂商数据，可能包含敏感信息，且不是认证凭据。载体不包含 baggage、业务数据或认证 Header。

任务存储由宿主负责。下面的 `saveAcceptedTask` 表示已有宿主存储，必须事务化并受访问控制；它不是 SDK API。

```ts
const saved = TaskTraceContext.capture();
await taskStore.saveAcceptedTask(taskId, saved?.headers);
```

## Webhook 或任务恢复

先认证请求并授权其任务，再按可信任务 ID 加载载体。缺失、无效或不匹配的载体不得继承其他任务的 worker 上下文。宿主必须实现认证、持久化、过期、去重与幂等。`TaskTraceContext` 只校验 Trace Header，不执行这些检查。

```ts
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { SignalKind, TaskTraceContext } from "openan-observability-sdk";

// 伪代码：taskStore 与 observe 为宿主自有对象。
const task = await taskStore.authenticateAndFind(request);
if (!task || task.isExpired()) return rejectRequest();
if (!(await taskStore.claimNotification(task.id, request.notificationId))) return alreadyProcessed();

const saved = TaskTraceContext.fromHeaders(task.traceHeaders);
const parent = saved ? saved.restore() : ROOT_CONTEXT;
await context.with(parent, async () => {
  const span = observe.trace("workflow", SignalKind.INTERNAL, workflowAttributes(task));
  await span.makeCurrent(async () => {
    try {
      await processNotification(task, request);
      span.ok();
    } catch (error) {
      span.error(error instanceof Error ? error : new Error(String(error)));
      throw error;
    } finally {
      span.end();
    }
  });
});
```

`claimNotification` 只是示例：宿主幂等必须结合业务更新、重试、锁与事务设计。SDK 不承诺 exactly-once 处理。Webhook 应使用父 Span 还是新建 Trace 并添加 Link，应基于实际因果关系与生命周期决定。本示例使用父子关系；把已结束的 Span 作为远端 parent 也必须符合应用的 Trace 约定。

## 集成前检查

- 在任务 Span 处于 current 状态时通过 `makeCurrent` 捕获；持久化 `traceparent` 与可选的 `tracestate`，而不是 `ObservationSpan` 对象。
- 加载 Header 前先认证回调并找到正确任务。没有有效载体时使用 `ROOT_CONTEXT`，避免继承其他请求的上下文。
- 进程内异步工作使用 `span.makeCurrent(callback)` 或 `TraceContextPropagation.wrap`、`wrapConsumer`、`wrapBiConsumer`、`wrapExecutor`（`wrapExecutor` 在每次 `execute()` 调用时捕获 active context）。跨进程或重启恢复需要持久化存储。
- 对比任务与回调的 Trace ID 和 parent Span ID。分别测试缺失、无效、错误任务的载体，重复回调、过期与并发投递。
- 不要把 Webhook 正文或 Header 当作身份证明。先认证并授权请求、匹配可信任务、检查过期，并幂等地认领通知，再恢复其 Trace 上下文。

## 验证边界

TypeScript 测试套件覆盖 `TaskTraceContext` 只捕获 W3C Header、校验与冻结 Header、跨线程以及真实 Node 子进程中的恢复，以及传播包装器。它使用内存 Exporter 与合成任务；子进程测试在全新的 Node 进程中恢复持久化载体，并验证子 Span 使用保存的远程父级。它不验证真实数据库、Webhook 认证、任务重放、过期或幂等。真实宿主应测试同一 Trace 中的多个任务、并发重复回调、错误身份、过期以及真实进程重启后的持久化恢复，然后在 Collector 检查父子关系。
