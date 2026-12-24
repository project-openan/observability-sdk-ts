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
import { context, SeverityNumber, TraceFlags, trace } from "@opentelemetry/api";
import { createLogBridge, LogSeverity, OpenanLogBridge } from "../dist/index.js";
import { captureWarnings, createHarness, ensureContextManager } from "./helpers.mjs";

const WORKFLOW = {
  "workflow.id": "wf-1",
  "workflow.type": "diagnosis",
  "workflow.status": "running",
};

const WORKFLOW_EXPORTED = {
  "gen_ai.agent.a2at.workflow.id": "wf-1",
  "gen_ai.agent.a2at.workflow.type": "diagnosis",
  "gen_ai.agent.a2at.workflow.status": "running",
};

const REMOTE_TRACE_ID = "0af7651916cd43dd8448eb211c80319c";
const REMOTE_SPAN_ID = "b7ad6b7169203331";
const REMOTE_ATTRS = { ...WORKFLOW, traceId: REMOTE_TRACE_ID, spanId: REMOTE_SPAN_ID };

const SEVERITY_NUMBERS = {
  TRACE: SeverityNumber.TRACE,
  DEBUG: SeverityNumber.DEBUG,
  INFO: SeverityNumber.INFO,
  WARN: SeverityNumber.WARN,
  ERROR: SeverityNumber.ERROR,
  FATAL: SeverityNumber.FATAL,
};

function recordTimeMs(record) {
  return record.hrTime[0] * 1000 + Math.floor(record.hrTime[1] / 1e6);
}

function startWorkflowSpan(h) {
  return h.observe.trace("workflow", "INTERNAL", WORKFLOW);
}

function assertRemoteSpan(record, traceId = REMOTE_TRACE_ID, spanId = REMOTE_SPAN_ID) {
  assert.ok(record.spanContext, "record carries a span context");
  assert.equal(record.spanContext.traceId, traceId);
  assert.equal(record.spanContext.spanId, spanId);
  assert.equal(record.spanContext.isRemote, true);
  assert.equal(record.spanContext.traceFlags, TraceFlags.SAMPLED);
}

test("OpenanLogBridge validates the facade and options", async (t) => {
  const h = createHarness();
  t.after(() => h.close());

  for (const observe of [
    undefined,
    null,
    {},
    "observe",
    42,
    { isEnabled() { return true; }, log() {} },
    { isEnabled() { return true; }, logRecord() {} },
    { log() {}, logRecord() {} },
  ]) {
    assert.throws(() => new OpenanLogBridge(observe, { eventName: "workflow" }), TypeError);
  }

  const invalidOptions = [
    undefined,
    null,
    [],
    "options",
    {},
    { eventName: "" },
    { eventName: "   " },
    { eventName: 42 },
    { eventName: null },
    { eventName: "workflow", general: "true" },
    { eventName: "workflow", general: 1 },
    { eventName: "workflow", general: null },
    { eventName: "workflow", marker: "" },
    { eventName: "workflow", marker: "   " },
    { eventName: "workflow", marker: 42 },
    { eventName: "workflow", marker: null },
    { eventName: "workflow", marker: {} },
  ];
  for (const options of invalidOptions) {
    assert.throws(() => new OpenanLogBridge(h.observe, options), TypeError);
  }

  const bridge = createLogBridge(h.observe, { eventName: "workflow", general: true, marker: "audit" });
  assert.ok(bridge instanceof OpenanLogBridge);
  assert.equal(bridge.emit({ severity: "info", body: "accepted", marker: "audit" }), true);
  assert.equal(h.logs().length, 1);
  assert.equal(h.logs()[0].eventName, "workflow");
});

