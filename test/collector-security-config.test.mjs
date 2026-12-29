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
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { SIGNAL_KINDS, collectServiceNames } from "../scripts/integration/collector-config.mjs";
import {
  SECURITY_CONTAINER_PORTS,
  SECURITY_GATEWAY,
  SECURITY_PROFILES,
  SECURITY_SCENARIOS,
  SECURITY_SMOKE,
  buildSecurityCollectorConfig,
  buildSecurityDockerRunArgs,
  buildSecurityProbeMatrix,
  checkGatewayRequest,
} from "../scripts/integration/collector-security-config.mjs";

const hostPorts = {
  plain: { grpc: 24317, http: 24318 },
  tls: { grpc: 25317, http: 25318 },
  mtls: { grpc: 26317, http: 26318 },
  hostname: { grpc: 27317, http: 27318 },
};

const gateway = { port: 24443, token: "test-token", apiKey: "test-api-key" };

function kv(key, value) {
  return { key, value };
}

function resource(serviceName) {
  return { attributes: [kv("service.name", { stringValue: serviceName })] };
}

function exampleFile(name) {
  return fileURLToPath(new URL(`../examples/collector/${name}`, import.meta.url));
}

test("security collector config wires plaintext, TLS, mTLS, and hostname receivers", () => {
  const config = parseYaml(buildSecurityCollectorConfig({ certsDir: "/smoke/certs", outDir: "/smoke/out" }));
  assert.deepEqual(Object.keys(config.receivers).sort(), ["otlp/hostname", "otlp/mtls", "otlp/plain", "otlp/tls"]);

  const plain = config.receivers["otlp/plain"].protocols;
  assert.equal(plain.grpc.endpoint, `0.0.0.0:${SECURITY_CONTAINER_PORTS.plain.grpc}`);
  assert.equal(plain.http.endpoint, `0.0.0.0:${SECURITY_CONTAINER_PORTS.plain.http}`);
  assert.equal(plain.grpc.tls, undefined);
  assert.equal(plain.http.tls, undefined);

  for (const profile of ["tls", "mtls", "hostname"]) {
    const protocols = config.receivers[`otlp/${profile}`].protocols;
    for (const key of ["grpc", "http"]) {
      assert.equal(protocols[key].endpoint, `0.0.0.0:${SECURITY_CONTAINER_PORTS[profile][key]}`);
    }
  }

  for (const key of ["grpc", "http"]) {
    const tls = config.receivers["otlp/tls"].protocols[key].tls;
    assert.equal(tls.cert_file, "/smoke/certs/server-cert.pem");
    assert.equal(tls.key_file, "/smoke/certs/server-key.pem");
    assert.equal(tls.client_ca_file, undefined);

    const mtls = config.receivers["otlp/mtls"].protocols[key].tls;
    assert.equal(mtls.cert_file, "/smoke/certs/server-cert.pem");
    assert.equal(mtls.key_file, "/smoke/certs/server-key.pem");
    assert.equal(mtls.client_ca_file, "/smoke/certs/ca-cert.pem");
    assert.equal(mtls.client_auth_type, undefined);

    const hostname = config.receivers["otlp/hostname"].protocols[key].tls;
    assert.equal(hostname.cert_file, "/smoke/certs/localhost-server-cert.pem");
    assert.equal(hostname.key_file, "/smoke/certs/localhost-server-key.pem");
    assert.equal(hostname.client_ca_file, undefined);
  }
});

test("security collector config exports every signal per profile to its own file", () => {
  const config = parseYaml(buildSecurityCollectorConfig({ certsDir: "/certs", outDir: "/out" }));
  const profileNames = SECURITY_PROFILES.map((profile) => profile.name);
  assert.deepEqual(profileNames, ["plain", "tls", "mtls", "hostname"]);

  assert.equal(Object.keys(config.exporters).length, profileNames.length * SIGNAL_KINDS.length);
  assert.equal(Object.keys(config.service.pipelines).length, profileNames.length * SIGNAL_KINDS.length);
  for (const signal of SIGNAL_KINDS) {
    for (const profile of SECURITY_PROFILES) {
      const exporter = config.exporters[`file/${profile.name}-${signal}`];
      assert.equal(exporter.path, `/out/${profile.name}-${signal}.json`);
      assert.equal(exporter.flush_interval, "100ms");
      const pipeline = config.service.pipelines[`${signal}/${profile.name}`];
      assert.deepEqual(pipeline.receivers, [profile.receiver]);
      assert.deepEqual(pipeline.exporters, [`file/${profile.name}-${signal}`]);
    }
  }
});

