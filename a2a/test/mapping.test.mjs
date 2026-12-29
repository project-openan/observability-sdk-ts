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
import { Role, TaskState } from "@a2a-js/sdk";
import { ServerCallContext } from "@a2a-js/sdk/server";
import {
  A2A_OPERATIONS,
  A2A_SPAN_ATTRIBUTES,
  A2A_STREAM_EVENT_ATTRIBUTES,
  eventAttributes,
  isStreamingOperation,
  isSupportedOperation,
  normalizeTraceHeaders,
  providerAttributes,
  providerEventAttributes,
  requestAttributes,
  supportsSide,
} from "../dist/mapping.js";
import {
  OpenanA2ARequestHandler,
  OpenanA2ATransport,
  observeA2ARequestHandler,
  observeA2ATransport,
  observeA2ATransportFactory,
} from "../dist/index.js";
import { captureWarnings, createHarness } from "./helpers.mjs";
import {
  agentCard,
  artifactEvent,
  fakeTransport,
  message,
  messageEvent,
  pushConfig,
  sendRequest,
  statusEvent,
  task,
  taskSnapshotEvent,
} from "./fixtures.mjs";

const ALL_METHODS = [
  "SendMessage",
  "SendStreamingMessage",
  "GetTask",
  "ListTasks",
  "CancelTask",
  "CreateTaskPushNotificationConfig",
  "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs",
  "DeleteTaskPushNotificationConfig",
  "GetExtendedAgentCard",
  "SubscribeToTask",
];

test("all eleven official method names are supported; unknown names are not", () => {
  assert.deepEqual([...A2A_OPERATIONS].sort(), [...ALL_METHODS].sort());
  for (const method of ALL_METHODS) {
    assert.equal(isSupportedOperation(method), true, method);
    assert.equal(supportsSide(method, "client"), true, method);
    assert.equal(supportsSide(method, "server"), method !== "GetExtendedAgentCard", method);
  }
  for (const method of ["SendPushNotification", "sendMessage", "UnknownMethod", ""]) {
    assert.equal(isSupportedOperation(method), false, method);
  }
  assert.deepEqual(ALL_METHODS.filter(isStreamingOperation).sort(), ["SendStreamingMessage", "SubscribeToTask"]);
});

test("request attributes cover every operation without reading message bodies", () => {
  const messageAttributes = {
    "task_id": "t1",
    "context_id": "c1",
    "message_id": "m1",
    "role": "user",
    "parts.number": 2,
    "extensions": "https://example.test/ext/task-t",
  };
  assert.deepEqual(requestAttributes("SendMessage", sendRequest()), messageAttributes);
  assert.deepEqual(requestAttributes("SendStreamingMessage", sendRequest()), messageAttributes);
  assert.deepEqual(requestAttributes("GetTask", { id: "t1", tenant: "" }), { task_id: "t1" });
  assert.deepEqual(requestAttributes("CancelTask", { id: "t1", tenant: "", metadata: {} }), { task_id: "t1" });
  assert.deepEqual(requestAttributes("SubscribeToTask", { id: "t1", tenant: "" }), { task_id: "t1" });
  assert.deepEqual(requestAttributes("ListTasks", { tenant: "", contextId: "c9" }), { context_id: "c9" });
  assert.deepEqual(requestAttributes("CreateTaskPushNotificationConfig", pushConfig()), {
    task_id: "t1",
    config_id: "cfg1",
  });
  assert.deepEqual(requestAttributes("GetTaskPushNotificationConfig", { taskId: "t1", id: "cfg1", tenant: "" }), {
    task_id: "t1",
    config_id: "cfg1",
  });
  assert.deepEqual(requestAttributes("DeleteTaskPushNotificationConfig", { taskId: "t1", id: "cfg1", tenant: "" }), {
    task_id: "t1",
    config_id: "cfg1",
  });
  assert.deepEqual(requestAttributes("ListTaskPushNotificationConfigs", { taskId: "t1", tenant: "" }), {
    task_id: "t1",
  });
  assert.deepEqual(requestAttributes("GetExtendedAgentCard", { tenant: "" }), {});
  assert.deepEqual(requestAttributes("UnknownMethod", { id: "t1" }), {});
  assert.deepEqual(requestAttributes("GetTask", undefined), {});
  assert.deepEqual(requestAttributes("GetTask", "not a request"), {});

  const empty = requestAttributes("SendMessage", sendRequest({ message: message({ taskId: "", contextId: "", messageId: "", parts: [], extensions: [] }) }));
  assert.deepEqual(empty, { role: "user", "parts.number": 0 });

  const agent = requestAttributes("SendMessage", sendRequest({ message: message({ role: Role.ROLE_AGENT, parts: [message().parts[0]] }) }));
  assert.equal(agent.role, "agent");
  assert.equal(agent["parts.number"], 1);
  assert.equal(agent.extensions, "https://example.test/ext/task-t");

  const withoutMessage = requestAttributes("SendMessage", { tenant: "", message: undefined });
  assert.deepEqual(withoutMessage, {});
  const serialized = JSON.stringify(requestAttributes("SendMessage", sendRequest()));
  assert.ok(!serialized.includes("confidential prompt body"));
  assert.ok(!serialized.includes("bearer"));
});

