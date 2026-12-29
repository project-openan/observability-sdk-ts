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
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { context, createTraceState, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { TaskTraceContext } from "../dist/index.js";

const TRACE_ID = "0123456789abcdef0123456789abcdef";
const SPAN_ID = "0123456789abcdef";
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;
const CHILD_PATH = fileURLToPath(new URL("./fixtures/task-trace-context-child.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function ensureContextManager() {
  const manager = new AsyncLocalStorageContextManager();
  if (context.setGlobalContextManager(manager)) manager.enable();
}

function runChild(record) {
  try {
    const stdout = execFileSync(process.execPath, [CHILD_PATH], {
      cwd: REPO_ROOT,
      input: JSON.stringify(record),
      encoding: "utf8",
      timeout: 20_000,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const stderr = error && typeof error === "object" && "stderr" in error ? error.stderr : "";
    throw new Error(`child process failed: ${stderr || (error instanceof Error ? error.message : String(error))}`);
  }
}

test("TaskTraceContext restores a durable carrier in a separate Node process", async (t) => {
  ensureContextManager();
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  t.after(() => provider.shutdown());

  const parent = trace.wrapSpanContext({
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    traceFlags: 1,
    isRemote: true,
    traceState: createTraceState("vendor=value"),
  });
  const parentContext = trace.setSpan(context.active(), parent);
  let saved;
  context.with(parentContext, () => {
    saved = TaskTraceContext.capture();
  });
  assert.ok(saved);
  assert.deepEqual({ ...saved.headers }, { traceparent: TRACEPARENT, tracestate: "vendor=value" });

  const persisted = {
    ...saved.headers,
    baggage: "task.secret=hidden",
    authorization: "Bearer synthetic-secret",
    task_id: "task-123",
  };
  const output = context.with(parentContext, () => runChild(persisted));

  assert.equal(output.initialActiveSpan, null);
  assert.deepEqual(output.headerKeys, ["traceparent", "tracestate"]);
  assert.deepEqual(output.headers, { traceparent: TRACEPARENT, tracestate: "vendor=value" });
  assert.deepEqual(output.remote, {
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    traceFlags: 1,
    isRemote: true,
    traceStateVendor: "value",
  });
  assert.deepEqual(output.restoredActiveSpan, { traceId: TRACE_ID, spanId: SPAN_ID });
  assert.notEqual(output.workerSpan.traceId, TRACE_ID);
  assert.deepEqual(output.activeBefore, output.workerSpan);
  assert.deepEqual(output.activeAfterRestore, output.workerSpan);
  assert.deepEqual(output.activeAfter, output.workerSpan);
  assert.notEqual(output.childSpan.spanId, output.workerSpan.spanId);
  assert.notEqual(output.wrappedSpan.spanId, output.childSpan.spanId);
  assert.equal(output.spans.length, 3);
  const spansByName = Object.fromEntries(
    output.spans.map(({ name, traceId, parentSpanId, parentTraceId }) => [
      name,
      { traceId, parentSpanId, parentTraceId },
    ]),
  );
  assert.deepEqual(spansByName, {
    "worker-span": { traceId: output.workerSpan.traceId, parentSpanId: null, parentTraceId: null },
    "remote-child": { traceId: TRACE_ID, parentSpanId: SPAN_ID, parentTraceId: TRACE_ID },
    "wrapped-child": { traceId: TRACE_ID, parentSpanId: SPAN_ID, parentTraceId: TRACE_ID },
  });
  assert.equal(exporter.getFinishedSpans().length, 0);
});
