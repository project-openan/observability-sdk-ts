/*
 * Copyright (c) 2026 Huawei Technologies Co., Ltd.
 * All Rights Reserved.
 *
 * SPDX-License-Identifier: Apache-2.0
 *
 *    Licensed under the Apache License, Version 2.0 (the License); you may
 *    not use this file except in compliance with the License. You may obtain
 *    a copy of the License at
 *
 *         http://www.apache.org/licenses/LICENSE-2.0
 *
 *    Unless required by applicable law or agreed to in writing, software
 *    distributed under the License is distributed on an AS IS BASIS, WITHOUT
 *    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
 *    License for the specific language governing permissions and limitations
 *    under the License.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { Client } from "@a2a-js/sdk/client";
import {
  AgentEvent,
  DefaultRequestHandler,
  InMemoryTaskStore,
  ServerCallContext,
} from "@a2a-js/sdk/server";
import { TaskState } from "@a2a-js/sdk";
import { createA2APlugin } from "../dist/index.js";
import { A2A, A2AT, captureWarnings, createHarness, spanNamed } from "./helpers.mjs";
import { agentCard, fakeTransport, part, task } from "./fixtures.mjs";

const OPERATION = A2A + "operation.name";
const REMOTE_TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const REMOTE_SPAN_ID = "00f067aa0ba902b7";
const TRACEPARENT = `00-${REMOTE_TRACE_ID}-${REMOTE_SPAN_ID}-01`;

function serverContext(headers) {
  return headers === undefined
    ? new ServerCallContext()
    : new ServerCallContext({ state: new Map([["headers", headers]]) });
}

function status(taskId, contextId, state) {
  return { taskId, contextId, status: { state, message: undefined, timestamp: undefined }, metadata: {} };
}

class StreamingExecutor {
  constructor() {
    this.executorSpanId = undefined;
    this.taskId = undefined;
    this.contextId = undefined;
    this.execute = async (requestContext, eventBus) => {
      this.executorSpanId = trace.getSpan(context.active())?.spanContext().spanId;
      const taskId = requestContext.taskId;
      const contextId = requestContext.contextId;
      this.taskId = taskId;
      this.contextId = contextId;
      eventBus.publish(
        AgentEvent.task({
          id: taskId,
          contextId,
          status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: undefined },
          artifacts: [],
          history: [],
          metadata: {},
        }),
      );
      eventBus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_WORKING)));
      eventBus.publish(
        AgentEvent.artifactUpdate({
          taskId,
          contextId,
          artifact: {
            artifactId: "a1",
            name: "report",
            description: "",
            parts: [part("first"), part("second")],
            metadata: {},
            extensions: [],
          },
          append: true,
          lastChunk: true,
          metadata: {},
        }),
      );
      eventBus.publish(AgentEvent.statusUpdate(status(taskId, contextId, TaskState.TASK_STATE_COMPLETED)));
      eventBus.finished();
    };
    this.cancelTask = async (taskId, eventBus) => {
      eventBus.publish(AgentEvent.statusUpdate(status(taskId, "ctx", TaskState.TASK_STATE_CANCELED)));
      eventBus.finished();
    };
  }
}

function createHandlerWithPlugins(h, executor, options) {
  const store = new InMemoryTaskStore();
  const handler = new DefaultRequestHandler(
    agentCard({ capabilities: { extensions: [], streaming: true, pushNotifications: false, extendedAgentCard: true } }),
    store,
    executor,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { plugins: [createA2APlugin(h.observe, options)] },
  );
  return { handler, store };
}

function sendRequest() {
  return {
    tenant: "",
    message: {
      messageId: "m1",
      contextId: "c1",
      taskId: "",
      role: 1,
      parts: [part(), part()],
      metadata: {},
      extensions: ["https://example.test/ext/task-t"],
      referenceTaskIds: [],
    },
    configuration: undefined,
    metadata: {},
  };
}

test("server unary call extracts the W3C parent, runs the handler under SERVER, and records no metrics", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const executor = new StreamingExecutor();
  const { handler, store } = createHandlerWithPlugins(h, executor);
  const plain = serverContext();
  await store.save(task({ id: "t1" }), plain);
  let loadSpanId;
  const originalLoad = store.load.bind(store);
  store.load = async (id, ctx) => {
    loadSpanId = trace.getSpan(context.active())?.spanContext().spanId;
    return originalLoad(id, ctx);
  };
  const ctx = serverContext({
    traceparent: TRACEPARENT,
    tracestate: "vendor=value",
    authorization: "Bearer must-not-be-recorded",
  });

  const result = await handler.getTask({ id: "t1", tenant: "" }, ctx);

  assert.equal(result.id, "t1");
  assert.equal(warnings.messages.length, 0);
  const spans = h.spans();
  assert.equal(spans.length, 1);
  const [span] = spans;
  assert.equal(span.name, "GetTask");
  assert.equal(span.kind, SpanKind.SERVER);
  assert.equal(span.attributes[OPERATION], "GetTask");
  assert.equal(span.attributes[A2A + "task_id"], "t1");
  assert.equal(span.status.code, SpanStatusCode.OK);
  assert.equal(span.spanContext().traceId, REMOTE_TRACE_ID);
  assert.equal(span.parentSpanContext?.spanId, REMOTE_SPAN_ID);
  assert.equal(loadSpanId, span.spanContext().spanId);
  assert.ok(!JSON.stringify(span.attributes).includes("must-not-be-recorded"));
  assert.equal(trace.getSpan(context.active()), undefined);
  assert.equal((await h.metrics()).length, 0);
});

test("server call without trace headers is a root span and does not inherit an unrelated worker span", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const executor = new StreamingExecutor();
  const { handler, store } = createHandlerWithPlugins(h, executor);
  await store.save(task({ id: "t1" }), serverContext());
  const tracer = h.tracerProvider.getTracer("worker");
  let workerId;
  let workerStillActive = false;
  let serverSpan;

  await tracer.startActiveSpan("unrelated-worker-span", async (worker) => {
    workerId = worker.spanContext().spanId;
    await handler.getTask({ id: "t1", tenant: "" }, serverContext({ "x-other": "header" }));
    workerStillActive = trace.getSpan(context.active())?.spanContext().spanId === workerId;
    worker.end();
  });

  assert.equal(workerStillActive, true);
  assert.equal(trace.getSpan(context.active()), undefined);
  serverSpan = spanNamed(h.spans(), "GetTask")[0];
  assert.equal(serverSpan.kind, SpanKind.SERVER);
  assert.notEqual(serverSpan.spanContext().traceId, h.spans().find((s) => s.name === "unrelated-worker-span").spanContext().traceId);
  assert.equal(serverSpan.parentSpanContext?.spanId ?? "0000000000000000", "0000000000000000");
  assert.equal(serverSpan.status.code, SpanStatusCode.OK);
});

test("server SendStreamingMessage records task, status and artifact event children plus the end child", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const executor = new StreamingExecutor();
  const { handler } = createHandlerWithPlugins(h, executor);
  const ctx = serverContext({ traceparent: TRACEPARENT });

  const events = [];
  for await (const event of handler.sendMessageStream(sendRequest(), ctx)) {
    events.push(event);
  }

  assert.equal(events.length, 4);
  assert.deepEqual(warnings.messages, []);
  const spans = h.spans();
  assert.equal(spans.length, 6);
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  const eventSpans = spanNamed(spans, "SendStreamingMessage-event");
  const mainId = main.spanContext().spanId;
  assert.equal(main.kind, SpanKind.SERVER);
  assert.equal(main.parentSpanContext?.spanId, REMOTE_SPAN_ID);
  assert.equal(main.attributes[OPERATION], "SendStreamingMessage");
  assert.equal(main.attributes[A2A + "task_id"], undefined);
  assert.equal(main.attributes[A2A + "message_id"], "m1");
  assert.equal(main.attributes[A2A + "role"], "user");
  assert.equal(main.attributes[A2A + "extensions"], "https://example.test/ext/task-t");
  assert.equal(main.status.code, SpanStatusCode.OK);
  assert.equal(end.kind, SpanKind.SERVER);
  assert.equal(end.parentSpanContext?.spanId, mainId);
  assert.equal(end.attributes[OPERATION], "SendStreamingMessage");
  assert.equal(end.status.code, SpanStatusCode.OK);
  assert.equal(eventSpans.length, 4);

  assert.equal(eventSpans[0].attributes[A2A + "streaming-event"], "Task");
  assert.equal(eventSpans[0].attributes[A2A + "task.status.state"], "submitted");
  assert.equal(eventSpans[1].attributes[A2A + "streaming-event"], "TaskStatusUpdateEvent");
  assert.equal(eventSpans[1].attributes[A2A + "task.status.state"], "working");
  assert.equal(eventSpans[2].attributes[A2A + "streaming-event"], "TaskArtifactUpdateEvent");
  assert.equal(eventSpans[2].attributes[A2AT + "artifact.name"], "report");
  assert.equal(eventSpans[2].attributes[A2A + "parts.number"], 2);
  assert.equal(eventSpans[2].attributes[A2AT + "artifact.append"], true);
  assert.equal(eventSpans[2].attributes[A2AT + "artifact.last_chunk"], true);
  assert.equal(eventSpans[3].attributes[A2A + "task.status.state"], "completed");
  for (const span of eventSpans) {
    assert.equal(span.kind, SpanKind.SERVER);
    assert.equal(span.parentSpanContext?.spanId, mainId);
    assert.equal(span.attributes[OPERATION], "SendStreamingMessage");
    assert.equal(span.attributes[A2A + "task_id"], executor.taskId);
    assert.equal(span.attributes[A2A + "context_id"], executor.contextId);
    // SERVER event spans inherit recorded parent-call attributes from the
    // Java adapter's COMMON set, including values absent from the event.
    assert.equal(span.attributes[A2A + "message_id"], "m1");
    assert.equal(span.attributes[A2A + "role"], "user");
    assert.equal(span.attributes[A2A + "extensions"], "https://example.test/ext/task-t");
    assert.equal(span.status.code, SpanStatusCode.OK);
  }
  assert.equal(executor.executorSpanId, mainId);
  assert.equal(trace.getSpan(context.active()), undefined);
  assert.equal((await h.metrics()).length, 0);
});

test("server streaming error marks the main and end spans ERROR with error.type", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const executor = new StreamingExecutor();
  const { handler, store } = createHandlerWithPlugins(h, executor);
  await store.save(task({ id: "done", status: { state: TaskState.TASK_STATE_COMPLETED, message: undefined, timestamp: undefined } }), serverContext());
  const ctx = serverContext({ traceparent: TRACEPARENT });
  const stream = handler.resubscribe({ id: "done", tenant: "" }, ctx);

  await assert.rejects(stream.next(), (error) => error.constructor.name === "UnsupportedOperationError");

  const spans = h.spans();
  assert.equal(spans.length, 2);
  const [main] = spanNamed(spans, "SubscribeToTask");
  const [end] = spanNamed(spans, "SubscribeToTask-end");
  assert.equal(main.kind, SpanKind.SERVER);
  assert.equal(main.status.code, SpanStatusCode.ERROR);
  assert.equal(main.attributes[OPERATION], "SubscribeToTask");
  assert.equal(main.attributes[A2A + "task_id"], "done");
  assert.equal(main.attributes["error.type"], "UnsupportedOperationError");
  assert.equal(end.kind, SpanKind.SERVER);
  assert.equal(end.status.code, SpanStatusCode.ERROR);
  assert.equal(end.attributes[OPERATION], "SubscribeToTask");
  assert.equal(end.attributes["error.type"], "UnsupportedOperationError");
  assert.equal(end.parentSpanContext?.spanId, main.spanContext().spanId);
  assert.ok(main.events.some((event) => event.name === "exception"));
  assert.ok(end.events.some((event) => event.name === "exception"));
  assert.equal(trace.getSpan(context.active()), undefined);
  assert.equal((await h.metrics()).length, 0);
});

test("stopping a server stream early closes the spans as a cancellation", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const executor = new StreamingExecutor();
  const { handler } = createHandlerWithPlugins(h, executor);
  const ctx = serverContext();

  const stream = handler.sendMessageStream(sendRequest(), ctx);
  const first = await stream.next();
  assert.equal(first.done, false);
  await stream.return(undefined);

  const spans = h.spans();
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  const eventSpans = spanNamed(spans, "SendStreamingMessage-event");
  assert.equal(eventSpans.length, 1);
  assert.equal(spans.length, 3);
  assert.equal(eventSpans[0].status.code, SpanStatusCode.OK);
  assert.equal(main.status.code, SpanStatusCode.ERROR);
  assert.equal(end.status.code, SpanStatusCode.ERROR);
  assert.equal(main.attributes["error.type"], "CancellationException");
  assert.equal(end.attributes["error.type"], "CancellationException");
  assert.equal(main.events.some((event) => event.name === "exception"), false);
  assert.equal(end.events.some((event) => event.name === "exception"), false);
  assert.equal(end.parentSpanContext?.spanId, main.spanContext().spanId);
  assert.equal((await h.metrics()).length, 0);
  assert.equal(trace.getSpan(context.active()), undefined);
});

test("server responseObserver receives events, end and main spans; its exception is swallowed", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const executor = new StreamingExecutor();
  const observed = [];
  const { handler } = createHandlerWithPlugins(h, executor, {
    responseObserver: (operation, request, response, span) => {
      observed.push({ operation, span });
      span.attributes({ response: "observed" });
      throw new Error("observer failed");
    },
  });
  const events = [];
  for await (const event of handler.sendMessageStream(sendRequest(), serverContext())) {
    events.push(event);
  }

  assert.equal(events.length, 4);
  assert.deepEqual(
    observed.map((entry) => entry.operation),
    [
      "SendStreamingMessage-event",
      "SendStreamingMessage-event",
      "SendStreamingMessage-event",
      "SendStreamingMessage-event",
      "SendStreamingMessage-end",
      "SendStreamingMessage",
    ],
  );
  const spans = h.spans();
  for (const span of spans) {
    assert.equal(span.status.code, SpanStatusCode.OK);
    assert.equal(span.attributes[A2A + "response"], "observed");
  }
  for (const entry of observed) {
    assert.equal(typeof entry.span.attributes, "function");
  }
  assert.ok(warnings.messages.some((message) => message.includes("responseObserver threw for SendStreamingMessage-event")));
  assert.equal((await h.metrics()).length, 0);
});

test("server GetExtendedAgentCard passes through without a span because the core trace is client-only", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const store = new InMemoryTaskStore();
  const handler = new DefaultRequestHandler(
    agentCard({ capabilities: { extensions: [], streaming: true, pushNotifications: false, extendedAgentCard: true } }),
    store,
    new StreamingExecutor(),
    undefined,
    undefined,
    undefined,
    agentCard(),
    undefined,
    { plugins: [createA2APlugin(h.observe)] },
  );

  const card = await handler.getAuthenticatedExtendedAgentCard({ tenant: "" }, serverContext({ traceparent: TRACEPARENT }));

  assert.equal(card.name, "Test Agent");
  assert.equal(h.spans().length, 0);
  assert.equal((await h.metrics()).length, 0);
  assert.deepEqual(warnings.messages, []);
  assert.equal(trace.getSpan(context.active()), undefined);
});

test("W3C traceparent injected by the Client links the server SERVER span under the CLIENT span", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const executor = new StreamingExecutor();
  const { handler, store } = createHandlerWithPlugins(h, executor);
  await store.save(task({ id: "t1" }), serverContext());
  const transport = fakeTransport();
  const plugin = createA2APlugin(h.observe);
  const client = new Client(transport, agentCard(), { plugins: [plugin] });

  await client.getTask({ id: "t1", tenant: "" });
  const headers = transport.calls[0].options.serviceParameters;
  assert.match(headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  await handler.getTask({ id: "t1", tenant: "" }, serverContext({ ...headers, authorization: "Bearer caller-secret" }));

  const spans = h.spans();
  const clientSpan = spans.find((span) => span.kind === SpanKind.CLIENT);
  const serverSpan = spans.find((span) => span.kind === SpanKind.SERVER);
  assert.equal(clientSpan.name, "GetTask");
  assert.equal(serverSpan.name, "GetTask");
  assert.equal(serverSpan.spanContext().traceId, clientSpan.spanContext().traceId);
  assert.equal(serverSpan.parentSpanContext?.spanId, clientSpan.spanContext().spanId);
  assert.equal(headers.traceparent.split("-")[2], clientSpan.spanContext().spanId);
  assert.equal(clientSpan.status.code, SpanStatusCode.OK);
  assert.equal(serverSpan.status.code, SpanStatusCode.OK);
  assert.equal(serverSpan.attributes[A2A + "task_id"], "t1");
  const metrics = await h.metrics();
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0].descriptor.name, "gen_ai.client.operation.duration");
});