test("stream event attributes map status, artifact, message and task snapshots", () => {
  const status = eventAttributes("SendStreamingMessage", statusEvent(TaskState.TASK_STATE_WORKING));
  assert.deepEqual(status, {
    "operation.name": "SendStreamingMessage",
    "streaming-event": "TaskStatusUpdateEvent",
    "task_id": "t1",
    "context_id": "c1",
    "task.status.state": "working",
  });
  assert.equal(
    eventAttributes("SendStreamingMessage", statusEvent(TaskState.TASK_STATE_INPUT_REQUIRED))["task.status.state"],
    "input_required",
  );
  assert.equal(
    eventAttributes("SendStreamingMessage", statusEvent(TaskState.TASK_STATE_AUTH_REQUIRED))["task.status.state"],
    "auth_required",
  );
  assert.equal(
    eventAttributes("SendStreamingMessage", statusEvent(TaskState.TASK_STATE_CANCELED))["task.status.state"],
    "canceled",
  );
  assert.equal(
    eventAttributes("SendStreamingMessage", statusEvent(TaskState.TASK_STATE_UNSPECIFIED))["task.status.state"],
    undefined,
  );

  const artifact = eventAttributes("SendStreamingMessage", artifactEvent());
  assert.deepEqual(artifact, {
    "operation.name": "SendStreamingMessage",
    "streaming-event": "TaskArtifactUpdateEvent",
    "task_id": "t1",
    "context_id": "c1",
    "artifact.name": "report",
    "parts.number": 2,
    "artifact.append": true,
    "artifact.last_chunk": false,
  });
  const noArtifact = eventAttributes(
    "SendStreamingMessage",
    artifactEvent({ artifact: undefined, append: undefined, lastChunk: undefined }),
  );
  assert.deepEqual(noArtifact, {
    "operation.name": "SendStreamingMessage",
    "streaming-event": "TaskArtifactUpdateEvent",
    "task_id": "t1",
    "context_id": "c1",
  });
  assert.ok(!JSON.stringify(artifact).includes("chunk one"));

  const messageAttrs = eventAttributes("SendStreamingMessage", messageEvent());
  assert.deepEqual(messageAttrs, {
    "operation.name": "SendStreamingMessage",
    "streaming-event": "Message",
    "task_id": "t1",
    "context_id": "c1",
    "message_id": "m-agent",
    "role": "agent",
    "parts.number": 2,
  });
  assert.ok(!JSON.stringify(messageAttrs).includes("confidential prompt body"));

  const snapshot = eventAttributes("SubscribeToTask", taskSnapshotEvent());
  assert.equal(snapshot["streaming-event"], "Task");
  assert.equal(snapshot["task_id"], "t1");
  assert.equal(snapshot["context_id"], "c1");
  assert.equal(snapshot["task.status.state"], "working");

  const messageUpdate = eventAttributes("SendStreamingMessage", {
    payload: {
      $case: "messageUpdate",
      value: { taskId: "t1", contextId: "c1", message: message({ messageId: "m2", role: Role.ROLE_USER }) },
    },
  });
  assert.equal(messageUpdate["streaming-event"], "TaskMessageUpdateEvent");
  assert.equal(messageUpdate["message_id"], "m2");
  assert.equal(messageUpdate["role"], "user");

  const streamError = eventAttributes("SendStreamingMessage", {
    payload: { $case: "error", value: { taskId: "t1", code: "INVALID_ARGUMENT", message: "secret detail" } },
  });
  assert.deepEqual(streamError, {
    "operation.name": "SendStreamingMessage",
    "streaming-event": "StreamError",
    "task_id": "t1",
  });
});

