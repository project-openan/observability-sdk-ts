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

import assert from "node:assert/strict";
import test from "node:test";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { captureWarnings, createHarness, ensureContextManager } from "./helpers.mjs";

const TASK = { "extension.name": "task-t", "task.type": "diagnosis" };

test("A2A spans convert attributes and reject invalid names, kinds, and aliases", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const o = h.observe;

  const span = o.trace("SendMessage", "CLIENT", {
    "operation.name": "SendMessage",
    "task_id": "task-1",
    "parts.number": 2,
    "role": "AGENT",
    "gen_ai.agent.a2at.extension.name": "TASK-T",
    "gen_ai.agent.a2at.task.type": "diagnosis",
    "request": "https://user:pass@example.com/path?token=abc",
    "response": "redacted summary",
  });
  assert.equal(span.valid, true);
  span.end();

  o.trace("SendMessage", "CLIENT", { "gen_ai.system": "a2a" }).end();
  o.trace("SendMessage", "CLIENT", { "gen_ai.agent.a2at.task_id": "x" }).end();
  o.trace("SendMessage", "CLIENT", { "parts.number": -1 }).end();
  o.trace("SendMessage", "CLIENT", { "parts.number": "2" }).end();
  o.trace("SendMessage", "CLIENT", { "operation.name": "SendMessage", "gen_ai.agent.a2a.operation.name": "SendMessage" }).end();
  o.trace("SendMessage", "CLIENT", { "extension.name": "task-t", "task.type": " " }).end();
  o.trace("SendMessage", "CLIENT", { "extension.name": "task-t" }).end();
  o.trace("SendMessage", "CLIENT", { "extension.name": "unknown" }).end();
  o.trace("SendMessage", "CLIENT", { "extension.name": "task-t", "task.type": "x", "negotiation.id": "x" }).end();
  o.trace("GetTask", "CLIENT", { "extension.name": "negotiation-t" }).end();
  o.trace("SendMessage", "INTERNAL", TASK).end();
  o.trace("unknown", "INTERNAL", {}).end();
  o.trace("SendMessage", "CLIENT", { "secret-unknown-key": "private-value" }).end();
  o.trace("SendMessage", "SERVER", { "extension.name": "task-t", "task.type": "x", "task.status": "failed" }).end();

  const spans = h.spans();
  assert.equal(spans.length, 2);
  const message = spans[0];
  assert.equal(message.name, "SendMessage");
  assert.equal(message.kind, SpanKind.CLIENT);
  assert.equal(message.attributes["gen_ai.agent.a2a.operation.name"], "SendMessage");
  assert.equal(message.attributes["gen_ai.agent.a2a.task_id"], "task-1");
  assert.equal(message.attributes["gen_ai.agent.a2a.parts.number"], 2);
  assert.equal(message.attributes["gen_ai.agent.a2a.role"], "AGENT");
  assert.equal(message.attributes["gen_ai.agent.a2at.extension.name"], "task-t");
  assert.equal(message.attributes["gen_ai.agent.a2at.task.type"], "diagnosis");
  assert.equal(message.attributes["gen_ai.agent.a2a.request"], "https://user:pass@example.com/path?token=abc");
  assert.equal(message.attributes["gen_ai.agent.a2a.response"], "redacted summary");
  assert.equal(spans[1].attributes["gen_ai.agent.a2at.task.status"], "failed");

  const text = warnings.messages.join("\n");
  assert.match(text, /reason=INVALID_ATTRIBUTE/);
  assert.match(text, /reason=INVALID_TYPE/);
  assert.match(text, /reason=INVALID_VALUE/);
  assert.match(text, /reason=MISSING_REQUIRED_ATTRIBUTE/);
  assert.match(text, /reason=INVALID_EXTENSION/);
  assert.match(text, /reason=INVALID_KIND/);
  assert.match(text, /reason=UNKNOWN_SIGNAL name="unknown"/);
  // Diagnostics name the rejected attribute but never echo attribute values.
  assert.match(text, /reason=INVALID_ATTRIBUTE attribute="secret-unknown-key"/);
  assert.match(text, /reason=MISSING_REQUIRED_ATTRIBUTE attribute="gen_ai\.agent\.a2at\.task\.type"/);
  assert.equal(text.includes("private-value"), false);
  assert.equal(text.includes("user:pass"), false);
});

