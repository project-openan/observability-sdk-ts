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
import { Client, ClientFactory } from "@a2a-js/sdk/client";
import {
  OpenanA2ATransport,
  observeA2ATransport,
  observeA2ATransportFactory,
} from "../dist/index.js";
import { A2A, A2AT, captureWarnings, createHarness, spanNamed } from "./helpers.mjs";
import { agentCard, fakeTransport, pushConfig, SECRET_BODY, sendRequest } from "./fixtures.mjs";

const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/;
const OPERATION = A2A + "operation.name";

function okStatus(span) {
  assert.equal(span.status.code, SpanStatusCode.OK);
}

function observedClient(h, transport, options) {
  return new Client(observeA2ATransport(transport, h.observe, options), agentCard());
}

test("unary Client call creates a CLIENT span, injects W3C headers and keeps caller headers", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  const expected = { ...agentCard() };
  transport.state.results.getTask = async () => expected;
  const observed = new OpenanA2ATransport(transport, h.observe);
  assert.ok(observed instanceof OpenanA2ATransport);
  assert.equal(observed.protocolName, "TestTransport");
  assert.equal(observed.protocolVersion, "1.0");
  const client = new Client(observed, agentCard());
  const serviceParameters = { authorization: "Bearer caller-secret", "x-custom": "kept" };

  const result = await client.getTask({ id: "t1", tenant: "" }, { serviceParameters });

  assert.equal(result, expected);
  assert.equal(transport.calls.length, 1);
  const sent = transport.calls[0].options.serviceParameters;
  assert.match(sent.traceparent, TRACEPARENT);
  assert.equal(sent.authorization, "Bearer caller-secret");
  assert.equal(sent["x-custom"], "kept");
  assert.notEqual(sent, serviceParameters);
  assert.deepEqual(serviceParameters, { authorization: "Bearer caller-secret", "x-custom": "kept" });

  const spans = h.spans();
  assert.equal(spans.length, 1);
  const [span] = spans;
  assert.equal(span.name, "GetTask");
  assert.equal(span.kind, SpanKind.CLIENT);
  assert.equal(span.attributes[OPERATION], "GetTask");
  assert.equal(span.attributes[A2A + "task_id"], "t1");
  assert.equal(span.attributes["error.type"], undefined);
  okStatus(span);
  assert.equal(span.parentSpanContext?.spanId ?? "0000000000000000", "0000000000000000");
  assert.ok(!JSON.stringify(span.attributes).includes("caller-secret"));
  assert.equal(transport.state.activeAtCall[0].spanId, span.spanContext().spanId);
  assert.equal(trace.getSpan(context.active()), undefined);
});

test("Client span is a child of the caller's active span and the active context is restored", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  const client = observedClient(h, transport);
  const tracer = h.tracerProvider.getTracer("caller");
  let parentId;
  let stillActive = false;

  await tracer.startActiveSpan("caller", async (parent) => {
    parentId = parent.spanContext().spanId;
    await client.getTask({ id: "t1", tenant: "" });
    stillActive = trace.getSpan(context.active())?.spanContext().spanId === parentId;
    parent.end();
  });

  assert.equal(stillActive, true);
  assert.equal(trace.getSpan(context.active()), undefined);
  const [span] = spanNamed(h.spans(), "GetTask");
  assert.equal(span.parentSpanContext?.spanId, parentId);
  const sentHeader = transport.calls[0].options.serviceParameters.traceparent;
  assert.ok(sentHeader.endsWith(`-${span.spanContext().spanId}-01`));
});

test("SendMessage maps message identity and parts without recording message bodies", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  const client = observedClient(h, transport);

  await client.sendMessage(sendRequest());

  const [span] = h.spans();
  assert.equal(span.name, "SendMessage");
  assert.equal(span.kind, SpanKind.CLIENT);
  assert.equal(span.attributes[OPERATION], "SendMessage");
  assert.equal(span.attributes[A2A + "task_id"], "t1");
  assert.equal(span.attributes[A2A + "context_id"], "c1");
  assert.equal(span.attributes[A2A + "message_id"], "m1");
  assert.equal(span.attributes[A2A + "role"], "user");
  assert.equal(span.attributes[A2A + "parts.number"], 2);
  assert.equal(span.attributes[A2A + "extensions"], "https://example.test/ext/task-t");
  assert.ok(!JSON.stringify(span.attributes).includes(SECRET_BODY));
  okStatus(span);

  const metrics = await h.metrics();
  assert.deepEqual(metrics.map((metric) => metric.descriptor.name), ["gen_ai.client.operation.duration"]);
  const [point] = metrics[0].dataPoints;
  assert.equal(point.value.count, 1);
  assert.ok(point.value.sum > 0);
  assert.deepEqual(point.attributes, {
    [OPERATION]: "SendMessage",
    "gen_ai.system": "a2a",
  });
});