test("security docker run args publish gRPC and HTTP ports for all four profiles", () => {
  const args = buildSecurityDockerRunArgs({ image: "otel/opentelemetry-collector:0.139.0", name: "security", tempDir: "/tmp/security", hostPorts });
  assert.deepEqual(args.slice(0, 6), ["run", "--detach", "--rm", "--name", "security", "-v"]);
  assert.equal(args[6], "/tmp/security:/smoke");
  const published = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "-p") continue;
    published.push(args[index + 1]);
    index += 1;
  }
  assert.equal(published.length, 8);
  for (const profile of SECURITY_PROFILES) {
    for (const key of ["grpc", "http"]) {
      const mapping = `127.0.0.1:${hostPorts[profile.name][key]}:${SECURITY_CONTAINER_PORTS[profile.name][key]}`;
      assert.ok(published.includes(mapping), `missing port mapping ${mapping}`);
    }
  }
  assert.deepEqual(args.slice(-3), ["otel/opentelemetry-collector:0.139.0", "--config", "/smoke/config.yaml"]);
});

test("security probe matrix pairs positive controls with negative TLS and mTLS cases", () => {
  const matrix = buildSecurityProbeMatrix(hostPorts);
  assert.equal(matrix.length, SECURITY_SCENARIOS.length);
  assert.deepEqual(
    matrix.map((probe) => probe.name),
    [
      "tls-ok-http",
      "mtls-ok-http",
      "hostname-ok-http",
      "tls-wrong-ca-http",
      "tls-wrong-ca-grpc",
      "tls-hostname-mismatch-http",
      "tls-hostname-mismatch-grpc",
      "mtls-missing-client-cert-http",
      "mtls-missing-client-cert-grpc",
      "mtls-wrong-client-cert-http",
      "mtls-wrong-client-cert-grpc",
    ],
  );
  assert.equal(new Set(matrix.map((probe) => probe.name)).size, matrix.length);
  for (const probe of matrix) {
    assert.equal(probe.serviceName, `${SECURITY_SMOKE.servicePrefix}-${probe.name}`);
    assert.equal(probe.workflowId, `wf-${probe.name}`);
    assert.equal(probe.body, `${SECURITY_SMOKE.logBodyPrefix}${probe.name}`);
    assert.equal(probe.headers, undefined);
    assert.equal(probe.expectedGatewayReason, undefined);
    const port = hostPorts[probe.profile][probe.protocol === "grpc" ? "grpc" : "http"];
    assert.equal(probe.endpoint, `https://${probe.name.includes("hostname-mismatch") ? "127.0.0.1" : "localhost"}:${port}`);
    assert.equal(probe.trustedCertificate, probe.name.startsWith("tls-wrong-ca") ? "wrong-ca" : "ca");
  }

  const byName = Object.fromEntries(matrix.map((probe) => [probe.name, probe]));
  assert.equal(byName["tls-ok-http"].clientCertificate, "none");
  assert.equal(byName["mtls-ok-http"].clientCertificate, "valid");
  assert.equal(byName["mtls-missing-client-cert-http"].clientCertificate, "none");
  assert.equal(byName["mtls-wrong-client-cert-http"].clientCertificate, "wrong");
  assert.equal(byName["tls-ok-http"].protocol, "http/protobuf");
  assert.equal(byName["tls-wrong-ca-grpc"].protocol, "grpc");
  assert.equal(byName["tls-ok-http"].expectSuccess, true);
  assert.equal(byName["tls-wrong-ca-http"].expectSuccess, false);
  assert.equal(matrix.filter((probe) => probe.expectSuccess).length, 3);
});