test("stream and subscription event spans are ordinary children, never root links", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const o = h.observe;

  const entry = o.trace("SendStreamingMessage", "SERVER", {
    "transport": "jsonrpc",
    "protocol.version": "0.3",
    "gen_ai.response.model": "model-1",
    "usage.input_tokens": 12,
    "usage.output_tokens": 8,
  });
  const event = o.trace("SendStreamingMessage-event", "SERVER", {
    "streaming-event": "status update",
    "task.status.state": "working",
    "artifact.name": "report",
    "artifact.append": true,
    "artifact.last_chunk": false,
  }, entry);
  const end = o.trace("SendStreamingMessage-end", "SERVER", { "error.type": "timeout" }, entry);
  const subscription = o.trace("SubscribeToTask", "SERVER", {});
  const subscribeEvent = o.trace("SubscribeToTask-event", "SERVER", { "streaming-event": "status update", "task.status.state": "completed" }, subscription);
  const subscribeEnd = o.trace("SubscribeToTask-end", "SERVER", {}, subscription);
  const push = o.trace("SendPushNotification", "CLIENT", { "push_notification.event_kind": "status" });
  subscribeEnd.end();
  subscribeEvent.end();
  subscription.end();
  push.end();
  end.end();
  event.end();
  entry.end();

  const spans = h.spans();
  assert.equal(spans.length, 7);
  const byName = new Map(spans.map((span) => [span.name, span]));
  const entrySpan = byName.get("SendStreamingMessage");
  for (const name of ["SendStreamingMessage-event", "SendStreamingMessage-end"]) {
    const child = byName.get(name);
    assert.equal(child.parentSpanContext.spanId, entrySpan.spanContext().spanId, name);
    assert.equal(child.parentSpanContext.traceId, entrySpan.spanContext().traceId, name);
    assert.equal(child.links.length, 0, name);
  }
  const subSpan = byName.get("SubscribeToTask");
  for (const name of ["SubscribeToTask-event", "SubscribeToTask-end"]) {
    const child = byName.get(name);
    assert.equal(child.parentSpanContext.spanId, subSpan.spanContext().spanId, name);
    assert.equal(child.links.length, 0, name);
  }
  const eventSpan = byName.get("SendStreamingMessage-event");
  assert.equal(eventSpan.attributes["gen_ai.agent.a2a.streaming-event"], "status update");
  assert.equal(eventSpan.attributes["gen_ai.agent.a2a.task.status.state"], "working");
  assert.equal(eventSpan.attributes["gen_ai.agent.a2at.artifact.append"], true);
  assert.equal(eventSpan.attributes["gen_ai.agent.a2at.artifact.last_chunk"], false);
  assert.equal(byName.get("SendStreamingMessage-end").attributes["error.type"], "timeout");
  assert.equal(byName.get("SendPushNotification").attributes["gen_ai.agent.a2a.push_notification.event_kind"], "status");
});

test("current context and absence of context decide the parent of event spans", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const o = h.observe;

  const workflow = o.trace("workflow", "INTERNAL", {
    "workflow.id": "wf-1",
    "workflow.type": "diagnosis",
    "workflow.status": "running",
  });
  let child;
  workflow.makeCurrent(() => {
    child = o.trace("SendStreamingMessage-event", "SERVER", { "streaming-event": "status update" });
  });
  child.end();
  workflow.end();
  const rootEvent = o.trace("SubscribeToTask-event", "CLIENT", {});
  rootEvent.end();

  const spans = h.spans();
  const eventSpan = spans.find((span) => span.name === "SendStreamingMessage-event");
  const workflowSpan = spans.find((span) => span.name === "workflow");
  assert.equal(eventSpan.parentSpanContext.spanId, workflowSpan.spanContext().spanId);
  assert.equal(eventSpan.links.length, 0);
  const rootSpan = spans.find((span) => span.name === "SubscribeToTask-event");
  assert.equal(rootSpan.parentSpanContext, undefined);
});