test("marker filtering applies to emit and convenience methods", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "workflow", marker: "audit" });

  assert.equal(bridge.emit({ severity: "info", body: "no marker", attributes: WORKFLOW }), false);
  assert.equal(bridge.emit({ severity: "info", body: "other", attributes: WORKFLOW, marker: "security" }), false);
  assert.equal(bridge.emit({ severity: "info", body: "case", attributes: WORKFLOW, marker: "Audit" }), false);
  assert.equal(h.logs().length, 0);

  assert.equal(bridge.emit({ severity: "info", body: "accepted", attributes: WORKFLOW, marker: "audit" }), true);
  assert.equal(h.logs().length, 1);
  assert.equal(h.logs()[0].body, "accepted");

  // Convenience calls default to the configured marker, so they pass the filter.
  assert.equal(bridge.info("convenience", WORKFLOW), true);
  assert.equal(h.logs().length, 2);
  assert.equal(h.logs()[1].body, "convenience");

  // An explicit different marker is filtered out.
  assert.equal(bridge.warn("override", WORKFLOW, { marker: "security" }), false);
  assert.equal(h.logs().length, 2);

  // Without a configured marker every record is eligible, with or without a marker.
  const open = new OpenanLogBridge(h.observe, { eventName: "workflow" });
  assert.equal(open.emit({ severity: "info", body: "unmarked", attributes: WORKFLOW }), true);
  assert.equal(open.emit({ severity: "info", body: "marked", attributes: WORKFLOW, marker: "anything" }), true);
  assert.equal(open.debug("convenience unmarked", WORKFLOW), true);
  assert.equal(h.logs().length, 5);
});

test("structured mode exports the remote trace context and drops timestamp and exception", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "workflow" });

  const timestamp = new Date("2026-01-02T03:04:05.000Z");
  const exception = new Error("structured exception");
  const attributes = { ...REMOTE_ATTRS };
  const before = Date.now();
  assert.equal(
    bridge.emit({ severity: "info", body: "Task started", attributes, timestamp, exception }),
    true,
  );
  const after = Date.now();

  // The caller's attributes are copied, never mutated.
  assert.deepEqual(attributes, REMOTE_ATTRS);

  const [record] = h.logs();
  assert.equal(record.eventName, "workflow");
  assert.equal(record.severityText, "INFO");
  assert.equal(record.severityNumber, SeverityNumber.INFO);
  assert.equal(record.body, "Task started");
  assert.deepEqual(record.attributes, WORKFLOW_EXPORTED);
  assert.equal(Object.hasOwn(record.attributes, "traceId"), false);
  assert.equal(Object.hasOwn(record.attributes, "spanId"), false);
  assert.equal(record.attributes["exception.type"], undefined);
  assertRemoteSpan(record);
  // Structured logs do not carry the supplied timestamp or exception.
  assert.ok(recordTimeMs(record) >= before && recordTimeMs(record) <= after);
  assert.notEqual(recordTimeMs(record), timestamp.getTime());
});

test("structured mode uses the active context when no valid remote pair is present", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "workflow" });

  const span = startWorkflowSpan(h);
  assert.equal(
    context.with(span.context, () => bridge.info("inside span", WORKFLOW)),
    true,
  );
  assert.equal(context.with(span.context, () => bridge.info("explicit context", WORKFLOW, { context: span.context })), true);
  assert.equal(bridge.info("outside span", WORKFLOW), true);
  span.end();

  const logs = h.logs();
  assert.equal(logs.length, 3);
  assert.equal(logs[0].spanContext.traceId, span.spanContextInfo.traceId);
  assert.equal(logs[0].spanContext.spanId, span.spanContextInfo.spanId);
  assert.ok(!logs[0].spanContext.isRemote);
  assert.equal(logs[1].spanContext.traceId, span.spanContextInfo.traceId);
  assert.equal(logs[2].spanContext, undefined);
});

test("structured mode prefers a valid remote pair over the current span", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "workflow" });

  const span = startWorkflowSpan(h);
  context.with(span.context, () => {
    assert.equal(bridge.warn("remote wins", { ...WORKFLOW, traceId: REMOTE_TRACE_ID, spanId: REMOTE_SPAN_ID }), true);
  });
  span.end();

  const [record] = h.logs();
  assert.deepEqual(record.attributes, WORKFLOW_EXPORTED);
  assertRemoteSpan(record);
  assert.notEqual(record.spanContext.traceId, span.spanContextInfo.traceId);
});

test("structured mode delegates attribute validation and redaction to the SDK", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const warnings = captureWarnings();
  t.after(() => warnings.restore());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "workflow" });

  // Missing required structured attributes and disallowed keys are SDK-side
  // rejections: the bridge accepted the record, so it returns true, but the
  // SDK drops it and warns.
  assert.equal(bridge.emit({ severity: "info", body: "missing", attributes: { "workflow.id": "wf-1" } }), true);
  assert.equal(
    bridge.emit({ severity: "info", body: "unknown", attributes: { ...WORKFLOW, "custom.key": "value" } }),
    true,
  );
  assert.equal(h.logs().length, 0);
  assert.equal(warnings.messages.length, 2);
  assert.match(warnings.messages[0], /^Observation log rejected reason=MISSING_REQUIRED_ATTRIBUTE/);
  assert.match(warnings.messages[1], /^Observation log rejected reason=INVALID_ATTRIBUTE/);

  // traceId/spanId are removed before validation, so they never cause a
  // rejection in structured mode.
  assert.equal(bridge.info("valid", REMOTE_ATTRS), true);
  assert.equal(h.logs().length, 1);
  assert.equal(warnings.messages.length, 2);
});