test("gateway scenarios require a bearer token and a custom API key header", () => {
  const matrix = buildSecurityProbeMatrix(hostPorts, gateway);
  assert.equal(matrix.length, SECURITY_SCENARIOS.length + 5);
  assert.deepEqual(
    matrix.map((probe) => probe.name).slice(0, 4),
    ["tls-ok-http", "mtls-ok-http", "hostname-ok-http", "auth-ok-http"],
  );
  assert.deepEqual(
    matrix.map((probe) => probe.name).slice(-4),
    ["bearer-missing-http", "bearer-wrong-http", "api-key-missing-http", "api-key-wrong-http"],
  );

  const byName = Object.fromEntries(matrix.map((probe) => [probe.name, probe]));
  const ok = byName["auth-ok-http"];
  assert.equal(ok.expectSuccess, true);
  assert.equal(ok.profile, "plain");
  assert.equal(ok.protocol, "http/protobuf");
  assert.equal(ok.endpoint, "https://localhost:24443");
  assert.equal(ok.trustedCertificate, "ca");
  assert.equal(ok.clientCertificate, "none");
  assert.equal(ok.expectedGatewayReason, undefined);
  assert.deepEqual(ok.headers, { authorization: "Bearer test-token", "x-openan-api-key": "test-api-key" });

  assert.equal(byName["bearer-missing-http"].expectedGatewayReason, "authorization-missing");
  assert.deepEqual(byName["bearer-missing-http"].headers, { "x-openan-api-key": "test-api-key" });
  assert.equal(byName["bearer-wrong-http"].expectedGatewayReason, "authorization-invalid");
  assert.deepEqual(byName["bearer-wrong-http"].headers, { authorization: "Bearer wrong-token", "x-openan-api-key": "test-api-key" });
  assert.equal(byName["api-key-missing-http"].expectedGatewayReason, "api-key-missing");
  assert.deepEqual(byName["api-key-missing-http"].headers, { authorization: "Bearer test-token" });
  assert.equal(byName["api-key-wrong-http"].expectedGatewayReason, "api-key-invalid");
  assert.deepEqual(byName["api-key-wrong-http"].headers, { authorization: "Bearer test-token", "x-openan-api-key": "wrong-api-key" });

  for (const name of ["bearer-missing-http", "bearer-wrong-http", "api-key-missing-http", "api-key-wrong-http"]) {
    assert.equal(byName[name].expectSuccess, false);
    assert.equal(byName[name].endpoint, "https://localhost:24443");
  }
  assert.equal(matrix.filter((probe) => probe.expectSuccess).length, 4);
});

test("checkGatewayRequest validates the bearer token and the custom API key independently", () => {
  const credentials = { token: SECURITY_GATEWAY.token, apiKey: SECURITY_GATEWAY.apiKey };
  const valid = {
    authorization: `Bearer ${SECURITY_GATEWAY.token}`,
    [SECURITY_GATEWAY.apiKeyHeader]: SECURITY_GATEWAY.apiKey,
  };
  assert.deepEqual(checkGatewayRequest(valid, credentials), { accepted: true });
  assert.deepEqual(checkGatewayRequest({ ...valid, authorization: undefined }, credentials), {
    accepted: false,
    reason: "authorization-missing",
  });
  assert.deepEqual(checkGatewayRequest({ ...valid, authorization: "Bearer wrong" }, credentials), {
    accepted: false,
    reason: "authorization-invalid",
  });
  assert.deepEqual(checkGatewayRequest({ ...valid, authorization: `Basic ${SECURITY_GATEWAY.token}` }, credentials), {
    accepted: false,
    reason: "authorization-invalid",
  });
  assert.deepEqual(checkGatewayRequest({ authorization: valid.authorization }, credentials), {
    accepted: false,
    reason: "api-key-missing",
  });
  assert.deepEqual(checkGatewayRequest({ ...valid, [SECURITY_GATEWAY.apiKeyHeader]: "wrong" }, credentials), {
    accepted: false,
    reason: "api-key-invalid",
  });
  // Header names are case-insensitive and array values are joined per RFC 9110.
  assert.deepEqual(
    checkGatewayRequest({ Authorization: [valid.authorization], "X-Openan-Api-Key": [SECURITY_GATEWAY.apiKey] }, credentials),
    { accepted: true },
  );
  assert.deepEqual(checkGatewayRequest(undefined, credentials), { accepted: false, reason: "authorization-missing" });
  assert.deepEqual(checkGatewayRequest({ authorization: valid.authorization, [SECURITY_GATEWAY.apiKeyHeader]: 42 }, credentials), {
    accepted: false,
    reason: "api-key-invalid",
  });
});