test("extension selection follows Java rules for messages, events, push, and subscriptions", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const o = h.observe;

  const merged = o.trace("SendStreamingMessage", "CLIENT", { ...TASK, "task.object": "line", "response": "ok" });
  merged.end();
  const allowedEventAttributes = {
    "SendStreamingMessage-event": { "gen_ai.agent.a2a.streaming-event": "status update" },
    "SendStreamingMessage-end": { "error.type": "timeout" },
    "SendPushNotification": { "gen_ai.agent.a2a.push_notification.event_kind": "status" },
  };
  for (const name of Object.keys(allowedEventAttributes)) {
    const kind = name === "SendPushNotification" ? "CLIENT" : "SERVER";
    const ok = o.trace(name, kind, { "extension.name": "task-t", ...allowedEventAttributes[name] });
    assert.equal(ok.valid, true, name);
    ok.end();
    const rejected = o.trace(name, kind, { "extension.name": "task-t", "task.type": "diagnosis" });
    assert.equal(rejected.valid, false, name);
    rejected.end();
  }
  const rejectedSubscriptionEvent = o.trace("SubscribeToTask-event", "SERVER", { "extension.name": "task-t" });
  assert.equal(rejectedSubscriptionEvent.valid, false);
  const rejectedSubscriptionEnd = o.trace("SubscribeToTask-end", "SERVER", { "extension.name": "task-t" });
  assert.equal(rejectedSubscriptionEnd.valid, false);
  const rejectedSubscription = o.trace("SubscribeToTask", "SERVER", { "extension.name": "task-t" });
  assert.equal(rejectedSubscription.valid, false);
  rejectedSubscriptionEvent.end();
  rejectedSubscriptionEnd.end();
  rejectedSubscription.end();

  const spans = h.spans();
  assert.equal(spans.length, 4);
  const mergedSpan = spans.find((span) => span.name === "SendStreamingMessage");
  assert.equal(mergedSpan.attributes["gen_ai.agent.a2at.task.object"], "line");
  assert.equal(mergedSpan.attributes["gen_ai.agent.a2at.extension.name"], "task-t");
  for (const span of spans.slice(1)) {
    assert.equal(span.attributes["gen_ai.agent.a2at.extension.name"], "task-t", span.name);
    assert.equal(span.attributes["gen_ai.agent.a2at.task.type"], undefined, span.name);
    for (const [key, value] of Object.entries(allowedEventAttributes[span.name])) {
      assert.equal(span.attributes[key], value, span.name);
    }
  }
});

test("span kinds, client-only names, and named workflow/agent spans are enforced", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const o = h.observe;

  const methods = ["SendMessage", "SendStreamingMessage", "GetTask", "CancelTask", "ListTasks", "SubscribeToTask",
    "CreateTaskPushNotificationConfig", "GetTaskPushNotificationConfig", "ListTaskPushNotificationConfigs",
    "DeleteTaskPushNotificationConfig"];
  for (const method of methods) {
    o.trace(method, "CLIENT", {}).end();
    o.trace(method, "SERVER", {}).end();
  }
  for (const method of ["SendStreamingMessage-event", "SendStreamingMessage-end", "SubscribeToTask-event", "SubscribeToTask-end"]) {
    o.trace(method, "CLIENT", {}).end();
    o.trace(method, "SERVER", {}).end();
  }
  for (const method of ["GetExtendedAgentCard", "SendPushNotification"]) {
    o.trace(method, "CLIENT", {}).end();
    o.trace(method, "SERVER", {}).end();
  }
  o.trace("agent/get", "CLIENT", {}).end();
  assert.equal(h.spans().length, 30);

  const workflow = o.trace("workflow", "INTERNAL", {
    "workflow.id": "wf-1",
    "workflow.type": "diagnosis",
    "workflow.status": "running",
    "workflow.automated": true,
  });
  const step = o.trace("step.collect", "INTERNAL", {
    "workflow.step.name": "collect",
    "workflow.step.id": "step-1",
    "workflow.step.status": "active",
    "workflow.step.automated": false,
  }, workflow);
  const substep = o.trace("substep.analyze", "INTERNAL", {
    "gen_ai.agent.name": "diagnosis-agent",
    "substep.name": "analyze",
    "substep.status": "running",
    "substep.automated": false,
  }, step);
  substep.end();
  step.end();
  workflow.end();
  assert.equal(h.spans().length, 33);

  o.trace("workflow", "CLIENT", { "workflow.id": "wf-1", "workflow.type": "x", "workflow.status": "running" }).end();
  o.trace("workflow", "INTERNAL", { "workflow.id": "wf-1", "workflow.type": "x" }).end();
  o.trace("workflow", "INTERNAL", { "workflow.id": "wf-1", "workflow.type": "x", "workflow.status": "running", "workflow.automated": "true" }).end();
  o.trace("step.", "INTERNAL", { "workflow.step.name": "s", "workflow.step.id": "s-1", "workflow.step.status": "active" }).end();
  o.trace("substep.analyze", "INTERNAL", { "gen_ai.agent.name": "a", "substep.name": "analyze", "substep.status": "active", "workflow.id": "wrong" }).end();
  o.trace("substep.analyze", "CLIENT", { "gen_ai.agent.name": "a", "substep.name": "analyze", "substep.status": "active" }).end();
  o.trace("unconfigured", "INTERNAL", {}).end();
  assert.equal(h.spans().length, 33);
  const names = h.spans().map((span) => span.name);
  assert.ok(names.includes("workflow"));
  assert.ok(names.includes("step.collect"));
  assert.ok(names.includes("substep.analyze"));
});