test("general mode exports arbitrary attributes, timestamp, exception and remote fallback", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "task.completed", general: true });

  const timestamp = new Date("2026-01-02T03:04:05.000Z");
  const exception = new TypeError("task not found");
  const attributes = {
    "logger.name": "worker-1",
    "custom.count": 3,
    "custom.flag": true,
    "custom.items": ["a", "b"],
    traceId: REMOTE_TRACE_ID,
    spanId: REMOTE_SPAN_ID,
  };
  assert.equal(
    bridge.emit({ severity: "error", body: "Task failed", attributes, timestamp, exception }),
    true,
  );
  // The caller's attributes are copied, never mutated.
  assert.equal(attributes.traceId, REMOTE_TRACE_ID);
  assert.equal(attributes.spanId, REMOTE_SPAN_ID);

  const [record] = h.logs();
  assert.equal(record.eventName, "task.completed");
  assert.equal(record.severityText, "ERROR");
  assert.equal(record.severityNumber, SeverityNumber.ERROR);
  assert.equal(record.body, "Task failed");
  assert.equal(record.attributes["logger.name"], "worker-1");
  assert.equal(record.attributes["custom.count"], 3);
  assert.equal(record.attributes["custom.flag"], true);
  assert.deepEqual(record.attributes["custom.items"], ["a", "b"]);
  assert.equal(Object.hasOwn(record.attributes, "traceId"), false);
  assert.equal(Object.hasOwn(record.attributes, "spanId"), false);
  assert.equal(record.attributes["exception.type"], "TypeError");
  assert.equal(record.attributes["exception.message"], "TypeError: task not found");
  assert.equal(recordTimeMs(record), timestamp.getTime());
  assertRemoteSpan(record);

  // Without a timestamp the SDK records the current time.
  const before = Date.now();
  assert.equal(bridge.info("no timestamp"), true);
  const after = Date.now();
  assert.ok(recordTimeMs(h.logs()[1]) >= before && recordTimeMs(h.logs()[1]) <= after);
  assert.equal(h.logs()[1].spanContext, undefined);
  assert.equal(Object.hasOwn(h.logs()[1].attributes, "exception.type"), false);
});

test("general mode prefers a valid current span over the remote fallback", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "task.completed", general: true });

  const span = startWorkflowSpan(h);
  context.with(span.context, () => {
    assert.equal(bridge.warn("inside span", { ...WORKFLOW, traceId: REMOTE_TRACE_ID, spanId: REMOTE_SPAN_ID }), true);
  });
  // A valid span in an explicit record context also wins over the fallback.
  assert.equal(
    bridge.warn("explicit context", { traceId: REMOTE_TRACE_ID, spanId: REMOTE_SPAN_ID }, { context: span.context }),
    true,
  );
  span.end();
  // Outside any span the remote fallback is selected.
  assert.equal(bridge.warn("outside span", { traceId: REMOTE_TRACE_ID, spanId: REMOTE_SPAN_ID }), true);

  const logs = h.logs();
  assert.equal(logs.length, 3);
  for (const record of logs.slice(0, 2)) {
    assert.equal(record.spanContext.traceId, span.spanContextInfo.traceId);
    assert.equal(record.spanContext.spanId, span.spanContextInfo.spanId);
    assert.ok(!record.spanContext.isRemote);
    assert.equal(Object.hasOwn(record.attributes, "traceId"), false);
    assert.equal(Object.hasOwn(record.attributes, "spanId"), false);
  }
  assertRemoteSpan(logs[2]);
});

