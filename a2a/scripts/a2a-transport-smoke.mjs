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

/**
 * Real A2A transport smoke test.
 *
 * Unlike the unit tests, nothing here is faked: an Express server built with
 * the official `@a2a-js/sdk` handlers and `DefaultRequestHandler` listens on a
 * loopback port, and the official `ClientFactory`/`Client` drives it over real
 * HTTP for both bindings advertised in the agent card:
 *
 * - JSON-RPC unary (`sendMessage`) and streaming (`sendMessageStream`),
 * - HTTP+JSON/REST unary (`sendMessage`).
 *
 * The OpenAN adapter wraps the official client transport factory and server
 * request handler, backed by an in-memory OpenTelemetry pipeline. The
 * assertions prove that the client injects a W3C `traceparent` header, the
 * server extracts it (the server span shares the client trace and has the
 * client span as its parent), event/end child spans are recorded for the
 * stream, and the client duration metrics are recorded.
 *
 * Usage: npm run test:transport (in a2a/) or npm run test:a2a (repository root).
 * No Docker, network access, or credentials are required.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import express from "express";
import { A2A_PROTOCOL_VERSION, AGENT_CARD_PATH, Role, TaskState } from "@a2a-js/sdk";
import { ClientFactory, ClientFactoryOptions } from "@a2a-js/sdk/client";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, restHandler, UserBuilder } from "@a2a-js/sdk/server/express";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { Observability } from "openan-observability-sdk";
import { observeA2ARequestHandler, observeA2ATransportFactory } from "../dist/index.js";

const A2A_ATTR = "gen_ai.agent.a2a.";
const OPERATION = `${A2A_ATTR}operation.name`;
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/;
const WARNING_PREFIX = "OpenAN A2A observability: ";
const METRIC_CLIENT_DURATION = "gen_ai.client.operation.duration";
const METRIC_STREAMING_DURATION = "gen_ai.agent.a2a.streaming.duration";
const EXPECTED_METRIC_NAMES = [METRIC_CLIENT_DURATION, METRIC_STREAMING_DURATION];

class CollectingMetricReader extends MetricReader {
  async onShutdown() {}
  async onForceFlush() {}
}

let contextManagerInstalled = false;
function ensureContextManager() {
  if (contextManagerInstalled) return;
  contextManagerInstalled = true;
  const manager = new AsyncLocalStorageContextManager();
  if (context.setGlobalContextManager(manager)) manager.enable();
}

function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolvePort(address.port));
    });
  });
}

function createHarness() {
  ensureContextManager();
  const spanExporter = new InMemorySpanExporter();
  const logExporter = new InMemoryLogRecordExporter();
  const metricReader = new CollectingMetricReader();
  const tracerProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: spanExporter })],
  });
  const meterProvider = new MeterProvider({ readers: [metricReader] });
  const loggerProvider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
  });
  const observe = new Observability(
    tracerProvider.getTracer("a2a-transport-smoke"),
    meterProvider.getMeter("a2a-transport-smoke"),
    loggerProvider.getLogger("a2a-transport-smoke"),
    () => true,
    undefined,
    { captureA2aPayloads: true },
  );
  return {
    observe,
    spanExporter,
    logExporter,
    metricReader,
    tracerProvider,
    meterProvider,
    loggerProvider,
    spans() {
      return spanExporter.getFinishedSpans();
    },
    async metrics() {
      const { resourceMetrics } = await metricReader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) => scope.metrics);
    },
    async close() {
      await Promise.allSettled([tracerProvider.shutdown(), meterProvider.shutdown(), loggerProvider.shutdown()]);
    },
  };
}

function agentCard(baseUrl) {
  return {
    name: "OpenAN A2A Transport Smoke Agent",
    description: "Local A2A agent used by the real-transport smoke test.",
    version: "1.0.0",
    provider: { organization: "OpenAN", url: "https://example.invalid/openan" },
    documentationUrl: "",
    supportedInterfaces: [
      {
        url: `${baseUrl}/a2a/jsonrpc`,
        protocolBinding: "JSONRPC",
        tenant: "",
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
      {
        url: `${baseUrl}/a2a/rest`,
        protocolBinding: "HTTP+JSON",
        tenant: "",
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    capabilities: { streaming: true, pushNotifications: false, extensions: [] },
    securitySchemes: {},
    securityRequirements: [],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [
      {
        id: "echo",
        name: "Echo",
        description: "Echoes the user's text back as the result artifact.",
        tags: ["smoke"],
        examples: ["hello"],
        inputModes: ["text/plain"],
        outputModes: ["text/plain"],
        securityRequirements: [],
      },
    ],
    signatures: [],
  };
}

class SmokeAgentExecutor {
  async execute(requestContext, eventBus) {
    const taskId = requestContext.taskId;
    const contextId = requestContext.contextId;
    const userMessage = requestContext.userMessage;
    const textPart = userMessage.parts.find((part) => part.content?.$case === "text");
    const text = textPart?.content?.$case === "text" ? textPart.content.value : "";

    eventBus.publish(
      AgentEvent.task({
        id: taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: new Date().toISOString() },
        artifacts: [],
        history: [userMessage],
        metadata: {},
      }),
    );
    eventBus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_WORKING, timestamp: new Date().toISOString() },
        metadata: {},
      }),
    );
    eventBus.publish(
      AgentEvent.artifactUpdate({
        taskId,
        contextId,
        artifact: {
          artifactId: randomUUID(),
          name: "smoke-result",
          description: "Echo result",
          parts: [
            {
              content: { $case: "text", value: `echo: ${text}` },
              mediaType: "text/plain",
              filename: "",
              metadata: undefined,
            },
          ],
          metadata: undefined,
          extensions: [],
        },
        lastChunk: true,
        append: false,
        metadata: undefined,
      }),
    );
    eventBus.publish(
      AgentEvent.statusUpdate({
        taskId,
        contextId,
        status: { state: TaskState.TASK_STATE_COMPLETED, timestamp: new Date().toISOString() },
        metadata: undefined,
      }),
    );
  }

  async cancelTask() {
    // The smoke agent completes immediately; cancellation is not exercised.
  }
}

function userMessage(text) {
  return {
    messageId: randomUUID(),
    contextId: "",
    taskId: "",
    role: Role.ROLE_USER,
    parts: [
      {
        content: { $case: "text", value: text },
        mediaType: "text/plain",
        filename: "",
        metadata: undefined,
      },
    ],
    metadata: {},
    extensions: [],
    referenceTaskIds: [],
  };
}

function createClient(baseUrl, preferredTransport, observe) {
  const transports = ClientFactoryOptions.default.transports.map((factory) =>
    observeA2ATransportFactory(factory, observe),
  );
  const options = ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
    preferredTransports: [preferredTransport],
    transports,
  });
  return new ClientFactory(options).createFromUrl(baseUrl);
}

function artifactText(result) {
  // A Task carries `artifacts[]`; a TaskArtifactUpdateEvent carries `artifact`.
  const artifact = result?.artifacts?.[0] ?? result?.artifact;
  const part = artifact?.parts?.[0];
  return part?.content?.$case === "text" ? part.content.value : undefined;
}

function spansNamed(spans, name, kind) {
  return spans.filter((span) => span.name === name && span.kind === kind);
}

function assertOk(span, label) {
  assert.equal(span.status.code, SpanStatusCode.OK, `${label}: expected status OK, got ${span.status.code}`);
}

function describeTrace(span) {
  return `${span.spanContext().traceId.slice(0, 8)}.../${span.spanContext().spanId}`;
}

async function main() {
  const harness = createHarness();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map((value) => (value instanceof Error ? `${value.name}: ${value.message}` : String(value))).join(" "));
  };

  let server;
  try {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const card = agentCard(baseUrl);
    const baseHandler = new DefaultRequestHandler(
      card,
      new InMemoryTaskStore(),
      new SmokeAgentExecutor(),
    );
    const requestHandler = observeA2ARequestHandler(baseHandler, harness.observe);
    const userBuilder = UserBuilder.noAuthentication;
    const app = express();
    app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: requestHandler }));
    app.use("/a2a/jsonrpc", jsonRpcHandler({ requestHandler, userBuilder }));
    app.use("/a2a/rest", restHandler({ requestHandler, userBuilder }));
    server = app.listen(port, "127.0.0.1");
    await once(server, "listening");
    console.log(`Express A2A server listening on ${baseUrl} (JSON-RPC + HTTP+JSON, streaming enabled)`);

    // --- JSON-RPC unary -------------------------------------------------
    const jsonRpcClient = await createClient(baseUrl, "JSONRPC", harness.observe);
    assert.equal(jsonRpcClient.transport.protocolName, "JSONRPC");
    const unary = await jsonRpcClient.sendMessage({
      tenant: "",
      message: userMessage("unary hello"),
      configuration: undefined,
      metadata: {},
    });
    assert.equal(unary.status?.state, TaskState.TASK_STATE_COMPLETED, "JSON-RPC unary task should complete");
    assert.equal(artifactText(unary), "echo: unary hello");
    console.log(`[PASS] JSON-RPC unary sendMessage -> task ${unary.id} completed, artifact "echo: unary hello"`);

    // --- JSON-RPC streaming --------------------------------------------
    const streamMessage = userMessage("stream hello");
    const stream = jsonRpcClient.sendMessageStream({
      tenant: "",
      message: streamMessage,
      configuration: undefined,
      metadata: {},
    });
    const streamPayloads = [];
    for await (const event of stream) streamPayloads.push(event.payload);
    assert.equal(streamPayloads.length, 4, "JSON-RPC stream should deliver four events");
    assert.deepEqual(
      streamPayloads.map((payload) => payload.$case),
      ["task", "statusUpdate", "artifactUpdate", "statusUpdate"],
    );
    assert.equal(streamPayloads[0].value.status?.state, TaskState.TASK_STATE_SUBMITTED);
    assert.equal(streamPayloads[1].value.status?.state, TaskState.TASK_STATE_WORKING);
    assert.equal(artifactText(streamPayloads[2].value), "echo: stream hello");
    assert.equal(streamPayloads[3].value.status?.state, TaskState.TASK_STATE_COMPLETED);
    console.log(`[PASS] JSON-RPC sendMessageStream -> 4 events, artifact "echo: stream hello", completed`);

    // --- REST unary ------------------------------------------------------
    const restClient = await createClient(baseUrl, "HTTP+JSON", harness.observe);
    assert.equal(restClient.transport.protocolName, "HTTP+JSON");
    const restUnary = await restClient.sendMessage({
      tenant: "",
      message: userMessage("rest hello"),
      configuration: undefined,
      metadata: {},
    });
    assert.equal(restUnary.status?.state, TaskState.TASK_STATE_COMPLETED, "REST unary task should complete");
    assert.equal(artifactText(restUnary), "echo: rest hello");
    console.log(`[PASS] HTTP+JSON unary sendMessage -> task ${restUnary.id} completed, artifact "echo: rest hello"`);

    // Let any transport teardown finish before inspecting the signals.
    server.closeAllConnections?.();
    await new Promise((resolveClose) => server.close(resolveClose));
    server = undefined;

    const spans = harness.spans();
    const clientSpans = spans.filter((span) => span.kind === SpanKind.CLIENT);
    const serverSpans = spans.filter((span) => span.kind === SpanKind.SERVER);
    assert.equal(
      spans.length,
      clientSpans.length + serverSpans.length,
      "every recorded span should belong to the client or the server plugin",
    );

    // --- unary calls: one CLIENT and one SERVER span per binding ---------
    const unaryClient = spansNamed(clientSpans, "SendMessage", SpanKind.CLIENT);
    const unaryServer = spansNamed(serverSpans, "SendMessage", SpanKind.SERVER);
    assert.equal(unaryClient.length, 2, "expected two client SendMessage spans (JSON-RPC and REST)");
    assert.equal(unaryServer.length, 2, "expected two server SendMessage spans (JSON-RPC and REST)");
    const clientByTrace = new Map(unaryClient.map((span) => [span.spanContext().traceId, span]));
    const serverByTrace = new Map(unaryServer.map((span) => [span.spanContext().traceId, span]));
    assert.equal(clientByTrace.size, 2, "each unary call should get its own trace");
    assert.deepEqual(
      [...serverByTrace.keys()].sort(),
      [...clientByTrace.keys()].sort(),
      "server spans must continue the client traces (traceparent propagation)",
    );
    for (const [traceId, clientSpan] of clientByTrace) {
      const serverSpan = serverByTrace.get(traceId);
      assertOk(clientSpan, "unary client SendMessage");
      assertOk(serverSpan, "unary server SendMessage");
      assert.equal(serverSpan.parentSpanContext?.spanId, clientSpan.spanContext().spanId, "server parent must be the client span");
      assert.equal(clientSpan.parentSpanContext?.spanId ?? "0000000000000000", "0000000000000000");
      assert.equal(clientSpan.attributes[OPERATION], "SendMessage");
      assert.equal(serverSpan.attributes[OPERATION], "SendMessage");
      console.log(
        `[PASS] unary trace propagation ${describeTrace(clientSpan)} -> server span ${serverSpan.spanContext().spanId} (same trace, parent = client span)`,
      );
    }

    // --- streaming call: main, event and end spans on both sides ---------
    const streamClientMain = spansNamed(clientSpans, "SendStreamingMessage", SpanKind.CLIENT);
    const streamServerMain = spansNamed(serverSpans, "SendStreamingMessage", SpanKind.SERVER);
    assert.equal(streamClientMain.length, 1);
    assert.equal(streamServerMain.length, 1);
    const [clientMain] = streamClientMain;
    const [serverMain] = streamServerMain;
    assertOk(clientMain, "streaming client main");
    assertOk(serverMain, "streaming server main");
    assert.equal(clientMain.attributes[OPERATION], "SendStreamingMessage");
    assert.equal(serverMain.attributes[OPERATION], "SendStreamingMessage");
    assert.equal(serverMain.spanContext().traceId, clientMain.spanContext().traceId, "stream server must share the client trace");
    assert.equal(serverMain.parentSpanContext?.spanId, clientMain.spanContext().spanId, "stream server parent must be the client main span");
    assert.equal(clientMain.attributes[`${A2A_ATTR}message_id`], streamMessage.messageId, "client main span should carry the streamed message id");
    assert.equal(serverMain.attributes[`${A2A_ATTR}message_id`], streamMessage.messageId, "server main span should carry the streamed message id");

    const clientEvents = spansNamed(clientSpans, "SendStreamingMessage-event", SpanKind.CLIENT);
    const serverEvents = spansNamed(serverSpans, "SendStreamingMessage-event", SpanKind.SERVER);
    assert.equal(clientEvents.length, 4, "client should record one event span per streamed event");
    assert.equal(serverEvents.length, 4, "server should record one event span per streamed event");
    for (const [label, events, parent] of [
      ["client", clientEvents, clientMain],
      ["server", serverEvents, serverMain],
    ]) {
      assert.deepEqual(
        events.map((span) => span.attributes[`${A2A_ATTR}streaming-event`]),
        ["Task", "TaskStatusUpdateEvent", "TaskArtifactUpdateEvent", "TaskStatusUpdateEvent"],
        `${label} event span types`,
      );
      for (const span of events) {
        assertOk(span, `${label} stream event`);
        assert.equal(span.spanContext().traceId, parent.spanContext().traceId, `${label} event trace`);
        assert.equal(span.parentSpanContext?.spanId, parent.spanContext().spanId, `${label} event parent`);
        assert.equal(span.attributes[OPERATION], "SendStreamingMessage");
      }
    }
    assert.equal(serverEvents[3].attributes[`${A2A_ATTR}task.status.state`], "completed");
    assert.equal(clientEvents[3].attributes[`${A2A_ATTR}task.status.state`], "completed");

    const [clientEnd] = spansNamed(clientSpans, "SendStreamingMessage-end", SpanKind.CLIENT);
    const [serverEnd] = spansNamed(serverSpans, "SendStreamingMessage-end", SpanKind.SERVER);
    assert.ok(clientEnd, "client end span");
    assert.ok(serverEnd, "server end span");
    for (const [label, end, main] of [
      ["client", clientEnd, clientMain],
      ["server", serverEnd, serverMain],
    ]) {
      assertOk(end, `${label} stream end`);
      assert.equal(end.spanContext().traceId, main.spanContext().traceId, `${label} end trace`);
      assert.equal(end.parentSpanContext?.spanId, main.spanContext().spanId, `${label} end parent`);
      assert.equal(end.attributes[OPERATION], "SendStreamingMessage");
    }
    console.log(
      `[PASS] streaming trace propagation ${describeTrace(clientMain)} -> server span ${serverMain.spanContext().spanId}; ` +
        `4 client + 4 server event spans and end spans recorded`,
    );

    // --- metrics: client durations for both unary calls and the stream ---
    const metrics = await harness.metrics();
    assert.deepEqual(
      metrics.map((metric) => metric.descriptor.name).sort(),
      [...EXPECTED_METRIC_NAMES].sort(),
      "only the two client duration metrics should be recorded (the server records none)",
    );
    const byName = new Map(metrics.map((metric) => [metric.descriptor.name, metric]));
    const clientDuration = byName.get(METRIC_CLIENT_DURATION);
    const streamingDuration = byName.get(METRIC_STREAMING_DURATION);
    const clientPoints = new Map(
      clientDuration.dataPoints.map((point) => [point.attributes[OPERATION], point]),
    );
    assert.equal(clientPoints.get("SendMessage")?.value.count, 2, "SendMessage duration should aggregate the JSON-RPC and REST unary calls");
    assert.ok(clientPoints.get("SendMessage")?.value.sum > 0, "SendMessage duration sum should be positive");
    assert.equal(clientPoints.get("SendStreamingMessage")?.value.count, 1);
    assert.ok(clientPoints.get("SendStreamingMessage")?.value.sum > 0);
    assert.equal(streamingDuration.dataPoints.length, 1);
    assert.equal(streamingDuration.dataPoints[0].attributes[OPERATION], "SendStreamingMessage");
    assert.equal(streamingDuration.dataPoints[0].value.count, 1);
    assert.ok(streamingDuration.dataPoints[0].value.sum > 0);
    for (const point of [...clientDuration.dataPoints, ...streamingDuration.dataPoints]) {
      assert.equal(point.attributes["gen_ai.system"], "a2a");
    }
    console.log(
      `[PASS] metrics: ${METRIC_CLIENT_DURATION} SendMessage count=${clientPoints.get("SendMessage").value.count}, ` +
        `SendStreamingMessage count=${clientPoints.get("SendStreamingMessage").value.count}; ` +
        `${METRIC_STREAMING_DURATION} count=${streamingDuration.dataPoints[0].value.count}`,
    );

    // --- hygiene ----------------------------------------------------------
    const adapterWarnings = warnings.filter((message) => message.startsWith(WARNING_PREFIX));
    assert.deepEqual(adapterWarnings, [], "the adapter should not warn during a healthy call");
    assert.equal(trace.getSpan(context.active()), undefined, "no span should leak into the caller context");
    assert.equal(harness.logExporter.getFinishedLogRecords().length, 0, "the A2A adapter records no logs");

    console.log(
      `\nA2A transport smoke passed: 2 real HTTP bindings (JSONRPC, HTTP+JSON), 3 calls, ` +
        `${clientSpans.length} client spans + ${serverSpans.length} server spans, ` +
        `traceparent propagated on every call, ${metrics.length} client metrics.`,
    );
  } finally {
    console.warn = originalWarn;
    if (server !== undefined) {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
    }
    await harness.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(`A2A transport smoke FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  process.exitCode = 1;
}