test("collectServiceNames gathers resource service names across all three signals", () => {
  const documents = [
    null,
    "not a document",
    { resourceSpans: [{ resource: resource("svc-trace") }, { resourceSpans: [] }] },
    { resourceLogs: [{ resource: resource("svc-log") }, { resource: {} }] },
    { resourceMetrics: [{ resource: resource("svc-metric") }, { resource: { attributes: [kv("service.name", { intValue: 7 })] } }] },
    { resourceSpans: [{ resource: resource("svc-trace") }] },
  ];
  assert.deepEqual([...collectServiceNames(documents)].sort(), ["svc-log", "svc-metric", "svc-trace"]);
  assert.deepEqual([...collectServiceNames([])], []);
});

test("example plaintext Collector config is valid YAML with all three pipelines", () => {
  const config = parseYaml(readFileSync(exampleFile("collector-config.yaml"), "utf8"));
  assert.deepEqual(Object.keys(config.receivers), ["otlp"]);
  assert.equal(config.receivers.otlp.protocols.grpc.endpoint, "0.0.0.0:4317");
  assert.equal(config.receivers.otlp.protocols.http.endpoint, "0.0.0.0:4318");
  assert.equal(config.receivers.otlp.protocols.grpc.tls, undefined);
  assert.equal(config.receivers.otlp.protocols.http.tls, undefined);
  assert.equal(config.exporters.file.path, "/out/otel-signals.json");
  assert.equal(config.exporters.file.flush_interval, "100ms");
  assert.ok(config.exporters.debug !== undefined);
  for (const signal of ["traces", "metrics", "logs"]) {
    assert.deepEqual(config.service.pipelines[signal].receivers, ["otlp"]);
    assert.deepEqual(config.service.pipelines[signal].processors, ["batch"]);
    assert.deepEqual(config.service.pipelines[signal].exporters, ["debug", "file"]);
  }
});

test("example auth/TLS Collector config wires TLS, bearer auth, and all pipelines", () => {
  const config = parseYaml(readFileSync(exampleFile("collector-auth-tls-config.yaml"), "utf8"));
  assert.equal(config.extensions.bearertokenauth.scheme, "Bearer");
  assert.equal(config.extensions.bearertokenauth.token, "${env:OPENAN_OTLP_TOKEN}");
  assert.deepEqual(config.service.extensions, ["bearertokenauth"]);

  for (const key of ["grpc", "http"]) {
    const protocol = config.receivers.otlp.protocols[key];
    assert.equal(protocol.tls.cert_file, "/etc/otelcol-contrib/certs/server-cert.pem");
    assert.equal(protocol.tls.key_file, "/etc/otelcol-contrib/certs/server-key.pem");
    assert.equal(protocol.tls.client_auth_type, undefined);
    assert.equal(protocol.auth.authenticator, "bearertokenauth");
  }
  assert.equal(config.receivers.otlp.protocols.grpc.endpoint, "0.0.0.0:4317");
  assert.equal(config.receivers.otlp.protocols.http.endpoint, "0.0.0.0:4318");

  assert.equal(config.exporters.file.path, "/out/otel-auth-signals.json");
  assert.equal(config.exporters.file.flush_interval, "100ms");
  for (const signal of ["traces", "metrics", "logs"]) {
    assert.deepEqual(config.service.pipelines[signal].receivers, ["otlp"]);
    assert.deepEqual(config.service.pipelines[signal].processors, ["batch"]);
    assert.deepEqual(config.service.pipelines[signal].exporters, ["file"]);
  }
});