test("event mapping ignores unknown payload kinds and malformed events", () => {
  for (const event of [
    undefined,
    "text",
    {},
    { payload: { $case: "futureKind", value: { taskId: "t1" } } },
    { payload: { $case: "statusUpdate", value: "broken" } },
  ]) {
    const attributes = eventAttributes("SendStreamingMessage", event);
    assert.deepEqual(attributes, { "operation.name": "SendStreamingMessage" });
  }
  for (const attributes of [
    eventAttributes("SendStreamingMessage", statusEvent(TaskState.TASK_STATE_WORKING)),
    eventAttributes("SendStreamingMessage", artifactEvent()),
    eventAttributes("SendStreamingMessage", messageEvent()),
    eventAttributes("SubscribeToTask", taskSnapshotEvent()),
  ]) {
    for (const key of Object.keys(attributes)) {
      assert.equal(A2A_STREAM_EVENT_ATTRIBUTES.has(key), true, key);
    }
  }
  assert.equal(A2A_SPAN_ATTRIBUTES.has("streaming-event"), false);
  assert.equal(A2A_STREAM_EVENT_ATTRIBUTES.has("streaming-event"), true);
  assert.equal(A2A_SPAN_ATTRIBUTES.has("task.status.state"), false);
  assert.equal(A2A_SPAN_ATTRIBUTES.has("gen_ai.system"), false);
  assert.equal(A2A_SPAN_ATTRIBUTES.has("gen_ai.agent.name"), false);
  assert.equal(A2A_SPAN_ATTRIBUTES.has("gen_ai.response.model"), false);
  assert.equal(A2A_SPAN_ATTRIBUTES.has("extension.name"), false);
});

test("provider attributes are validated against the core catalog and extension definitions", () => {
  assert.equal(providerAttributes("GetTask", undefined), undefined);
  assert.equal(providerAttributes("GetTask", null), undefined);
  assert.equal(providerAttributes("GetTask", []), undefined);
  assert.equal(providerAttributes("GetTask", "text"), undefined);
  assert.deepEqual(providerAttributes("GetTask", { transport: "jsonrpc", "parts.number": 1, ignored: undefined }), {
    transport: "jsonrpc",
    "parts.number": 1,
  });
  for (const invalid of [
    { "unknown.attribute": "x" },
    { "task.type": "diagnosis" }, // extension attribute without extension.name
    { "extension.name": "task-t", "task.type": "diagnosis" }, // extension not allowed on GetTask
    { "extension.name": "task-t", "task.type": "diagnosis", "task.secret": "x" },
    { "extension.name": "task-t", "task.type": "diagnosis", "negotiation.id": "n1" }, // wrong extension field
  ]) {
    assert.equal(providerAttributes("GetTask", invalid), undefined, JSON.stringify(invalid));
  }

  const taskT = { "extension.name": "task-t", "task.type": "diagnosis", "task.object": "patient-1", "task.status": "completed" };
  assert.deepEqual(providerAttributes("SendMessage", taskT), taskT);
  assert.deepEqual(providerAttributes("SendStreamingMessage", taskT), taskT);
  assert.equal(providerAttributes("SendMessage", { "extension.name": "task-t" }), undefined);
  assert.deepEqual(providerAttributes("SendMessage", { "extension.name": "task-t", "task.type": "   " }), {
    "extension.name": "task-t",
    "task.type": "   ",
  });
  assert.deepEqual(providerAttributes("SendMessage", { "extension.name": "TASK-T", "task.type": "diagnosis" }), {
    "extension.name": "TASK-T",
    "task.type": "diagnosis",
  });
  assert.equal(providerAttributes("SendMessage", { "extension.name": "unknown-t", "task.type": "x" }), undefined);
  assert.equal(providerAttributes("SendMessage", { "extension.name": 7, "task.type": "x" }), undefined);

  const negotiation = { "extension.name": "negotiation-t", "negotiation.id": "n1", "negotiation.round": 2 };
  assert.deepEqual(providerAttributes("SendMessage", negotiation), negotiation);
  assert.deepEqual(
    providerAttributes("SendMessage", { "extension.name": "notification-t", "notification.topic": "task" }),
    { "extension.name": "notification-t", "notification.topic": "task" },
  );
  assert.deepEqual(
    providerAttributes("SendMessage", { "extension.name": "authorization-t", "authorization.stage": "execute" }),
    { "extension.name": "authorization-t", "authorization.stage": "execute" },
  );
  assert.equal(
    providerAttributes("SendMessage", { "extension.name": "notification-t", "notification.topic": "task", "task.type": "x" }),
    undefined,
  );

  const provided = providerAttributes("SendStreamingMessage", { ...taskT, "protocol.version": "1.0" });
  assert.deepEqual(providerEventAttributes("SendStreamingMessage", provided), {
    "extension.name": "task-t",
    "protocol.version": "1.0",
  });
  assert.deepEqual(providerEventAttributes("SubscribeToTask", provided), { "protocol.version": "1.0" });
  assert.deepEqual(providerEventAttributes("GetTask", { transport: "jsonrpc", "streaming-event": "Message" }), {
    transport: "jsonrpc",
    "streaming-event": "Message",
  });
  assert.deepEqual(providerEventAttributes("GetTask", { transport: "jsonrpc", "task.secret": "dropped" }), {
    transport: "jsonrpc",
  });
});

