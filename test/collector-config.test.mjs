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
import { parse as parseYaml } from "yaml";
import {
  CONTAINER_PORTS,
  PROBE_MODES,
  SECURITY_PROFILES,
  SIGNAL_KINDS,
  SMOKE,
  anyValue,
  buildCollectorConfig,
  buildProbeMatrix,
  dockerRunArgs,
  flattenAttributes,
  parseNdjson,
  summarizeSignals,
} from "../scripts/integration/collector-config.mjs";

const hostPorts = {
  plain: { grpc: 14317, http: 14318 },
  tls: { grpc: 15317, http: 15318 },
  mtls: { grpc: 16317, http: 16318 },
};

function kv(key, value) {
  return { key, value };
}

function stringValue(value) {
  return { stringValue: value };
}

function resourceDocument(signal, serviceName, payload) {
  const resource = { attributes: [kv("service.name", stringValue(serviceName))] };
  if (signal === "traces") {
    return { resourceSpans: [{ resource, scopeSpans: payload }] };
  }
  if (signal === "logs") {
    return { resourceLogs: [{ resource, scopeLogs: payload }] };
  }
  return { resourceMetrics: [{ resource, scopeMetrics: payload }] };
}

test("collector config wires plaintext, TLS, and mTLS receivers on distinct ports", () => {
  const config = parseYaml(buildCollectorConfig({ certsDir: "/smoke/certs", outDir: "/smoke/out" }));
  assert.deepEqual(Object.keys(config.receivers).sort(), ["otlp/mtls", "otlp/plain", "otlp/tls"]);

  const plain = config.receivers["otlp/plain"].protocols;
  assert.equal(plain.grpc.endpoint, `0.0.0.0:${CONTAINER_PORTS.plain.grpc}`);
  assert.equal(plain.http.endpoint, `0.0.0.0:${CONTAINER_PORTS.plain.http}`);
  assert.equal(plain.grpc.tls, undefined);
  assert.equal(plain.http.tls, undefined);

  for (const profile of ["tls", "mtls"]) {
    const protocols = config.receivers[`otlp/${profile}`].protocols;
    for (const key of ["grpc", "http"]) {
      assert.equal(protocols[key].endpoint, `0.0.0.0:${CONTAINER_PORTS[profile][key]}`);
      assert.equal(protocols[key].tls.cert_file, "/smoke/certs/server-cert.pem");
      assert.equal(protocols[key].tls.key_file, "/smoke/certs/server-key.pem");
    }
  }
  // Collector 0.139.0 rejects client_auth_type; client_ca_file alone enables mTLS.
  assert.equal(config.receivers["otlp/mtls"].protocols.grpc.tls.client_ca_file, "/smoke/certs/ca-cert.pem");
  assert.equal(config.receivers["otlp/mtls"].protocols.http.tls.client_ca_file, "/smoke/certs/ca-cert.pem");
  assert.equal(config.receivers["otlp/mtls"].protocols.grpc.tls.client_auth_type, undefined);
  assert.equal(config.receivers["otlp/tls"].protocols.grpc.tls.client_ca_file, undefined);
  assert.equal(config.receivers["otlp/tls"].protocols.http.tls.client_ca_file, undefined);
});

test("collector config gives every profile and signal its own file exporter", () => {
  const config = parseYaml(buildCollectorConfig({ certsDir: "/certs", outDir: "/out" }));
  const paths = new Set();
  for (const profile of SECURITY_PROFILES) {
    for (const signal of SIGNAL_KINDS) {
      const exporter = config.exporters[`file/${profile.name}-${signal}`];
      assert.ok(exporter, `missing file/${profile.name}-${signal}`);
      assert.equal(exporter.path, `/out/${profile.name}-${signal}.json`);
      assert.equal(exporter.flush_interval, "100ms");
      paths.add(exporter.path);
    }
  }
  assert.equal(paths.size, SECURITY_PROFILES.length * SIGNAL_KINDS.length);
});

test("collector pipelines route each signal from exactly one receiver to one exporter", () => {
  const config = parseYaml(buildCollectorConfig({}));
  assert.equal(config.exporters["file/plain-traces"].path, "/out/plain-traces.json");
  for (const signal of SIGNAL_KINDS) {
    for (const profile of SECURITY_PROFILES) {
      const pipeline = config.service.pipelines[`${signal}/${profile.name}`];
      assert.ok(pipeline, `missing pipeline ${signal}/${profile.name}`);
      assert.deepEqual(pipeline.receivers, [`otlp/${profile.name}`]);
      assert.deepEqual(pipeline.exporters, [`file/${profile.name}-${signal}`]);
    }
  }
  assert.equal(Object.keys(config.service.pipelines).length, SECURITY_PROFILES.length * SIGNAL_KINDS.length);
});

