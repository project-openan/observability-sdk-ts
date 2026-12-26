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

import { readFileSync } from "node:fs";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { TaskTraceContext, TraceContextPropagation } from "../../dist/index.js";

const record = JSON.parse(readFileSync(0, "utf8"));
const manager = new AsyncLocalStorageContextManager();
if (context.setGlobalContextManager(manager)) manager.enable();
const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

function spanIds(spanContext) {
  return {
    traceId: spanContext.traceId,
    spanId: spanContext.spanId,
  };
}

try {
  const initialActiveSpan = trace.getSpan(context.active())?.spanContext() ?? null;
  const saved = TaskTraceContext.fromHeaders(record);
  if (!saved) throw new Error("child process could not restore the durable carrier");
  const restored = saved.restore();
  const remote = trace.getSpan(restored).spanContext();

  const tracer = provider.getTracer("task-trace-context-child");
  const workerSpan = tracer.startSpan("worker-span");
  const workerContext = trace.setSpan(context.active(), workerSpan);
  const result = context.with(workerContext, () => {
    const activeBefore = trace.getSpan(context.active()).spanContext();
    const activeAfterRestore = trace.getSpan(context.active()).spanContext();
    const child = tracer.startSpan("remote-child", {}, restored);
    child.end();
    const wrapped = TraceContextPropagation.wrap(restored, () => {
      const wrappedChild = tracer.startSpan("wrapped-child");
      wrappedChild.end();
      return wrappedChild.spanContext();
    })();
    const activeAfter = trace.getSpan(context.active()).spanContext();
    workerSpan.end();
    return {
      initialActiveSpan,
      headerKeys: Object.keys(saved.headers).sort(),
      headers: { ...saved.headers },
      remote: {
        ...spanIds(remote),
        traceFlags: remote.traceFlags,
        isRemote: remote.isRemote,
        traceStateVendor: remote.traceState?.get("vendor") ?? null,
      },
      restoredActiveSpan: trace.getSpan(restored) ? spanIds(trace.getSpan(restored).spanContext()) : null,
      workerSpan: spanIds(workerSpan.spanContext()),
      activeBefore: spanIds(activeBefore),
      activeAfterRestore: spanIds(activeAfterRestore),
      activeAfter: spanIds(activeAfter),
      childSpan: spanIds(child.spanContext()),
      wrappedSpan: spanIds(wrapped),
      spans: exporter.getFinishedSpans().map((span) => ({
        name: span.name,
        ...spanIds(span.spanContext()),
        parentSpanId: span.parentSpanContext?.spanId ?? null,
        parentTraceId: span.parentSpanContext?.traceId ?? null,
      })),
    };
  });
  process.stdout.write(JSON.stringify(result));
} finally {
  await provider.shutdown();
}
