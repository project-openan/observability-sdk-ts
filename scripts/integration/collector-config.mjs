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
 * Pure helpers shared by the Docker Collector smoke test and its offline unit
 * tests. Nothing in this module talks to Docker, the file system, or the
 * network, so the configuration, argument building, NDJSON parsing, and signal
 * lookup can be verified without a running Collector.
 */

/** Container ports used by the generated Collector configuration. */
export const CONTAINER_PORTS = Object.freeze({
  plain: Object.freeze({ grpc: 4317, http: 4318 }),
  tls: Object.freeze({ grpc: 5317, http: 5318 }),
  mtls: Object.freeze({ grpc: 6317, http: 6318 }),
});

/** Security profiles exercised by the smoke test. */
export const SECURITY_PROFILES = Object.freeze([
  Object.freeze({ name: "plain", receiver: "otlp/plain" }),
  Object.freeze({ name: "tls", receiver: "otlp/tls" }),
  Object.freeze({ name: "mtls", receiver: "otlp/mtls" }),
]);

/** Probe matrix: every security profile over both OTLP protocols. */
export const PROBE_MODES = Object.freeze([
  Object.freeze({ name: "plain-http", security: "plain", signalKey: "http", protocol: "http/protobuf" }),
  Object.freeze({ name: "plain-grpc", security: "plain", signalKey: "grpc", protocol: "grpc" }),
  Object.freeze({ name: "tls-http", security: "tls", signalKey: "http", protocol: "http/protobuf" }),
  Object.freeze({ name: "tls-grpc", security: "tls", signalKey: "grpc", protocol: "grpc" }),
  Object.freeze({ name: "mtls-http", security: "mtls", signalKey: "http", protocol: "http/protobuf" }),
  Object.freeze({ name: "mtls-grpc", security: "mtls", signalKey: "grpc", protocol: "grpc" }),
]);

/** Signal kinds exported by each pipeline, in output-file suffix order. */
export const SIGNAL_KINDS = Object.freeze(["traces", "metrics", "logs"]);

/** Resource and signal identifiers asserted by the smoke test. */
export const SMOKE = Object.freeze({
  servicePrefix: "openan-collector-smoke",
  scopeName: "a2at.observability",
  workflowType: "integration-smoke",
  traceName: "workflow",
  logEventName: "workflow",
  metricName: "gen_ai.agent.a2at.workflow.count",
  workflowIdPrefix: "wf-",
  logBodyPrefix: "collector smoke ",
});

/**
 * Builds the Collector configuration that receives OTLP over plaintext, server
 * TLS, and mutual TLS, and writes every signal of every profile to its own
 * NDJSON file.
 */
