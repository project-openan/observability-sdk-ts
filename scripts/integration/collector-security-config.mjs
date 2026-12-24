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
 * Pure helpers for the security-focused Collector smoke test. The script
 * `scripts/security-smoke.mjs` uses these to build a Collector configuration
 * with TLS, mTLS, and hostname-specific receivers, to derive positive and
 * negative probe scenarios, and to validate the headers seen by the local
 * authentication gateway. Nothing here touches Docker, the file system, or the
 * network, so it is covered by offline unit tests.
 */

import { SIGNAL_KINDS, SMOKE, dockerRunArgs } from "./collector-config.mjs";

/** Container ports used by the generated security Collector configuration. */
export const SECURITY_CONTAINER_PORTS = Object.freeze({
  plain: Object.freeze({ grpc: 4317, http: 4318 }),
  tls: Object.freeze({ grpc: 5317, http: 5318 }),
  mtls: Object.freeze({ grpc: 6317, http: 6318 }),
  hostname: Object.freeze({ grpc: 7317, http: 7318 }),
});

/**
 * Receiver profiles exercised by the security smoke:
 * - plain: plaintext OTLP (also the upstream of the local auth gateway).
 * - tls: server TLS with a certificate valid for localhost and 127.0.0.1.
 * - mtls: server TLS that requires a client certificate signed by the CA.
 * - hostname: server TLS with a certificate valid for localhost only, used to
 *   prove hostname verification against 127.0.0.1.
 */
export const SECURITY_PROFILES = Object.freeze([
  Object.freeze({ name: "plain", receiver: "otlp/plain" }),
  Object.freeze({ name: "tls", receiver: "otlp/tls", certFile: "server-cert.pem", keyFile: "server-key.pem" }),
  Object.freeze({
    name: "mtls",
    receiver: "otlp/mtls",
    certFile: "server-cert.pem",
    keyFile: "server-key.pem",
    clientCaFile: "ca-cert.pem",
  }),
  Object.freeze({
    name: "hostname",
    receiver: "otlp/hostname",
    certFile: "localhost-server-cert.pem",
    keyFile: "localhost-server-key.pem",
  }),
]);

/** Resource and signal identifiers used by the security smoke. */
export const SECURITY_SMOKE = Object.freeze({
  servicePrefix: "openan-collector-security",
  logBodyPrefix: "collector security ",
});

/** Throwaway credentials checked by the local authentication gateway. */
export const SECURITY_GATEWAY = Object.freeze({
  token: "openan-security-smoke-token",
  apiKey: "openan-security-smoke-api-key",
  authorizationHeader: "authorization",
  apiKeyHeader: "x-openan-api-key",
});

/**
 * Builds the Collector configuration for the security smoke. Every receiver
 * and every signal gets its own `file` exporter (with a short flush interval so
 * results appear promptly), and every receiver is published on a distinct port.
 */