test("span.attributes updates atomically and terminal fields can be changed", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const o = h.observe;
  const span = o.trace("SendMessage", "SERVER", TASK);
  span.attributes({ "task.object": "before", "task.status": "running" });
  span.attributes({ "task.object": "after", "negotiation.id": "invalid" });
  span.attributes({ "extension.name": "negotiation-t" });
  span.attributes({ "task.object": "after", "task.status": "failed" });
  span.attributes({ "request": 123 });
  span.end();
  span.attributes({ "task.object": "ignored-after-end" });
  span.end();
  const spans = h.spans();
  assert.equal(spans.length, 1);
  assert.equal(spans[0].attributes["gen_ai.agent.a2at.task.object"], "after");
  assert.equal(spans[0].attributes["gen_ai.agent.a2at.task.status"], "failed");
  assert.equal(spans[0].attributes["gen_ai.agent.a2at.extension.name"], "task-t");
  assert.equal(spans[0].attributes["gen_ai.agent.a2at.negotiation.id"], undefined);
  assert.equal(spans[0].attributes["gen_ai.agent.a2a.request"], undefined);
});

test("error() marks failure and error(Error) adds only a cleaned exception event", async (t) => {
  ensureContextManager();
  const h = createHarness({ redactSensitiveData: true });
  t.after(() => h.close());
  const o = h.observe;

  const plain = o.trace("SendMessage", "CLIENT", {});
  plain.error();
  plain.end();
  const withError = o.trace("SendMessage", "CLIENT", {});
  withError.error(new IllegalStateError("password=synthetic-secret"));
  withError.end();
  const withSecret = createHarness({ redactSensitiveData: false });
  t.after(() => withSecret.close());
  const raw = withSecret.observe.trace("SendMessage", "CLIENT", {});
  raw.error(new Error("password=synthetic-secret"));
  raw.end();

  const [plainSpan, errorSpan] = h.spans();
  assert.equal(plainSpan.status.code, SpanStatusCode.ERROR);
  assert.equal(plainSpan.events.length, 0);
  assert.equal(errorSpan.status.code, SpanStatusCode.ERROR);
  assert.equal(errorSpan.events.length, 1);
  assert.equal(errorSpan.events[0].name, "exception");
  assert.deepEqual(Object.keys(errorSpan.events[0].attributes).sort(), ["exception.message", "exception.type"]);
  assert.equal(errorSpan.events[0].attributes["exception.type"], "IllegalStateError");
  assert.equal(errorSpan.events[0].attributes["exception.message"].includes("synthetic-secret"), false);
  assert.equal(errorSpan.events[0].attributes["exception.stacktrace"], undefined);
  const rawSpan = withSecret.spans()[0];
  assert.equal(rawSpan.events[0].attributes["exception.message"], "password=synthetic-secret");
  assert.equal(rawSpan.events[0].attributes["exception.stacktrace"], undefined);
  assert.throws(() => errorSpan.error(null), TypeError);
});

