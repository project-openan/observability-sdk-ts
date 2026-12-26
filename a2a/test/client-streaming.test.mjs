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
import { TaskState } from "@a2a-js/sdk";
import { observeA2ATransport } from "../dist/index.js";
import { A2A, A2AT, captureWarnings, createHarness, spanNamed } from "./helpers.mjs";
import {
  agentCard,
  artifactEvent,
  fakeTransport,
  messageEvent,
  SECRET_BODY,
  sendRequest,
  statusEvent,
  taskSnapshotEvent,
} from "./fixtures.mjs";

const OPERATION = A2A + "operation.name";
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/;

function makeClient(h, transport, options) {
  return new Client(observeA2ATransport(transport, h.observe, options), agentCard());
}

test("streaming Client call records event and end children under the main CLIENT span", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  transport.state.streamEvents = [
    statusEvent(TaskState.TASK_STATE_WORKING),
    artifactEvent(),
    messageEvent(),
  ];
  const observed = [];
  const client = makeClient(h, transport, {
    responseObserver: (operation, request, response, span) => {
      observed.push({ operation, request, response, span });
      span.attributes({ response: "observed" });
    },
  });
  const events = [];

  for await (const event of client.sendMessageStream(sendRequest())) {
    events.push(event);
  }

  assert.deepEqual(events, transport.state.streamEvents);
  const sent = transport.calls[0].options.serviceParameters;
  assert.match(sent.traceparent, TRACEPARENT);
  const spans = h.spans();
  assert.equal(spans.length, 5);
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  const eventSpans = spanNamed(spans, "SendStreamingMessage-event");
  assert.equal(eventSpans.length, 3);
  const mainId = main.spanContext().spanId;

  assert.equal(main.kind, SpanKind.CLIENT);
  assert.equal(main.status.code, SpanStatusCode.OK);
  assert.equal(main.parentSpanContext?.spanId ?? "0000000000000000", "0000000000000000");
  assert.equal(main.attributes[OPERATION], "SendStreamingMessage");
  assert.equal(main.attributes[A2A + "task_id"], "t1");
  assert.equal(main.attributes[A2A + "context_id"], "c1");
  assert.equal(main.attributes[A2A + "message_id"], "m1");
  assert.equal(main.attributes[A2A + "role"], "user");
  assert.equal(main.attributes[A2A + "parts.number"], 2);
  assert.equal(main.attributes[A2A + "response"], "observed");
  assert.ok(!JSON.stringify(main.attributes).includes(SECRET_BODY));

  for (const span of eventSpans) {
    assert.equal(span.kind, SpanKind.CLIENT);
    assert.equal(span.status.code, SpanStatusCode.OK);
    assert.equal(span.parentSpanContext?.spanId, mainId);
    assert.equal(span.attributes[OPERATION], "SendStreamingMessage");
    assert.equal(span.attributes[A2A + "response"], "observed");
  }
  assert.equal(eventSpans[0].attributes[A2A + "streaming-event"], "TaskStatusUpdateEvent");
  assert.equal(eventSpans[0].attributes[A2A + "task_id"], "t1");
  assert.equal(eventSpans[0].attributes[A2A + "context_id"], "c1");
  assert.equal(eventSpans[0].attributes[A2A + "task.status.state"], "working");

  assert.equal(eventSpans[1].attributes[A2A + "streaming-event"], "TaskArtifactUpdateEvent");
  assert.equal(eventSpans[1].attributes[A2A + "task_id"], "t1");
  assert.equal(eventSpans[1].attributes[A2A + "context_id"], "c1");
  assert.equal(eventSpans[1].attributes[A2AT + "artifact.name"], "report");
  assert.equal(eventSpans[1].attributes[A2A + "parts.number"], 2);
  assert.equal(eventSpans[1].attributes[A2AT + "artifact.append"], true);
  assert.equal(eventSpans[1].attributes[A2AT + "artifact.last_chunk"], false);
  assert.ok(!JSON.stringify(eventSpans[1].attributes).includes("chunk one"));

  assert.equal(eventSpans[2].attributes[A2A + "streaming-event"], "Message");
  assert.equal(eventSpans[2].attributes[A2A + "message_id"], "m-agent");
  assert.equal(eventSpans[2].attributes[A2A + "role"], "agent");
  assert.equal(eventSpans[2].attributes[A2A + "parts.number"], 2);
  assert.ok(!JSON.stringify(eventSpans[2].attributes).includes(SECRET_BODY));

  assert.equal(end.kind, SpanKind.CLIENT);
  assert.equal(end.status.code, SpanStatusCode.OK);
  assert.equal(end.parentSpanContext?.spanId, mainId);
  assert.equal(end.attributes[OPERATION], "SendStreamingMessage");
  assert.equal(end.attributes[A2A + "task_id"], undefined);
  assert.equal(end.attributes[A2A + "response"], "observed");
  assert.equal(end.events.length, 0);

  assert.deepEqual(
    observed.map((entry) => entry.operation),
    [
      "SendStreamingMessage-event",
      "SendStreamingMessage-event",
      "SendStreamingMessage-event",
      "SendStreamingMessage-end",
      "SendStreamingMessage",
    ],
  );
  observed.forEach((entry, index) => {
    assert.equal(entry.request, transport.calls[0].params);
    assert.equal(entry.response, entry.operation.endsWith("-event") ? events[index] : events[2]);
    assert.equal(entry.span.valid, true);
  });
  assert.equal(observed[4].span.constructor.name, "ObservationSpan");

  assert.equal(transport.calls[0].options.serviceParameters.traceparent.endsWith(`-${mainId}-01`), true);
  assert.equal(transport.state.activeAtPull.length, 6);
  for (const sample of transport.state.activeAtPull) {
    assert.equal(sample.spanId, mainId);
  }
  assert.equal(trace.getSpan(context.active()), undefined);

  const metrics = await h.metrics();
  const byName = new Map(metrics.map((metric) => [metric.descriptor.name, metric]));
  assert.deepEqual([...byName.keys()].sort(), [
    "gen_ai.agent.a2a.streaming.duration",
    "gen_ai.client.operation.duration",
  ]);
  for (const metric of byName.values()) {
    assert.equal(metric.dataPoints.length, 1);
    assert.equal(metric.dataPoints[0].value.count, 1);
    assert.ok(metric.dataPoints[0].value.sum > 0);
    assert.deepEqual(metric.dataPoints[0].attributes, {
      [OPERATION]: "SendStreamingMessage",
      "gen_ai.system": "a2a",
    });
  }
});