test("all eleven official Client methods reach the adapter through the real Client", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  const client = observedClient(h, transport);

  for await (const _event of client.sendMessageStream(sendRequest())) {
    // no stream events configured for this test
  }
  await client.sendMessage(sendRequest());
  await client.getTask({ id: "t1", tenant: "" });
  await client.listTasks({ tenant: "", contextId: "ctx-9" });
  await client.cancelTask({ id: "t1", tenant: "", metadata: {} });
  await client.createTaskPushNotificationConfig(pushConfig());
  await client.getTaskPushNotificationConfig({ taskId: "t1", id: "cfg1", tenant: "" });
  await client.listTaskPushNotificationConfig({ taskId: "t1", pageSize: 5, pageToken: "", tenant: "" });
  await client.deleteTaskPushNotificationConfig({ taskId: "t1", id: "cfg1", tenant: "" });
  for await (const _event of client.resubscribeTask({ id: "t1", tenant: "" })) {
    // no subscription events configured for this test
  }
  await client.getAgentCard();

  const messageAttributes = {
    [A2A + "task_id"]: "t1",
    [A2A + "context_id"]: "c1",
    [A2A + "message_id"]: "m1",
    [A2A + "role"]: "user",
    [A2A + "parts.number"]: 2,
    [A2A + "extensions"]: "https://example.test/ext/task-t",
  };
  const expected = [
    ["SendMessage", messageAttributes],
    ["SendStreamingMessage", messageAttributes],
    ["GetTask", { [A2A + "task_id"]: "t1" }],
    ["ListTasks", { [A2A + "context_id"]: "ctx-9" }],
    ["CancelTask", { [A2A + "task_id"]: "t1" }],
    ["CreateTaskPushNotificationConfig", { [A2A + "task_id"]: "t1", [A2A + "config_id"]: "cfg1" }],
    ["GetTaskPushNotificationConfig", { [A2A + "task_id"]: "t1", [A2A + "config_id"]: "cfg1" }],
    ["ListTaskPushNotificationConfigs", { [A2A + "task_id"]: "t1" }],
    ["DeleteTaskPushNotificationConfig", { [A2A + "task_id"]: "t1", [A2A + "config_id"]: "cfg1" }],
    ["GetExtendedAgentCard", {}],
    ["SubscribeToTask", { [A2A + "task_id"]: "t1" }],
  ];
  const spans = h.spans();
  assert.equal(spans.length, 13);
  for (const [name, attributes] of expected) {
    const matching = spanNamed(spans, name);
    assert.equal(matching.length, 1, name);
    assert.equal(matching[0].kind, SpanKind.CLIENT, name);
    assert.equal(matching[0].attributes[OPERATION], name);
    for (const [key, value] of Object.entries(attributes)) {
      assert.equal(matching[0].attributes[key], value, `${name} ${key}`);
    }
    okStatus(matching[0]);
  }
  for (const operation of ["SendStreamingMessage", "SubscribeToTask"]) {
    const [main] = spanNamed(spans, operation);
    const [end] = spanNamed(spans, `${operation}-end`);
    assert.equal(end.kind, SpanKind.CLIENT);
    assert.equal(end.attributes[OPERATION], operation);
    assert.equal(end.parentSpanContext?.spanId, main.spanContext().spanId);
    okStatus(end);
  }
  assert.equal(transport.calls.length, 11);
  for (const call of transport.calls) {
    assert.match(call.options.serviceParameters.traceparent, TRACEPARENT, call.name);
    assert.equal(call.options.serviceParameters["A2A-Version"], "1.0", call.name);
  }
});

test("official ClientFactory creates an observed transport from a wrapped factory", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  const created = [];
  const baseFactory = {
    protocolName: "JSONRPC",
    async create(url, card) {
      created.push({ url, card });
      return transport;
    },
  };
  const factory = new ClientFactory({
    transports: [observeA2ATransportFactory(baseFactory, h.observe)],
  });

  const client = await factory.createFromAgentCard(agentCard());
  const result = await client.getTask({ id: "t1", tenant: "" });

  assert.equal(result.id, "t1");
  assert.equal(created.length, 1);
  assert.equal(created[0].url, "https://agent.example/a2a");
  assert.equal(created[0].card.name, "Test Agent");
  assert.equal(transport.calls.length, 1);
  assert.match(transport.calls[0].options.serviceParameters.traceparent, TRACEPARENT);
  const [span] = h.spans();
  assert.equal(span.name, "GetTask");
  assert.equal(span.kind, SpanKind.CLIENT);
  assert.equal(span.attributes[OPERATION], "GetTask");
  okStatus(span);
});

test("SDK disabled: no spans, metrics or trace headers; enabling again resumes recording", async (t) => {
  const h = createHarness({ enabled: false });
  t.after(() => h.close());
  const transport = fakeTransport();
  const client = observedClient(h, transport);
  const serviceParameters = { "x-custom": "kept" };

  const first = await client.getTask({ id: "t1", tenant: "" }, { serviceParameters });

  assert.equal(first.id, "t1");
  assert.deepEqual(transport.calls[0].options.serviceParameters["x-custom"], "kept");
  assert.equal(transport.calls[0].options.serviceParameters.traceparent, undefined);
  assert.deepEqual(Object.keys(transport.calls[0].options.serviceParameters).sort(), ["A2A-Version", "x-custom"]);
  assert.deepEqual(serviceParameters, { "x-custom": "kept" });
  assert.equal(h.spans().length, 0);
  assert.equal((await h.metrics()).length, 0);

  h.state.enabled = true;
  await client.getTask({ id: "t2", tenant: "" }, { serviceParameters });
  assert.match(transport.calls[1].options.serviceParameters.traceparent, TRACEPARENT);
  assert.equal(h.spans().length, 1);
  assert.equal((await h.metrics()).length, 1);
});