export function buildSecurityCollectorConfig(options = {}) {
  const certsDir = options.certsDir ?? "/certs";
  const outDir = options.outDir ?? "/out";
  const containerPorts = options.containerPorts ?? SECURITY_CONTAINER_PORTS;
  const lines = ["receivers:"];

  for (const profile of SECURITY_PROFILES) {
    const ports = containerPorts[profile.name];
    lines.push(`  ${profile.receiver}:`, "    protocols:");
    for (const key of ["grpc", "http"]) {
      lines.push(`      ${key}:`, `        endpoint: 0.0.0.0:${ports[key]}`);
      if (profile.certFile !== undefined) {
        lines.push(
          "        tls:",
          `          cert_file: ${certsDir}/${profile.certFile}`,
          `          key_file: ${certsDir}/${profile.keyFile}`,
        );
        if (profile.clientCaFile !== undefined) {
          // Collector 0.139.0 rejects `client_auth_type`; setting
          // `client_ca_file` alone enables client certificate verification.
          lines.push(`          client_ca_file: ${certsDir}/${profile.clientCaFile}`);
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

/** Builds `docker run` arguments that publish every security receiver port. */
export function buildSecurityDockerRunArgs(options) {
  return dockerRunArgs({
    ...options,
    profiles: SECURITY_PROFILES,
    containerPorts: options.containerPorts ?? SECURITY_CONTAINER_PORTS,
  });
}

/**
 * Positive controls and negative TLS/mTLS probes. Positive controls prove that
 * each receiver and the certificate material work before the matching negative
 * case is trusted; the negatives must be rejected by the real handshake.
 *
 * `tls: "trusted"` uses the CA that signed the server certificate;
 * `tls: "wrong-ca"` trusts an unrelated CA. `client: "valid"` presents the
 * client certificate signed by the trusted CA; `client: "wrong"` presents one
 * signed by the unrelated CA. `host: "127.0.0.1"` connects by IP to the
 * localhost-only certificate to trigger a hostname mismatch.
 */
export const SECURITY_SCENARIOS = Object.freeze([
  Object.freeze({ name: "tls-ok-http", profile: "tls", protocol: "http/protobuf", tls: "trusted", expectSuccess: true }),
  Object.freeze({ name: "mtls-ok-http", profile: "mtls", protocol: "http/protobuf", tls: "trusted", client: "valid", expectSuccess: true }),
  Object.freeze({ name: "hostname-ok-http", profile: "hostname", protocol: "http/protobuf", tls: "trusted", expectSuccess: true }),
  Object.freeze({ name: "tls-wrong-ca-http", profile: "tls", protocol: "http/protobuf", tls: "wrong-ca", expectSuccess: false }),
  Object.freeze({ name: "tls-wrong-ca-grpc", profile: "tls", protocol: "grpc", tls: "wrong-ca", expectSuccess: false }),
  Object.freeze({
    name: "tls-hostname-mismatch-http",
    profile: "hostname",
    protocol: "http/protobuf",
    tls: "trusted",
    host: "127.0.0.1",
    expectSuccess: false,
  }),
  Object.freeze({
    name: "tls-hostname-mismatch-grpc",
    profile: "hostname",
    protocol: "grpc",
    tls: "trusted",
    host: "127.0.0.1",
    expectSuccess: false,
  }),
  Object.freeze({ name: "mtls-missing-client-cert-http", profile: "mtls", protocol: "http/protobuf", tls: "trusted", expectSuccess: false }),
  Object.freeze({ name: "mtls-missing-client-cert-grpc", profile: "mtls", protocol: "grpc", tls: "trusted", expectSuccess: false }),
  Object.freeze({
    name: "mtls-wrong-client-cert-http",
    profile: "mtls",
    protocol: "http/protobuf",
    tls: "trusted",
    client: "wrong",
    expectSuccess: false,
  }),
  Object.freeze({
    name: "mtls-wrong-client-cert-grpc",
    profile: "mtls",
    protocol: "grpc",
    tls: "trusted",
    client: "wrong",
    expectSuccess: false,
  }),
]);

/**
 * Requests routed through the local authentication gateway. The gateway
 * requires both `Authorization: Bearer <token>` and the custom
 * `x-openan-api-key` header, so the positive case proves that both configured
 * headers reach the gateway and the negative cases isolate each failure mode.
 */
const GATEWAY_SCENARIOS = Object.freeze([
  Object.freeze({
    name: "auth-ok-http",
    headers: (gateway) => ({
      [SECURITY_GATEWAY.authorizationHeader]: `Bearer ${gateway.token}`,
      [SECURITY_GATEWAY.apiKeyHeader]: gateway.apiKey,
    }),
    expectSuccess: true,
  }),
  Object.freeze({
    name: "bearer-missing-http",
    headers: (gateway) => ({ [SECURITY_GATEWAY.apiKeyHeader]: gateway.apiKey }),
    expectSuccess: false,
    expectedGatewayReason: "authorization-missing",
  }),
  Object.freeze({
    name: "bearer-wrong-http",
    headers: (gateway) => ({
      [SECURITY_GATEWAY.authorizationHeader]: "Bearer wrong-token",
      [SECURITY_GATEWAY.apiKeyHeader]: gateway.apiKey,
    }),
    expectSuccess: false,
    expectedGatewayReason: "authorization-invalid",
  }),
  Object.freeze({
    name: "api-key-missing-http",
    headers: (gateway) => ({ [SECURITY_GATEWAY.authorizationHeader]: `Bearer ${gateway.token}` }),
    expectSuccess: false,
    expectedGatewayReason: "api-key-missing",
  }),
  Object.freeze({
    name: "api-key-wrong-http",
    headers: (gateway) => ({
      [SECURITY_GATEWAY.authorizationHeader]: `Bearer ${gateway.token}`,
      [SECURITY_GATEWAY.apiKeyHeader]: "wrong-api-key",
    }),
    expectSuccess: false,
    expectedGatewayReason: "api-key-invalid",
  }),
]);

/**
 * Derives the probe list from the allocated host ports and, when given, the
 * local authentication gateway. Every probe carries the service name, endpoint,
 * TLS material selector, headers, expected outcome, and the workflow/log
 * identifiers used to verify (or prove the absence of) its telemetry.
 */
export function buildSecurityProbeMatrix(hostPorts, gateway) {
  const base = (name, expectSuccess) => ({
    name,
    serviceName: `${SECURITY_SMOKE.servicePrefix}-${name}`,
    expectSuccess,
    workflowId: `${SMOKE.workflowIdPrefix}${name}`,
    body: `${SECURITY_SMOKE.logBodyPrefix}${name}`,
  });

  const matrix = SECURITY_SCENARIOS.map((scenario) => {
    const port = hostPorts[scenario.profile][scenario.protocol === "grpc" ? "grpc" : "http"];
    return {
      ...base(scenario.name, scenario.expectSuccess),
      profile: scenario.profile,
      protocol: scenario.protocol,
      endpoint: `https://${scenario.host ?? "localhost"}:${port}`,
      trustedCertificate: scenario.tls === "wrong-ca" ? "wrong-ca" : "ca",
      clientCertificate: scenario.client ?? "none",
      headers: undefined,
    };
  });

  if (gateway !== undefined) {
    const gatewayProbes = GATEWAY_SCENARIOS.map((scenario) => ({
      ...base(scenario.name, scenario.expectSuccess),
      profile: "plain",
      protocol: "http/protobuf",
      endpoint: `https://localhost:${gateway.port}`,
      trustedCertificate: "ca",
      clientCertificate: "none",
      headers: scenario.headers(gateway),
      expectedGatewayReason: scenario.expectedGatewayReason,
    }));
    const firstNegative = matrix.findIndex((probe) => !probe.expectSuccess);
    const positives = gatewayProbes.filter((probe) => probe.expectSuccess);
    const negatives = gatewayProbes.filter((probe) => !probe.expectSuccess);
    matrix.splice(firstNegative === -1 ? matrix.length : firstNegative, 0, ...positives);
    matrix.push(...negatives);
  }

  return matrix;
}

function readHeader(headers, name) {
  if (headers === null || typeof headers !== "object") return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue;
    if (Array.isArray(value)) return value.join(", ");
    return value === undefined ? undefined : String(value);
  }
  return undefined;
}

/**
 * Validates a request's headers against the local gateway's credentials.
 * Returns `{ accepted: true }` or `{ accepted: false, reason }` where reason is
 * one of `authorization-missing`, `authorization-invalid`, `api-key-missing`,
 * or `api-key-invalid`.
 */
export function checkGatewayRequest(headers, credentials) {
  const authorization = readHeader(headers, SECURITY_GATEWAY.authorizationHeader);
  if (authorization === undefined) return { accepted: false, reason: "authorization-missing" };
  if (authorization !== `Bearer ${credentials.token}`) return { accepted: false, reason: "authorization-invalid" };
  const apiKey = readHeader(headers, SECURITY_GATEWAY.apiKeyHeader);
  if (apiKey === undefined) return { accepted: false, reason: "api-key-missing" };
  if (apiKey !== credentials.apiKey) return { accepted: false, reason: "api-key-invalid" };
  return { accepted: true };
}