test("SubscribeToTask records task snapshot and status events plus the end child", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  transport.state.resubscribeEvents = [
    taskSnapshotEvent(),
    statusEvent(TaskState.TASK_STATE_COMPLETED),
  ];
  const client = makeClient(h, transport);
  const events = [];
  for await (const event of client.resubscribeTask({ id: "t1", tenant: "" })) {
    events.push(event);
  }
  assert.equal(events.length, 2);

  const spans = h.spans();
  assert.equal(spans.length, 4);
  const [main] = spanNamed(spans, "SubscribeToTask");
  const [end] = spanNamed(spans, "SubscribeToTask-end");
  const eventSpans = spanNamed(spans, "SubscribeToTask-event");
  assert.equal(eventSpans.length, 2);
  assert.equal(main.kind, SpanKind.CLIENT);
  assert.equal(main.attributes[A2A + "task_id"], "t1");
  assert.equal(end.parentSpanContext?.spanId, main.spanContext().spanId);
  assert.equal(end.status.code, SpanStatusCode.OK);

  assert.equal(eventSpans[0].attributes[A2A + "streaming-event"], "Task");
  assert.equal(eventSpans[0].attributes[A2A + "task_id"], "t1");
  assert.equal(eventSpans[0].attributes[A2A + "context_id"], "c1");
  assert.equal(eventSpans[0].attributes[A2A + "task.status.state"], "working");
  assert.equal(eventSpans[1].attributes[A2A + "task.status.state"], "completed");
  for (const span of eventSpans) {
    assert.equal(span.parentSpanContext?.spanId, main.spanContext().spanId);
    assert.equal(span.kind, SpanKind.CLIENT);
  }
});