export function buildCollectorConfig(options = {}) {
  const certsDir = options.certsDir ?? "/certs";
  const outDir = options.outDir ?? "/out";
  const containerPorts = options.containerPorts ?? CONTAINER_PORTS;
  const lines = ["receivers:"];

  for (const profile of SECURITY_PROFILES) {
    const ports = containerPorts[profile.name];
    lines.push(`  ${profile.receiver}:`, "    protocols:");
    for (const key of ["grpc", "http"]) {
      lines.push(`      ${key}:`, `        endpoint: 0.0.0.0:${ports[key]}`);
      if (profile.name !== "plain") {
        lines.push(
          "        tls:",
          `          cert_file: ${certsDir}/server-cert.pem`,
          `          key_file: ${certsDir}/server-key.pem`,
        );
        if (profile.name === "mtls") {
          // Collector 0.139.0 rejects `client_auth_type`; setting
          // `client_ca_file` alone enables client certificate verification.
          lines.push(`          client_ca_file: ${certsDir}/ca-cert.pem`);
        }
      }
    }
  }

  lines.push("exporters:");
  for (const profile of SECURITY_PROFILES) {
    for (const signal of SIGNAL_KINDS) {
      lines.push(
        `  file/${profile.name}-${signal}:`,
        `    path: ${outDir}/${profile.name}-${signal}.json`,
        "    flush_interval: 100ms",
      );
    }
  }

  lines.push("service:", "  pipelines:");
  for (const signal of SIGNAL_KINDS) {
    for (const profile of SECURITY_PROFILES) {
      lines.push(
        `    ${signal}/${profile.name}:`,
        `      receivers: [${profile.receiver}]`,
        `      exporters: [file/${profile.name}-${signal}]`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Builds the `docker run` argument list. The temporary smoke directory is
 * mounted at `/smoke` and contains `config.yaml`, `certs/`, and `out/`. Every
 * receiver port is published on 127.0.0.1 only, mapped to a caller-allocated
 * host port.
 */
export function dockerRunArgs(options) {
  const { image, name, tempDir, hostPorts } = options;
  const containerPorts = options.containerPorts ?? CONTAINER_PORTS;
  const profiles = options.profiles ?? SECURITY_PROFILES;
  const args = ["run", "--detach", "--rm", "--name", name, "-v", `${tempDir}:/smoke`];
  for (const profile of profiles) {
    for (const key of ["grpc", "http"]) {
      args.push("-p", `127.0.0.1:${hostPorts[profile.name][key]}:${containerPorts[profile.name][key]}`);
    }
  }
  args.push(image, "--config", "/smoke/config.yaml");
  return args;
}

/**
 * Derives the SDK endpoint and TLS material flags for every probe mode from
 * the allocated host ports. Plaintext endpoints use 127.0.0.1; TLS endpoints
 * use `localhost` so the server certificate SAN is verified by name.
 */
export function buildProbeMatrix(hostPorts) {
  return PROBE_MODES.map((mode) => {
    const port = hostPorts[mode.security][mode.signalKey];
    const secure = mode.security !== "plain";
    return {
      name: mode.name,
      security: mode.security,
      protocol: mode.protocol,
      serviceName: `${SMOKE.servicePrefix}-${mode.name}`,
      endpoint: `${secure ? "https" : "http"}://${secure ? "localhost" : "127.0.0.1"}:${port}`,
      trustedCertificate: secure,
      clientCertificate: mode.security === "mtls",
    };
  });
}

/** Parses the Collector file exporter output, which is NDJSON. */
export function parseNdjson(text) {
  const documents = [];
  const lines = String(text).split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === "") continue;
    try {
      documents.push(JSON.parse(line));
    } catch (error) {
      throw new Error(`Invalid NDJSON on line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return documents;
}

/** Converts an OTLP AnyValue to its plain JavaScript representation. */
export function anyValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Object.hasOwn(value, "stringValue")) return value.stringValue;
  if (Object.hasOwn(value, "boolValue")) return value.boolValue;
  if (Object.hasOwn(value, "intValue")) return Number(value.intValue);
  if (Object.hasOwn(value, "doubleValue")) return value.doubleValue;
  if (Object.hasOwn(value, "bytesValue")) return value.bytesValue;
  if (Object.hasOwn(value, "arrayValue")) return (value.arrayValue?.values ?? []).map(anyValue);
  if (Object.hasOwn(value, "kvlistValue")) return flattenAttributes(value.kvlistValue?.values ?? []);
  return undefined;
}

/** Converts an OTLP KeyValue list to a plain object. */
export function flattenAttributes(attributes = []) {
  const result = {};
  for (const entry of attributes ?? []) {
    if (entry && typeof entry.key === "string") result[entry.key] = anyValue(entry.value);
  }
  return result;
}

/**
 * Collects the resource `service.name` of every trace, log, and metric batch
 * in the given parsed file-exporter documents. Used by the security smoke to
 * prove that rejected exports never reached the Collector.
 */
export function collectServiceNames(documents) {
  const names = new Set();
  const add = (resource) => {
    const name = flattenAttributes(resource?.attributes)["service.name"];
    if (typeof name === "string") names.add(name);
  };
  for (const document of documents) {
    if (document === null || typeof document !== "object") continue;
    for (const resourceSpans of document.resourceSpans ?? []) add(resourceSpans.resource);
    for (const resourceLogs of document.resourceLogs ?? []) add(resourceLogs.resource);
    for (const resourceMetrics of document.resourceMetrics ?? []) add(resourceMetrics.resource);
  }
  return names;
}

function numeric(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Finds the smoke signals exported for one service and returns the relevant
 * fields in a transport-independent shape.
 *
 * - trace: the `workflow` span carrying `gen_ai.agent.a2at.workflow.id`.
 * - log: the log record whose body is the mode-specific smoke body.
 * - metric: the highest `gen_ai.agent.a2at.workflow.count` sample matching
 *   the smoke workflow dimensions (periodic exports may repeat the sample).
 */
export function summarizeSignals(documents, query) {
  const { serviceName, workflowId, body } = query;
  const result = { trace: undefined, log: undefined, metric: undefined, metricSamples: 0 };

  for (const document of documents) {
    if (document === null || typeof document !== "object") continue;
    for (const resourceSpans of document.resourceSpans ?? []) {
      const resource = flattenAttributes(resourceSpans.resource?.attributes);
      if (resource["service.name"] !== serviceName) continue;
      for (const scopeSpans of resourceSpans.scopeSpans ?? []) {
        for (const span of scopeSpans.spans ?? []) {
          const attributes = flattenAttributes(span.attributes);
          if (
            result.trace === undefined &&
            span.name === SMOKE.traceName &&
            attributes["gen_ai.agent.a2at.workflow.id"] === workflowId
          ) {
            result.trace = {
              name: span.name,
              traceId: span.traceId,
              spanId: span.spanId,
              kind: span.kind,
              statusCode: span.status?.code,
              scopeName: scopeSpans.scope?.name,
              resource,
              attributes,
            };
          }
        }
      }
    }

    for (const resourceLogs of document.resourceLogs ?? []) {
      const resource = flattenAttributes(resourceLogs.resource?.attributes);
      if (resource["service.name"] !== serviceName) continue;
      for (const scopeLogs of resourceLogs.scopeLogs ?? []) {
        for (const record of scopeLogs.logRecords ?? []) {
          const text = anyValue(record.body);
          if (result.log === undefined && text === body) {
            result.log = {
              body: text,
              eventName: record.eventName,
              severityText: record.severityText,
              severityNumber: record.severityNumber,
              traceId: record.traceId,
              spanId: record.spanId,
              scopeName: scopeLogs.scope?.name,
              resource,
              attributes: flattenAttributes(record.attributes),
            };
          }
        }
      }
    }

    for (const resourceMetrics of document.resourceMetrics ?? []) {
      const resource = flattenAttributes(resourceMetrics.resource?.attributes);
      if (resource["service.name"] !== serviceName) continue;
      for (const scopeMetrics of resourceMetrics.scopeMetrics ?? []) {
        for (const metric of scopeMetrics.metrics ?? []) {
          if (metric.name !== SMOKE.metricName) continue;
          const dataPoints = metric.sum?.dataPoints ?? metric.histogram?.dataPoints ?? [];
          for (const point of dataPoints) {
            const attributes = flattenAttributes(point.attributes);
            if (attributes["gen_ai.agent.a2at.workflow.type"] !== SMOKE.workflowType) continue;
            result.metricSamples += 1;
            const value = numeric(point.asInt ?? point.asDouble ?? 0);
            if (result.metric === undefined || value > result.metric.value) {
              const exemplarTraceId = point.exemplars?.find((exemplar) => typeof exemplar.traceId === "string")?.traceId;
              result.metric = {
                name: metric.name,
                value,
                scopeName: scopeMetrics.scope?.name,
                resource,
                attributes,
                exemplarTraceId,
              };
            }
          }
        }
      }
    }
  }

  return result;
}