test("invalid traceId/spanId pairs are always removed and fall back to the current context", async (t) => {
  ensureContextManager();
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "workflow" });

  const invalidPairs = [
    { traceId: "0AF7651916CD43DD8448EB211C80319C", spanId: REMOTE_SPAN_ID },
    { traceId: "00000000000000000000000000000000", spanId: REMOTE_SPAN_ID },
    { traceId: "0af7651916cd43dd8448eb211c80319", spanId: REMOTE_SPAN_ID },
    { traceId: "0af7651916cd43dd8448eb211c80319c0", spanId: REMOTE_SPAN_ID },
    { traceId: "zaf7651916cd43dd8448eb211c80319c", spanId: REMOTE_SPAN_ID },
    { traceId: REMOTE_TRACE_ID, spanId: "0000000000000000" },
    { traceId: REMOTE_TRACE_ID, spanId: "b7ad6b716920333" },
    { traceId: REMOTE_TRACE_ID, spanId: "b7ad6b71692033310" },
    { traceId: REMOTE_TRACE_ID, spanId: "g7ad6b7169203331" },
    { traceId: REMOTE_TRACE_ID, spanId: "B7AD6B7169203331" },
    { traceId: 123, spanId: REMOTE_SPAN_ID },
    { traceId: REMOTE_TRACE_ID, spanId: null },
    { traceId: REMOTE_TRACE_ID },
    { spanId: REMOTE_SPAN_ID },
    { traceId: { id: REMOTE_TRACE_ID }, spanId: { id: REMOTE_SPAN_ID } },
    { traceId: ["0af7651916cd43dd8448eb211c80319c"], spanId: [REMOTE_SPAN_ID] },
  ];

  for (const pair of invalidPairs) {
    assert.equal(bridge.info("invalid pair", { ...WORKFLOW, ...pair }), true);
  }
  const logs = h.logs();
  assert.equal(logs.length, invalidPairs.length);
  for (const record of logs) {
    assert.deepEqual(record.attributes, WORKFLOW_EXPORTED);
    assert.equal(Object.hasOwn(record.attributes, "traceId"), false);
    assert.equal(Object.hasOwn(record.attributes, "spanId"), false);
    assert.equal(record.spanContext, undefined);
  }

  // With a current span the invalid pair still falls back to that span.
  const span = startWorkflowSpan(h);
  context.with(span.context, () => {
    assert.equal(bridge.info("invalid pair inside span", { ...WORKFLOW, traceId: "bad", spanId: "bad" }), true);
  });
  span.end();
  const fallback = h.logs().at(-1);
  assert.deepEqual(fallback.attributes, WORKFLOW_EXPORTED);
  assert.equal(fallback.spanContext.traceId, span.spanContextInfo.traceId);
  assert.ok(!fallback.spanContext.isRemote);

  // General mode behaves the same way with an invalid pair and no span.
  const general = new OpenanLogBridge(h.observe, { eventName: "task.completed", general: true });
  assert.equal(general.info("invalid pair", { traceId: "bad", spanId: REMOTE_SPAN_ID, "custom.key": "value" }), true);
  const generalRecord = h.logs().at(-1);
  assert.deepEqual(generalRecord.attributes, { "custom.key": "value" });
  assert.equal(generalRecord.spanContext, undefined);
});

test("severity names map to OTel severities and unknown names fall back to TRACE", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "app.log", general: true });

  const expected = [];
  for (const method of ["trace", "debug", "info", "warn", "error", "fatal"]) {
    assert.equal(bridge[method](`convenience ${method}`), true);
    expected.push(method.toUpperCase());
  }
  const explicit = [
    ["trace", "TRACE"],
    ["debug", "DEBUG"],
    ["info", "INFO"],
    ["warn", "WARN"],
    ["error", "ERROR"],
    ["fatal", "FATAL"],
    ["FATAL", "FATAL"],
    ["  info  ", "INFO"],
    ["WARNING", "TRACE"],
    ["notice", "TRACE"],
    ["verbose", "TRACE"],
    ["42", "TRACE"],
  ];
  for (const [severity, mapped] of explicit) {
    assert.equal(bridge.emit({ severity, body: `emit ${severity}` }), true);
    expected.push(mapped);
  }

  const logs = h.logs();
  assert.equal(logs.length, expected.length);
  for (let index = 0; index < expected.length; index += 1) {
    assert.equal(logs[index].severityText, expected[index]);
    assert.equal(logs[index].severityNumber, SEVERITY_NUMBERS[expected[index]]);
  }
  assert.equal(LogSeverity.TRACE, "TRACE");

  // Structured mode uses the same mapping.
  const structured = new OpenanLogBridge(h.observe, { eventName: "workflow" });
  assert.equal(structured.emit({ severity: "warning", body: "unknown", attributes: WORKFLOW }), true);
  assert.equal(structured.emit({ severity: "warn", body: "known", attributes: WORKFLOW }), true);
  assert.equal(h.logs().at(-2).severityText, "TRACE");
  assert.equal(h.logs().at(-1).severityText, "WARN");
});