test("disabled facade returns no-op handles that follow the active context", async (t) => {
  ensureContextManager();
  const h = createHarness({ enabled: false });
  t.after(() => h.close());
  const o = h.observe;
  assert.equal(o.isEnabled(), false);
  const handle = o.trace("SendMessage", "CLIENT", TASK);
  assert.equal(handle.valid, false);
  assert.equal(handle.spanContextInfo, undefined);
  const external = h.tracerProvider.getTracer("external").startSpan("workflow");
  context.with(trace.setSpan(context.active(), external), () => {
    assert.equal(trace.getSpan(handle.context), external);
    handle.makeCurrent(() => {
      assert.equal(trace.getSpan(context.active()), external);
    });
  });
  external.end();
  handle.ok();
  handle.error();
  handle.error(new Error("ignored"));
  handle.attributes({ "not.valid": "value" });
  handle.close();
  handle.end();
  o.metric("task.count", 1, { "task.type": "diagnosis" });
  o.log("message", "INFO", "body", TASK);
  o.logRecord("INFO", "body", {});
  assert.equal(h.spans().length, 1);
  assert.equal(h.logs().length, 0);
  assert.equal((await h.metrics()).length, 0);

  h.state.enabled = true;
  assert.equal(o.isEnabled(), true);
  const enabled = o.trace("SendMessage", "CLIENT", TASK);
  assert.equal(enabled.valid, true);
  enabled.end();
  assert.equal(h.spans().length, 2);
});

test("enrichA2ASpan and borrowA2ASpan do not own the external span lifecycle", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const o = h.observe;
  const external = h.tracerProvider.getTracer("official-a2a").startSpan("SendMessage");

  assert.equal(o.enrichA2ASpan(external, "SendMessage", {
    "extension.name": "notification-t",
    "notification.topic": "complaint.update",
    "request": "payload",
  }), true);
  assert.equal(external.isRecording(), true);
  assert.equal(h.spans().length, 0);
  assert.equal(o.enrichA2ASpan(external, "unknown", {}), false);
  assert.equal(o.enrichA2ASpan(external, "SendMessage", { "extension.name": "unknown" }), false);
  assert.equal(o.enrichA2ASpan(external, "SendStreamingMessage-event", { "extension.name": "task-t", "task.type": "diagnosis" }), false);
  assert.equal(o.enrichA2ASpan(external, "SendStreamingMessage-event", { "extension.name": "task-t", "streaming-event": "status update" }), true);
  assert.equal(o.enrichA2ASpan(external, "SendMessage", { "extension.name": "task-t" }), true);

  const borrowed = o.borrowA2ASpan(external, "SendMessage", { "extension.name": "task-t" });
  assert.ok(borrowed);
  assert.equal(borrowed.valid, true);
  assert.equal(trace.getSpan(borrowed.context), external);
  borrowed.attributes({ "task.type": "diagnosis", "task.object": "router" });
  borrowed.close();
  borrowed.end();
  assert.equal(external.isRecording(), true);
  assert.equal(h.spans().length, 0);
  assert.equal(o.borrowA2ASpan(external, "SendMessage", { "extension.name": "unknown" }), undefined);
  external.end();
  assert.equal(o.enrichA2ASpan(external, "SendMessage", {}), false);
  assert.equal(o.borrowA2ASpan(external, "SendMessage", {}), undefined);
  assert.equal(h.spans().length, 1);
  const attributes = h.spans()[0].attributes;
  assert.equal(attributes["gen_ai.agent.a2at.notification.topic"], "complaint.update");
  assert.equal(attributes["gen_ai.agent.a2a.request"], "payload");
  assert.equal(attributes["gen_ai.agent.a2at.extension.name"], "task-t");
  assert.equal(attributes["gen_ai.agent.a2at.task.type"], "diagnosis");
  assert.equal(attributes["gen_ai.agent.a2at.task.object"], "router");
  assert.equal(attributes["gen_ai.agent.a2a.streaming-event"], "status update");
});

test("enrich and borrow omit payloads when capture is disabled", async (t) => {
  ensureContextManager();
  const h = createHarness({ captureA2aPayloads: false });
  t.after(() => h.close());
  const o = h.observe;
  const external = h.tracerProvider.getTracer("external").startSpan("SendMessage");
  assert.equal(o.enrichA2ASpan(external, "SendMessage", { "request": "request-secret", "response": "response-secret" }), true);
  const borrowed = o.borrowA2ASpan(external, "SendMessage", {});
  assert.ok(borrowed);
  borrowed.attributes({ "response": "another-secret", "task_id": "task-1" });
  external.end();
  const attributes = h.spans()[0].attributes;
  assert.equal(attributes["gen_ai.agent.a2a.request"], undefined);
  assert.equal(attributes["gen_ai.agent.a2a.response"], undefined);
  assert.equal(attributes["gen_ai.agent.a2a.task_id"], "task-1");
});

class IllegalStateError extends Error {}