test("stream failure marks main and end spans ERROR and records error.type metrics", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  transport.state.streamEvents = [statusEvent(TaskState.TASK_STATE_WORKING)];
  transport.state.streamError = new TypeError("stream exploded");
  const client = makeClient(h, transport);

  await assert.rejects(async () => {
    for await (const _event of client.sendMessageStream(sendRequest())) {
      // consume until the transport throws
    }
  }, TypeError);

  const spans = h.spans();
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  const eventSpans = spanNamed(spans, "SendStreamingMessage-event");
  assert.equal(spans.length, 3);
  assert.equal(eventSpans.length, 1);
  assert.equal(eventSpans[0].status.code, SpanStatusCode.OK);
  for (const span of [main, end]) {
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes["error.type"], "TypeError");
    assert.ok(span.events.some((event) => event.name === "exception"));
  }
  assert.equal(end.parentSpanContext?.spanId, main.spanContext().spanId);
  assert.equal(trace.getSpan(context.active()), undefined);

  const metrics = await h.metrics();
  assert.equal(metrics.length, 2);
  for (const metric of metrics) {
    assert.equal(metric.dataPoints.length, 1);
    assert.deepEqual(metric.dataPoints[0].attributes, {
      [OPERATION]: "SendStreamingMessage",
      "gen_ai.system": "a2a",
      "error.type": "TypeError",
    });
  }
});

test("non-Error stream failure sets only the error status and a string error.type", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  transport.state.streamError = "plain failure";
  const client = makeClient(h, transport);

  await assert.rejects(async () => {
    for await (const _event of client.sendMessageStream(sendRequest())) {
      // no events
    }
  }, (error) => error === "plain failure");

  const spans = h.spans();
  assert.equal(spans.length, 2);
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  for (const span of [main, end]) {
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes["error.type"], "string");
    assert.equal(span.events.length, 0);
  }
  const metrics = await h.metrics();
  for (const metric of metrics) {
    assert.equal(metric.dataPoints[0].attributes["error.type"], "string");
  }
});

test("stopping a Client stream early still ends the event, end and main spans", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  transport.state.streamEvents = [
    statusEvent(TaskState.TASK_STATE_WORKING),
    statusEvent(TaskState.TASK_STATE_COMPLETED),
    statusEvent(TaskState.TASK_STATE_FAILED),
  ];
  const original = transport.sendMessageStream.bind(transport);
  let closed = false;
  transport.sendMessageStream = async function* (params, options) {
    try {
      yield* original(params, options);
    } finally {
      closed = true;
    }
  };
  const client = makeClient(h, transport);
  const iterator = client.sendMessageStream(sendRequest())[Symbol.asyncIterator]();

  const first = await iterator.next();
  assert.equal(first.done, false);
  await iterator.return(undefined);
  assert.equal(closed, true);

  const spans = h.spans();
  assert.equal(spans.length, 3);
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  assert.equal(end.parentSpanContext?.spanId, main.spanContext().spanId);
  assert.equal(main.status.code, SpanStatusCode.OK);
  assert.equal(end.status.code, SpanStatusCode.OK);
  assert.equal(spanNamed(spans, "SendStreamingMessage-event").length, 1);
  const metrics = await h.metrics();
  assert.equal(metrics.length, 2);
  assert.equal(metrics.find((metric) => metric.descriptor.name === "gen_ai.client.operation.duration").dataPoints[0].value.count, 1);
  assert.equal(trace.getSpan(context.active()), undefined);
});