test("disabled SDK returns false without calling the SDK", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "task.completed", general: true, marker: "audit" });

  h.state.enabled = false;
  assert.equal(bridge.emit({ severity: "info", body: "disabled", marker: "audit" }), false);
  assert.equal(bridge.emit({ severity: "info", body: "disabled without marker" }), false);
  assert.equal(bridge.info("disabled convenience"), false);
  assert.equal(h.logs().length, 0);

  h.state.enabled = true;
  assert.equal(bridge.info("enabled again"), true);
  assert.equal(h.logs().length, 1);

  const initiallyDisabled = createHarness({ enabled: false });
  t.after(() => initiallyDisabled.close());
  const disabledBridge = new OpenanLogBridge(initiallyDisabled.observe, { eventName: "workflow" });
  assert.equal(disabledBridge.info("disabled", WORKFLOW), false);
  assert.equal(initiallyDisabled.logs().length, 0);
});

test("closed SDK keeps the enabled flag and the bridge drops records without throwing", async (t) => {
  const h = createHarness();
  const bridge = new OpenanLogBridge(h.observe, { eventName: "task.completed", general: true });
  assert.equal(bridge.info("before close"), true);
  assert.equal(h.logs().length, 1);

  await h.close();
  assert.equal(h.observe.isEnabled(), true);
  assert.equal(bridge.info("after close"), true);
  assert.equal(bridge.emit({ severity: "error", body: "after close emit" }), true);
  assert.equal(h.logs().length, 0);
});

test("emit and convenience methods reject malformed input with TypeError", async (t) => {
  const h = createHarness();
  t.after(() => h.close());
  const bridge = new OpenanLogBridge(h.observe, { eventName: "workflow" });
  const general = new OpenanLogBridge(h.observe, { eventName: "task.completed", general: true });

  const invalidRecords = [
    undefined,
    null,
    "record",
    42,
    [],
    { body: "missing severity" },
    { severity: "", body: "empty severity" },
    { severity: "   ", body: "blank severity" },
    { severity: 9, body: "numeric severity" },
    { severity: "INFO" },
    { severity: "INFO", body: 42 },
    { severity: "INFO", body: null },
    { severity: "INFO", body: "x", attributes: null },
    { severity: "INFO", body: "x", attributes: [] },
    { severity: "INFO", body: "x", attributes: "attributes" },
    { severity: "INFO", body: "x", timestamp: new Date("invalid") },
    { severity: "INFO", body: "x", timestamp: "2026-01-01T00:00:00Z" },
    { severity: "INFO", body: "x", timestamp: 123 },
    { severity: "INFO", body: "x", timestamp: null },
    { severity: "INFO", body: "x", exception: "error" },
    { severity: "INFO", body: "x", exception: { message: "error" } },
    { severity: "INFO", body: "x", exception: null },
    { severity: "INFO", body: "x", context: {} },
    { severity: "INFO", body: "x", context: "context" },
    { severity: "INFO", body: "x", context: null },
    { severity: "INFO", body: "x", marker: 123 },
    { severity: "INFO", body: "x", marker: null },
  ];
  for (const record of invalidRecords) {
    assert.throws(() => bridge.emit(record), TypeError, `expected TypeError for ${JSON.stringify(record)}`);
  }
  assert.equal(h.logs().length, 0);

  assert.throws(() => bridge.info(42, WORKFLOW), TypeError);
  assert.throws(() => bridge.info("body", null), TypeError);
  assert.throws(() => bridge.info("body", "attributes"), TypeError);
  assert.throws(() => bridge.info("body", [], undefined), TypeError);
  assert.throws(() => bridge.info("body", WORKFLOW, "options"), TypeError);
  assert.throws(() => bridge.info("body", WORKFLOW, null), TypeError);
  assert.throws(() => bridge.info("body", WORKFLOW, []), TypeError);
  assert.throws(() => bridge.info("body", WORKFLOW, { timestamp: "bad" }), TypeError);
  assert.throws(() => bridge.info("body", WORKFLOW, { timestamp: new Date("invalid") }), TypeError);
  assert.throws(() => bridge.info("body", WORKFLOW, { exception: "bad" }), TypeError);
  assert.throws(() => bridge.info("body", WORKFLOW, { context: {} }), TypeError);
  assert.throws(() => bridge.info("body", WORKFLOW, { marker: 5 }), TypeError);
  assert.equal(h.logs().length, 0);

  // Empty bodies are valid strings; omitted options default to the configured marker.
  const marked = new OpenanLogBridge(h.observe, { eventName: "task.completed", general: true, marker: "audit" });
  assert.equal(marked.error("", undefined, { marker: "audit" }), true);
  assert.equal(marked.error("", { "custom.key": "value" }), true);
  assert.equal(h.logs().length, 2);
  assert.equal(h.logs()[0].body, "");
  assert.equal(h.logs()[0].severityText, "ERROR");
  assert.equal(general.info("ok"), true);
  assert.equal(h.logs().length, 3);
});