test("docker run arguments publish every receiver on loopback with caller-allocated ports", () => {
  const args = dockerRunArgs({ image: "otel/opentelemetry-collector:0.139.0", name: "smoke-1", tempDir: "C:\\temp\\smoke", hostPorts });
  assert.deepEqual(args.slice(0, 6), ["run", "--detach", "--rm", "--name", "smoke-1", "-v"]);
  assert.equal(args[6], "C:\\temp\\smoke:/smoke");
  const mappings = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "-p") mappings.push(args[index + 1]);
  }
  assert.deepEqual(mappings, [
    "127.0.0.1:14317:4317",
    "127.0.0.1:14318:4318",
    "127.0.0.1:15317:5317",
    "127.0.0.1:15318:5318",
    "127.0.0.1:16317:6317",
    "127.0.0.1:16318:6318",
  ]);
  assert.equal(args.at(-1), "/smoke/config.yaml");
  assert.equal(args.at(-2), "--config");
  assert.equal(args.at(-3), "otel/opentelemetry-collector:0.139.0");
});

test("docker run arguments honour custom container ports", () => {
  const custom = {
    plain: { grpc: 14317, http: 14318 },
    tls: { grpc: 15317, http: 15318 },
    mtls: { grpc: 16317, http: 16318 },
  };
  const args = dockerRunArgs({ image: "collector:test", name: "n", tempDir: "/tmp/t", hostPorts, containerPorts: custom });
  assert.ok(args.includes("127.0.0.1:14317:14317"));
  assert.ok(args.includes("127.0.0.1:16318:16318"));
});

test("probe matrix covers six modes with correct endpoints and TLS material", () => {
  const matrix = buildProbeMatrix(hostPorts);
  assert.equal(matrix.length, 6);
  assert.deepEqual(matrix.map((mode) => mode.name), PROBE_MODES.map((mode) => mode.name));
  assert.equal(new Set(matrix.map((mode) => mode.serviceName)).size, 6);
  const byName = Object.fromEntries(matrix.map((mode) => [mode.name, mode]));
  assert.deepEqual(byName["plain-http"], {
    name: "plain-http",
    security: "plain",
    protocol: "http/protobuf",
    serviceName: "openan-collector-smoke-plain-http",
    endpoint: "http://127.0.0.1:14318",
    trustedCertificate: false,
    clientCertificate: false,
  });
  assert.deepEqual(byName["plain-grpc"], {
    name: "plain-grpc",
    security: "plain",
    protocol: "grpc",
    serviceName: "openan-collector-smoke-plain-grpc",
    endpoint: "http://127.0.0.1:14317",
    trustedCertificate: false,
    clientCertificate: false,
  });
  for (const name of ["tls-http", "tls-grpc", "mtls-http", "mtls-grpc"]) {
    assert.match(byName[name].endpoint, /^https:\/\/localhost:\d+$/);
    assert.equal(byName[name].trustedCertificate, true);
    assert.equal(byName[name].clientCertificate, name.startsWith("mtls-"));
  }
  assert.equal(byName["tls-http"].endpoint, "https://localhost:15318");
  assert.equal(byName["tls-grpc"].endpoint, "https://localhost:15317");
  assert.equal(byName["mtls-http"].endpoint, "https://localhost:16318");
  assert.equal(byName["mtls-grpc"].endpoint, "https://localhost:16317");
  assert.equal(byName["tls-http"].protocol, "http/protobuf");
  assert.equal(byName["mtls-grpc"].protocol, "grpc");
});