test("stream creation failure records main and end spans without event spans", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  transport.sendMessageStream = () => {
    throw new RangeError("cannot open stream");
  };
  const observed = observeA2ATransport(transport, h.observe);
  const iterator = observed.sendMessageStream(sendRequest())[Symbol.asyncIterator]();

  await assert.rejects(iterator.next(), RangeError);

  const spans = h.spans();
  assert.equal(spans.length, 2);
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  assert.equal(spanNamed(spans, "SendStreamingMessage-event").length, 0);
  for (const span of [main, end]) {
    assert.equal(span.kind, SpanKind.CLIENT);
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes["error.type"], "RangeError");
    assert.ok(span.events.some((event) => event.name === "exception"));
  }
  assert.equal(end.parentSpanContext?.spanId, main.spanContext().spanId);
  assert.equal(trace.getSpan(context.active()), undefined);

  const metrics = await h.metrics();
  assert.equal(metrics.length, 2);
  for (const metric of metrics) {
    assert.equal(metric.dataPoints[0].attributes["error.type"], "RangeError");
  }
});

test("responseObserver exceptions are swallowed and never alter unary or stream results", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const transport = fakeTransport();
  transport.state.streamEvents = [statusEvent(TaskState.TASK_STATE_COMPLETED)];
  let calls = 0;
  const client = makeClient(h, transport, {
    responseObserver: () => {
      calls += 1;
      throw new Error("observer failed");
    },
  });

  const task = await client.getTask({ id: "t1", tenant: "" });
  assert.equal(task.id, "t1");
  const events = [];
  for await (const event of client.sendMessageStream(sendRequest())) {
    events.push(event);
  }
  assert.equal(events.length, 1);
  assert.equal(calls, 4);

  const spans = h.spans();
  assert.equal(spanNamed(spans, "GetTask").length, 1);
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  const [eventSpan] = spanNamed(spans, "SendStreamingMessage-event");
  for (const span of [main, end, eventSpan]) {
    assert.equal(span.status.code, SpanStatusCode.OK);
  }
  assert.equal(spanNamed(spans, "GetTask")[0].status.code, SpanStatusCode.OK);
  assert.ok(warnings.messages.some((message) => message.includes("responseObserver threw for GetTask")));
  assert.ok(warnings.messages.some((message) => message.includes("responseObserver threw for SendStreamingMessage-event")));
  assert.ok(warnings.messages.some((message) => message.includes("responseObserver threw for SendStreamingMessage-end")));
  assert.ok(warnings.messages.some((message) => message.includes("responseObserver threw for SendStreamingMessage")));
});

test("streaming extension attributes stay on the main span; events only carry extension.name", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  transport.state.streamEvents = [
    statusEvent(TaskState.TASK_STATE_WORKING),
    statusEvent(TaskState.TASK_STATE_COMPLETED),
  ];
  const client = makeClient(h, transport, {
    attributeProvider: () => ({
      "extension.name": "task-t",
      "task.type": "diagnosis",
      "task.object": "patient-1",
    }),
  });

  for await (const _event of client.sendMessageStream(sendRequest())) {
    // drain
  }

  const spans = h.spans();
  const [main] = spanNamed(spans, "SendStreamingMessage");
  const [end] = spanNamed(spans, "SendStreamingMessage-end");
  const eventSpans = spanNamed(spans, "SendStreamingMessage-event");
  assert.equal(main.status.code, SpanStatusCode.OK);
  assert.equal(main.attributes[A2AT + "extension.name"], "task-t");
  assert.equal(main.attributes[A2AT + "task.type"], "diagnosis");
  assert.equal(main.attributes[A2AT + "task.object"], "patient-1");
  assert.equal(eventSpans.length, 2);
  for (const span of eventSpans) {
    assert.equal(span.status.code, SpanStatusCode.OK);
    assert.equal(span.attributes[A2AT + "extension.name"], "task-t");
    assert.equal(span.attributes[A2AT + "task.type"], undefined);
    assert.equal(span.attributes[A2AT + "task.object"], undefined);
    assert.equal(span.attributes[A2A + "task_id"], "t1");
  }
  assert.equal(eventSpans[1].attributes[A2A + "task.status.state"], "completed");
  assert.equal(end.attributes[A2AT + "extension.name"], undefined);
  assert.equal(end.attributes[OPERATION], "SendStreamingMessage");
});