test("bridge calls the facade with the Java-aligned arguments", async () => {
  const calls = [];
  let enabled = true;
  const observe = {
    isEnabled: () => enabled,
    log: (...args) => calls.push(["log", args]),
    logRecord: (...args) => calls.push(["logRecord", args]),
  };
  const timestamp = new Date("2026-01-02T03:04:05.000Z");
  const exception = new Error("boom");

  const structured = new OpenanLogBridge(observe, { eventName: "workflow", marker: "audit" });
  assert.equal(
    structured.emit({
      severity: "warn",
      body: "structured body",
      attributes: REMOTE_ATTRS,
      timestamp,
      exception,
      marker: "audit",
    }),
    true,
  );
  assert.equal(calls.length, 1);
  const [kind, args] = calls[0];
  assert.equal(kind, "log");
  assert.equal(args.length, 5);
  assert.equal(args[0], "workflow");
  assert.equal(args[1], LogSeverity.WARN);
  assert.equal(args[2], "structured body");
  assert.deepEqual(args[3], WORKFLOW);
  assert.deepEqual(Object.keys(args[4]), ["context"]);
  const structuredSpan = trace.getSpan(args[4].context).spanContext();
  assert.equal(structuredSpan.traceId, REMOTE_TRACE_ID);
  assert.equal(structuredSpan.spanId, REMOTE_SPAN_ID);
  assert.equal(structuredSpan.isRemote, true);
  assert.equal(structuredSpan.traceFlags, TraceFlags.SAMPLED);

  // Structured mode falls back to the active context.
  const fallback = new OpenanLogBridge(observe, { eventName: "workflow" });
  assert.equal(fallback.info("active context", WORKFLOW), true);
  const [, fallbackArgs] = calls[1];
  assert.equal(fallbackArgs[4].context, context.active());

  const general = new OpenanLogBridge(observe, { eventName: "task.completed", general: true, marker: "audit" });
  assert.equal(
    general.emit({
      severity: "error",
      body: "general body",
      attributes: { "custom.key": "value", traceId: REMOTE_TRACE_ID, spanId: REMOTE_SPAN_ID },
      timestamp,
      exception,
      marker: "audit",
    }),
    true,
  );
  const [, generalArgs] = calls[2];
  assert.equal(generalArgs.length, 4);
  assert.equal(generalArgs[0], LogSeverity.ERROR);
  assert.equal(generalArgs[1], "general body");
  assert.deepEqual(generalArgs[2], { "custom.key": "value" });
  assert.deepEqual(Object.keys(generalArgs[3]), ["eventName", "timestamp", "exception", "context"]);
  assert.equal(generalArgs[3].eventName, "task.completed");
  assert.equal(generalArgs[3].timestamp, timestamp);
  assert.equal(generalArgs[3].exception, exception);
  const generalSpan = trace.getSpan(generalArgs[3].context).spanContext();
  assert.equal(generalSpan.traceId, REMOTE_TRACE_ID);
  assert.equal(generalSpan.isRemote, true);

  // Disabled and filtered records never reach the facade.
  enabled = false;
  assert.equal(general.info("disabled"), false);
  enabled = true;
  assert.equal(general.emit({ severity: "info", body: "wrong marker", marker: "other" }), false);
  assert.equal(calls.length, 3);

  // The factory is a thin wrapper around the constructor.
  assert.equal(createLogBridge(observe, { eventName: "app.log", general: true }).info("factory"), true);
  assert.equal(calls.length, 4);
  assert.equal(calls[3][1][3].eventName, "app.log");
});