test("attributeProvider adds extension and business attributes; spans record them", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  const calls = [];
  const requested = sendRequest();
  const client = observedClient(h, transport, {
    attributeProvider: (operation, request, side) => {
      calls.push({ operation, request, side });
      return { "extension.name": "task-t", "task.type": "diagnosis", "task.object": "patient-1", transport: "jsonrpc" };
    },
  });

  const result = await client.sendMessage(requested);

  assert.equal(result.id, "t1");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].operation, "SendMessage");
  assert.equal(calls[0].request, transport.calls[0].params);
  assert.equal(calls[0].side, "client");
  const [span] = h.spans();
  assert.equal(span.attributes[A2AT + "extension.name"], "task-t");
  assert.equal(span.attributes[A2AT + "task.type"], "diagnosis");
  assert.equal(span.attributes[A2AT + "task.object"], "patient-1");
  assert.equal(span.attributes[A2A + "transport"], "jsonrpc");
  assert.equal(span.attributes[A2A + "task_id"], "t1");
  okStatus(span);
  const metrics = await h.metrics();
  assert.deepEqual(metrics[0].dataPoints[0].attributes, { [OPERATION]: "SendMessage", "gen_ai.system": "a2a" });
});

test("attributeProvider failures warn and fall back to protocol attributes", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const transport = fakeTransport();
  const responses = [
    { "extension.name": "task-t" }, // missing required task.type
    { "task.secret": "unknown attribute" },
    { "parts.number": "two" }, // valid name, invalid value -> core rejects
    "not an object",
    () => {
      throw new Error("provider exploded");
    },
  ];
  let index = 0;
  const client = observedClient(h, transport, {
    attributeProvider: () => {
      const next = responses[index];
      index += 1;
      return typeof next === "function" ? next() : next;
    },
  });

  for (const id of ["t1", "t2", "t3", "t4", "t5"]) {
    const result = await client.getTask({ id, tenant: "" });
    assert.equal(result.id, "t1");
  }
  assert.equal(index, 5);
  assert.equal(transport.calls.length, 5);

  const spans = spanNamed(h.spans(), "GetTask");
  assert.equal(spans.length, 5);
  for (const [position, span] of spans.entries()) {
    okStatus(span);
    assert.equal(span.attributes[OPERATION], "GetTask");
    assert.equal(span.attributes[A2AT + "extension.name"], undefined);
    assert.equal(span.attributes["task.secret"], undefined);
    assert.equal(span.attributes[A2A + "parts.number"], undefined);
  }
  const messages = warnings.messages.join("\n");
  for (const needle of [
    "attributeProvider returned unsupported attributes for GetTask",
    "attributes were rejected for GetTask",
    "attributeProvider threw for GetTask",
  ]) {
    assert.ok(messages.includes(needle), needle);
  }
});

test("unary failures record ERROR spans and metrics, including an undefined rejection", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const transport = fakeTransport();
  const client = observedClient(h, transport);

  transport.state.results.getTask = async () => {
    throw undefined;
  };
  await assert.rejects(client.getTask({ id: "t1", tenant: "" }), (error) => error === undefined);

  transport.state.results.cancelTask = async () => {
    throw new RangeError("cancel failed");
  };
  await assert.rejects(client.cancelTask({ id: "t1", tenant: "", metadata: {} }), RangeError);

  const spans = h.spans();
  assert.equal(spans.length, 2);
  const [getTask] = spanNamed(spans, "GetTask");
  assert.equal(getTask.kind, SpanKind.CLIENT);
  assert.equal(getTask.status.code, SpanStatusCode.ERROR);
  assert.equal(getTask.attributes["error.type"], "undefined");
  assert.equal(getTask.events.length, 0);
  const [cancel] = spanNamed(spans, "CancelTask");
  assert.equal(cancel.kind, SpanKind.CLIENT);
  assert.equal(cancel.status.code, SpanStatusCode.ERROR);
  assert.equal(cancel.attributes["error.type"], "RangeError");
  assert.ok(cancel.events.some((event) => event.name === "exception"));
  assert.equal(trace.getSpan(context.active()), undefined);

  const metrics = await h.metrics();
  assert.equal(metrics.length, 1);
  const points = metrics[0].dataPoints;
  assert.equal(points.length, 2);
  assert.deepEqual(
    points.map((point) => point.attributes["error.type"]).sort(),
    ["RangeError", "undefined"],
  );
  for (const point of points) {
    assert.equal(point.value.count, 1);
  }
  assert.deepEqual(
    points.map((point) => point.attributes[OPERATION]).sort(),
    ["CancelTask", "GetTask"],
  );
});