test("parseNdjson parses every non-empty line and reports the failing line", () => {
  assert.deepEqual(parseNdjson('{"a":1}\n\n{"b":2}\n'), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(parseNdjson('{"a":1}\r\n{"b":2}'), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(parseNdjson(""), []);
  assert.deepEqual(parseNdjson("  \n\t\n"), []);
  assert.throws(() => parseNdjson('{"a":1}\nnot-json\n{"b":2}\n'), /Invalid NDJSON on line 2/);
});

test("anyValue and flattenAttributes convert OTLP AnyValue shapes", () => {
  assert.equal(anyValue(stringValue("x")), "x");
  assert.equal(anyValue({ boolValue: true }), true);
  assert.equal(anyValue({ intValue: "42" }), 42);
  assert.equal(anyValue({ intValue: "9007199254740993" }), 9007199254740992);
  assert.equal(anyValue({ doubleValue: 1.5 }), 1.5);
  assert.equal(anyValue({ bytesValue: "AQID" }), "AQID");
  assert.deepEqual(anyValue({ arrayValue: { values: [stringValue("a"), { intValue: "1" }] } }), ["a", 1]);
  assert.deepEqual(
    anyValue({ kvlistValue: { values: [kv("k", stringValue("v")), kv("n", { intValue: "2" })] } }),
    { k: "v", n: 2 },
  );
  assert.equal(anyValue({ unknown: 1 }), undefined);
  assert.equal(anyValue(null), null);
  assert.deepEqual(flattenAttributes([kv("a", stringValue("1")), kv("b", { boolValue: false }), { key: 3, value: {} }, null]), {
    a: "1",
    b: false,
  });
  assert.deepEqual(flattenAttributes(undefined), {});
});

function sampleDocuments() {
  const traceId = "0123456789abcdef0123456789abcdef";
  const spanId = "0123456789abcdef";
  const attrs = (status) => [
    kv("gen_ai.agent.a2at.workflow.id", stringValue("wf-plain-http")),
    kv("gen_ai.agent.a2at.workflow.type", stringValue(SMOKE.workflowType)),
    kv("gen_ai.agent.a2at.workflow.status", stringValue(status)),
    kv("gen_ai.agent.a2at.workflow.automated", { boolValue: true }),
  ];
  return [
    resourceDocument("traces", "openan-collector-smoke-plain-http", [
      {
        scope: { name: SMOKE.scopeName },
        spans: [
          { name: SMOKE.traceName, traceId, spanId, kind: 1, status: { code: 1 }, attributes: attrs("running") },
          { name: SMOKE.traceName, traceId: "ffffffffffffffffffffffffffffffff", spanId, kind: 1, status: { code: 1 }, attributes: attrs("running") },
        ],
      },
    ]),
    resourceDocument("traces", "openan-collector-smoke-plain-grpc", [
      {
        scope: { name: SMOKE.scopeName },
        spans: [{ name: SMOKE.traceName, traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", spanId, kind: 1, status: { code: 1 }, attributes: attrs("running") }],
      },
    ]),
    resourceDocument("logs", "openan-collector-smoke-plain-http", [
      {
        scope: { name: SMOKE.scopeName },
        logRecords: [
          {
            eventName: SMOKE.logEventName,
            severityText: "INFO",
            severityNumber: 9,
            traceId,
            spanId,
            body: stringValue("collector smoke plain-http"),
            attributes: attrs("completed"),
          },
          { eventName: SMOKE.logEventName, body: stringValue("collector smoke plain-grpc") },
        ],
      },
    ]),
    resourceDocument("metrics", "openan-collector-smoke-plain-http", [
      {
        scope: { name: SMOKE.scopeName },
        metrics: [
          {
            name: SMOKE.metricName,
            sum: {
              dataPoints: [
                {
                  asInt: "1",
                  attributes: [
                    kv("gen_ai.agent.a2at.workflow.type", stringValue(SMOKE.workflowType)),
                    kv("gen_ai.agent.a2at.workflow.status", stringValue("completed")),
                    kv("gen_ai.agent.a2at.workflow.automated", { boolValue: true }),
                  ],
                  exemplars: [{ traceId }],
                },
                {
                  asInt: "2",
                  attributes: [
                    kv("gen_ai.agent.a2at.workflow.type", stringValue(SMOKE.workflowType)),
                    kv("gen_ai.agent.a2at.workflow.status", stringValue("completed")),
                    kv("gen_ai.agent.a2at.workflow.automated", { boolValue: true }),
                  ],
                },
              ],
            },
          },
          {
            name: SMOKE.metricName,
            sum: {
              dataPoints: [
                {
                  asInt: "99",
                  attributes: [kv("gen_ai.agent.a2at.workflow.type", stringValue("other-workflow"))],
                },
              ],
            },
          },
          { name: "gen_ai.client.operation.duration", sum: { dataPoints: [{ asInt: "7", attributes: [] }] } },
        ],
      },
    ]),
    resourceDocument("metrics", "openan-collector-smoke-plain-grpc", [
      {
        scope: { name: SMOKE.scopeName },
        metrics: [{ name: SMOKE.metricName, sum: { dataPoints: [{ asInt: "5", attributes: [kv("gen_ai.agent.a2at.workflow.type", stringValue(SMOKE.workflowType))] }] } }],
      },
    ]),
  ];
}

test("summarizeSignals selects the smoke trace, log, and metric for one service", () => {
  const result = summarizeSignals(sampleDocuments(), {
    serviceName: "openan-collector-smoke-plain-http",
    workflowId: "wf-plain-http",
    body: "collector smoke plain-http",
  });
  assert.equal(result.trace.name, SMOKE.traceName);
  assert.equal(result.trace.traceId, "0123456789abcdef0123456789abcdef");
  assert.equal(result.trace.spanId, "0123456789abcdef");
  assert.equal(result.trace.kind, 1);
  assert.equal(result.trace.statusCode, 1);
  assert.equal(result.trace.scopeName, SMOKE.scopeName);
  assert.equal(result.trace.resource["service.name"], "openan-collector-smoke-plain-http");
  assert.equal(result.trace.attributes["gen_ai.agent.a2at.workflow.id"], "wf-plain-http");
  assert.equal(result.trace.attributes["gen_ai.agent.a2at.workflow.automated"], true);

  assert.equal(result.log.body, "collector smoke plain-http");
  assert.equal(result.log.eventName, SMOKE.logEventName);
  assert.equal(result.log.severityText, "INFO");
  assert.equal(result.log.severityNumber, 9);
  assert.equal(result.log.traceId, "0123456789abcdef0123456789abcdef");
  assert.equal(result.log.spanId, "0123456789abcdef");
  assert.equal(result.log.scopeName, SMOKE.scopeName);
  assert.equal(result.log.attributes["gen_ai.agent.a2at.workflow.status"], "completed");

  // Two matching samples exist; the highest value wins and the exemplar id is kept.
  assert.equal(result.metricSamples, 2);
  assert.equal(result.metric.name, SMOKE.metricName);
  assert.equal(result.metric.value, 2);
  assert.equal(result.metric.scopeName, SMOKE.scopeName);
  assert.equal(result.metric.exemplarTraceId, undefined);
  assert.equal(result.metric.attributes["gen_ai.agent.a2at.workflow.type"], SMOKE.workflowType);
  assert.equal(result.metric.attributes["gen_ai.agent.a2at.workflow.status"], "completed");
  assert.equal(result.metric.attributes["gen_ai.agent.a2at.workflow.automated"], true);
  assert.equal(Object.hasOwn(result.metric.attributes, "gen_ai.agent.a2at.workflow.id"), false);
});

test("summarizeSignals keeps the exemplar trace id of the selected metric sample", () => {
  const documents = sampleDocuments().map((document) => {
    for (const resourceMetrics of document.resourceMetrics ?? []) {
      for (const scopeMetrics of resourceMetrics.scopeMetrics ?? []) {
        for (const metric of scopeMetrics.metrics ?? []) {
          if (metric.name !== SMOKE.metricName) continue;
          metric.sum.dataPoints = [metric.sum.dataPoints[0]];
        }
      }
    }
    return document;
  });
  const result = summarizeSignals(documents, {
    serviceName: "openan-collector-smoke-plain-http",
    workflowId: "wf-plain-http",
    body: "collector smoke plain-http",
  });
  assert.equal(result.metricSamples, 1);
  assert.equal(result.metric.value, 1);
  assert.equal(result.metric.exemplarTraceId, "0123456789abcdef0123456789abcdef");
});

test("summarizeSignals isolates services and ignores non-smoke signals", () => {
  const documents = sampleDocuments();
  const other = summarizeSignals(documents, {
    serviceName: "openan-collector-smoke-tls-http",
    workflowId: "wf-tls-http",
    body: "collector smoke tls-http",
  });
  assert.deepEqual(other, { trace: undefined, log: undefined, metric: undefined, metricSamples: 0 });

  const grpc = summarizeSignals(documents, {
    serviceName: "openan-collector-smoke-plain-grpc",
    workflowId: "wf-plain-grpc",
    body: "collector smoke plain-grpc",
  });
  // The grpc service's only trace carries the plain-http workflow id, so the
  // trace lookup must not fall back to it; its log record has no body match.
  assert.equal(grpc.trace, undefined);
  assert.equal(grpc.log, undefined);
  assert.equal(grpc.metric.value, 5);
  assert.equal(grpc.metric.attributes["gen_ai.agent.a2at.workflow.id"], undefined);

  const empty = summarizeSignals([], { serviceName: "x", workflowId: "wf", body: "b" });
  assert.deepEqual(empty, { trace: undefined, log: undefined, metric: undefined, metricSamples: 0 });
});

test("summarizeSignals tolerates malformed documents without throwing", () => {
  const result = summarizeSignals(
    [{}, { resourceSpans: [{}] }, { resourceLogs: [{ resource: { attributes: [kv("service.name", stringValue("svc"))] }, scopeLogs: [{}] }] }, null],
    { serviceName: "svc", workflowId: "wf", body: "b" },
  );
  assert.deepEqual(result, { trace: undefined, log: undefined, metric: undefined, metricSamples: 0 });
});
