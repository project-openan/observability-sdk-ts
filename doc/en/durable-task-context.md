# Trace context for durable tasks and webhooks

[简体中文](../zh/长周期任务与Webhook.md) · [API reference](api-reference.md) · [Operations](operations.md)

`TaskTraceContext` carries validated W3C `traceparent` and `tracestate` only. The host owns authentication, lookup by trusted task ID, access control, persistence, expiration, concurrency, and idempotency. Do not trust a carrier supplied by an unauthenticated callback, and never attach one task's carrier to another task.

## API

- `TaskTraceContext.capture(context = context.active())` injects the supplied or active OpenTelemetry context into a W3C carrier and returns `TaskTraceContext | undefined`. It returns `undefined` when no valid span context is present and throws `TypeError` when `context` is not an OpenTelemetry `Context`.
- `TaskTraceContext.fromHeaders(input)` reads only string `traceparent` and `tracestate` fields, validates them through W3C extraction, ignores every other field (baggage, authorization, task data, and so on), and returns `TaskTraceContext | undefined`. It returns `undefined` when no valid span context exists and throws `TypeError` when `input` is `null`, `undefined`, not an object, or an array.
- `headers` is a frozen `Readonly<Record<string, string>>` containing only the validated W3C trace headers. Persist this value, not an `ObservationSpan` or the whole request.
- `restore()` returns a remote OpenTelemetry `Context` extracted from `ROOT_CONTEXT`, independent of the current worker context. Use it with `context.with(restored, ...)` or as the parent scope for downstream spans.

```ts
import { TaskTraceContext } from "openan-observability-sdk";

// While the span representing the task is current:
const saved = TaskTraceContext.capture();
// Persist saved?.headers atomically with the authenticated task ID.
```

## Accepting a task

Capture while the span representing the task is current, for example inside `span.makeCurrent(async () => { ... })`. Persist only the W3C fields returned by `headers` under the task's access controls and retention policy. `tracestate` is vendor data, can contain sensitive information, and is not an authentication credential. The carrier excludes baggage, business data, and authentication headers.

The host owns task storage. `saveAcceptedTask` below denotes an existing host store and must be transactional and access-controlled; it is not an SDK API.

```ts
const saved = TaskTraceContext.capture();
await taskStore.saveAcceptedTask(taskId, saved?.headers);
```

## Webhook or task recovery

Authenticate the request and authorize its task first; then load the carrier for that trusted task ID. A missing, invalid, or mismatched carrier must not inherit another task's worker context. The host must implement authentication, persistence, expiration, deduplication, and idempotency. `TaskTraceContext` validates trace headers only; it does not perform these checks.

```ts
import { context, ROOT_CONTEXT } from "@opentelemetry/api";
import { SignalKind, TaskTraceContext } from "openan-observability-sdk";

// Pseudocode: taskStore and observe are host-owned objects.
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

`claimNotification` is illustrative: design host idempotency with business updates, retries, locking, and transactions. The SDK does not promise exactly-once processing. Decide whether a webhook should use a parent span or a new trace with a link based on actual causality and lifecycle. This example uses a parent-child relationship; using an ended span as a remote parent must also fit the application's trace conventions.

## Before integration

- Capture while the task span is current via `makeCurrent`; persist `traceparent` and optional `tracestate`, not an `ObservationSpan` object.
- Authenticate the callback and find the correct task before loading its headers. Use `ROOT_CONTEXT` when no valid carrier exists to avoid inheriting another request's context.
- For in-process asynchronous work, use `span.makeCurrent(callback)` or `TraceContextPropagation.wrap`, `wrapConsumer`, `wrapBiConsumer`, and `wrapExecutor` (`wrapExecutor` captures the active context at each `execute()` call). Durable storage is needed when recovery crosses processes or restarts.
- Compare task and callback trace IDs and parent span IDs. Separately test missing, invalid, and wrong-task carriers, duplicate callbacks, expiry, and concurrent delivery.
- Never treat a webhook body or header as proof of identity. Authenticate and authorize the request, match it to the trusted task, check expiry, and claim the notification idempotently before restoring its trace context.

## Verification boundary

The TypeScript test suite covers `TaskTraceContext` capturing only W3C headers, validation and frozen headers, restoration across threads and in a separate Node child process, and the propagation wrappers. It uses an in-memory exporter and synthetic tasks; the child-process test restores the persisted carrier in a fresh Node process and verifies that child spans use the saved remote parent. It does not validate a real database, webhook authentication, task replay, expiration, or idempotency. For a real host, test multiple tasks in one trace, concurrent duplicate callbacks, wrong identity, expiry, and persistence across a real process restart, then inspect parentage at the Collector.