test("server trace headers are normalised case-insensitively and other headers are ignored", () => {
  assert.deepEqual(
    normalizeTraceHeaders({
      Traceparent: "00-abc-def-01",
      tracestate: "vendor=value",
      Authorization: "Bearer secret",
      cookie: "sid=secret",
      "x-request-id": "r1",
    }),
    { traceparent: "00-abc-def-01", tracestate: "vendor=value" },
  );
  assert.deepEqual(normalizeTraceHeaders({ TRACEPARENT: ["00-abc-def-01"] }), { traceparent: "00-abc-def-01" });
  assert.deepEqual(normalizeTraceHeaders({ traceparent: [1, "00-abc-def-01"] }), { traceparent: "00-abc-def-01" });
  assert.deepEqual(normalizeTraceHeaders({ traceparent: 42, tracestate: null }), {});
  assert.deepEqual(normalizeTraceHeaders(undefined), {});
  assert.deepEqual(normalizeTraceHeaders("not headers"), {});
});

test("wrappers expose protocol metadata and delegate factory and extended-card calls", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const card = agentCard();
  let captured;
  const transport = {
    protocolName: "CustomTransport",
    protocolVersion: "1.0",
    async getExtendedAgentCard(params, options) {
      captured = { params, options };
      return card;
    },
  };
  const observedTransport = new OpenanA2ATransport(transport, h.observe);
  assert.ok(observedTransport instanceof OpenanA2ATransport);
  assert.equal(observedTransport.protocolName, "CustomTransport");
  assert.equal(observedTransport.protocolVersion, "1.0");
  const options = { serviceParameters: { "x-custom": "kept" }, context: { keep: true } };
  const serviceParameters = options.serviceParameters;
  const params = { tenant: "" };
  assert.equal(await observedTransport.getExtendedAgentCard(params, options), card);
  assert.equal(captured.params, params);
  assert.notEqual(captured.options, options);
  assert.notEqual(captured.options.serviceParameters, serviceParameters);
  assert.equal(captured.options.context, options.context);
  assert.equal(captured.options.serviceParameters["x-custom"], "kept");
  assert.match(captured.options.serviceParameters.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  assert.deepEqual(options.serviceParameters, { "x-custom": "kept" });
  const [span] = h.spans();
  assert.equal(span.name, "GetExtendedAgentCard");

  let created;
  const factory = {
    protocolName: "CustomFactory",
    async create(url, agentCard) {
      created = { url, agentCard };
      return transport;
    },
  };
  const observedFactory = observeA2ATransportFactory(factory, h.observe);
  assert.equal(observedFactory.protocolName, "CustomFactory");
  const createdTransport = await observedFactory.create("https://agent.example/a2a", card);
  assert.ok(createdTransport instanceof OpenanA2ATransport);
  assert.equal(createdTransport.protocolName, "CustomTransport");
  assert.deepEqual(created, { url: "https://agent.example/a2a", agentCard: card });

  const serverCalls = [];
  const baseHandler = {
    async getAgentCard() {
      serverCalls.push("getAgentCard");
      return card;
    },
    async getAuthenticatedExtendedAgentCard(requestParams, context) {
      serverCalls.push(["getAuthenticatedExtendedAgentCard", requestParams, context]);
      return card;
    },
  };
  const observedHandler = new OpenanA2ARequestHandler(baseHandler, h.observe);
  const serverContext = new ServerCallContext();
  assert.equal(await observedHandler.getAgentCard(), card);
  assert.equal(await observedHandler.getAuthenticatedExtendedAgentCard({ tenant: "" }, serverContext), card);
  assert.deepEqual(serverCalls, [
    "getAgentCard",
    ["getAuthenticatedExtendedAgentCard", { tenant: "" }, serverContext],
  ]);
  assert.equal(h.spans().length, 1);
});

test("a disabled SDK leaves wrapped requests untouched and produces no records", async (t) => {
  const h = createHarness({ enabled: false });
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const transport = fakeTransport();
  const observedTransport = observeA2ATransport(transport, h.observe);
  const options = { serviceParameters: { "x-custom": "kept" } };
  const result = await observedTransport.getTask({ id: "t1", tenant: "" }, options);
  assert.equal(result.id, "t1");
  assert.equal(transport.calls[0].options, options);
  assert.equal(transport.calls[0].options.serviceParameters, options.serviceParameters);
  assert.deepEqual(options.serviceParameters, { "x-custom": "kept" });
  assert.equal(h.spans().length, 0);
  assert.equal((await h.metrics()).length, 0);
  assert.deepEqual(warnings.messages, []);

  let called = false;
  const observedHandler = observeA2ARequestHandler(
    {
      async getTask() {
        called = true;
        return task();
      },
    },
    h.observe,
  );
  assert.equal((await observedHandler.getTask({ id: "t1", tenant: "" }, new ServerCallContext())).id, "t1");
  assert.equal(called, true);
  assert.equal(h.spans().length, 0);
  assert.equal((await h.metrics()).length, 0);
});
