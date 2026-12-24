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
 * Security-focused real-chain smoke test. A real OpenTelemetry Collector
 * (core distribution) exposes plaintext, server-TLS, mTLS, and
 * localhost-only-certificate OTLP receivers. The script verifies that:
 *
 * - a Collector that is not yet running fails exports quickly and that the
 *   same endpoint recovers once the Collector is up;
 * - the correct server CA, client certificate, and hostname succeed;
 * - a wrong CA, a hostname mismatch, a missing client certificate, and a
 *   client certificate from the wrong CA are rejected without any telemetry
 *   reaching the Collector;
 * - a client certificate/private key mismatch is rejected by the SDK;
 * - `Authorization: Bearer` and a custom `x-openan-api-key` header configured
 *   through `headers` reach a local HTTPS authentication gateway (which
 *   forwards authorized requests to the real Collector's OTLP HTTP receiver);
 *   missing or wrong values are answered with 401 and never forwarded;
 * - `flush()` with a short timeout returns false while a receiver accepts
 *   connections but never responds, and `close()` still finishes in bounded
 *   time.
 *
 * The bearer check uses a local gateway because the cached core Collector
 * image does not ship the contrib `bearertokenauth` extension; see
 * `examples/collector-auth-tls-config.yaml` for the contrib deployment shape.
 *
 * Usage: npm run test:security [-- --keep] [-- --strict]
 *
 * Prerequisites: Docker with the `otel/opentelemetry-collector:0.139.0` image
 * (or OPENAN_COLLECTOR_IMAGE), and OpenSSL (`openssl` on PATH, OPENSSL_BIN, or
 * Git for Windows' bundled openssl). When a prerequisite is missing the script
 * prints `SKIP:` and exits 0 unless `--strict` is given.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogSeverity, ObservabilitySdk, SignalKind } from "../dist/index.js";
import {
  SIGNAL_KINDS,
  SMOKE,
  collectServiceNames,
  parseNdjson,
  summarizeSignals,
} from "./integration/collector-config.mjs";
import {
  SECURITY_GATEWAY,
  SECURITY_PROFILES,
  SECURITY_SMOKE,
  buildSecurityCollectorConfig,
  buildSecurityDockerRunArgs,
  buildSecurityProbeMatrix,
  checkGatewayRequest,
} from "./integration/collector-security-config.mjs";
import {
  allocateHostPorts,
  checkDocker,
  findOpenssl,
  generateCertificates,
  printContainerLogs,
  run,
  skip,
  sleep,
  waitForCollector,
} from "./integration/collector-runtime.mjs";

const IMAGE = process.env.OPENAN_COLLECTOR_IMAGE ?? "otel/opentelemetry-collector:0.139.0";
const CONFIG_MOUNT = "/smoke";
const ARGS = new Set(process.argv.slice(2));
const KEEP = ARGS.has("--keep");
const STRICT = ARGS.has("--strict") || process.env.OPENAN_SMOKE_STRICT === "1";
const METRIC_INTERVAL_MILLIS = 250;
const EXPORT_TIMEOUT_MILLIS = 2500;
const FLUSH_TIMEOUT_MILLIS = 6000;
const SHORT_FLUSH_TIMEOUT_MILLIS = 300;
const READY_TIMEOUT_MILLIS = 30000;
const OUTPUT_TIMEOUT_MILLIS = 20000;
const SETTLE_MILLIS = 750;
const UNAVAILABLE_MAX_MILLIS = 3000;
const SHORT_FLUSH_MAX_MILLIS = 2000;
const CLOSE_MAX_MILLIS = 5000;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function totalFailures(failures) {
  return failures.trace + failures.metric + failures.log;
}

function readDocuments(outDir, profile) {
  const documents = [];
  for (const signal of SIGNAL_KINDS) {
    const file = join(outDir, `${profile}-${signal}.json`);
    if (existsSync(file)) documents.push(...parseNdjson(readFileSync(file, "utf8")));
  }
  return documents;
}

function readAllDocuments(outDir) {
  return SECURITY_PROFILES.flatMap((profile) => readDocuments(outDir, profile.name));
}

function buildProbeConfig(probe, tlsMaterial) {
  const config = {
    serviceName: probe.serviceName,
    endpoint: probe.endpoint,
    protocol: probe.protocol,
    metricIntervalMillis: METRIC_INTERVAL_MILLIS,
    exportTimeoutMillis: EXPORT_TIMEOUT_MILLIS,
    spanBatch: { scheduleDelayMillis: 50, exportTimeoutMillis: EXPORT_TIMEOUT_MILLIS },
    logBatch: { scheduleDelayMillis: 50, exportTimeoutMillis: EXPORT_TIMEOUT_MILLIS },
  };
  if (probe.trustedCertificate === "ca") config.trustedCertificate = tlsMaterial.ca;
  if (probe.trustedCertificate === "wrong-ca") config.trustedCertificate = tlsMaterial.wrongCa;
  if (probe.clientCertificate === "valid") {
    config.clientCertificate = tlsMaterial.clientCertificate;
    config.clientPrivateKey = tlsMaterial.clientPrivateKey;
  }
  if (probe.clientCertificate === "wrong") {
    config.clientCertificate = tlsMaterial.wrongClientCertificate;
    config.clientPrivateKey = tlsMaterial.wrongClientPrivateKey;
  }
  if (probe.headers !== undefined) config.headers = probe.headers;
  return config;
}

async function runProbe(probe, tlsMaterial) {
  const sdk = ObservabilitySdk.start(buildProbeConfig(probe, tlsMaterial));
  const started = Date.now();
  try {
    const observe = sdk.observe();
    const traceAttributes = {
      "workflow.id": probe.workflowId,
      "workflow.type": SMOKE.workflowType,
      "workflow.status": "running",
      "workflow.automated": true,
    };
    const doneAttributes = { ...traceAttributes, "workflow.status": "completed" };
    const metricAttributes = {
      "workflow.type": SMOKE.workflowType,
      "workflow.status": "completed",
      "workflow.automated": true,
    };
    const span = observe.trace(SMOKE.traceName, SignalKind.INTERNAL, traceAttributes);
    await span.makeCurrent(async () => {
      observe.log(SMOKE.logEventName, LogSeverity.INFO, probe.body, doneAttributes);
      observe.metric("workflow.count", 1, metricAttributes, span);
      span.ok();
    });
    span.end();
    const flushed = await sdk.flush(FLUSH_TIMEOUT_MILLIS);
    return {
      flushed,
      failures: sdk.exportFailureCounts(),
      elapsedMillis: Date.now() - started,
    };
  } finally {
    await sdk.close();
  }
}

async function waitForSignals(outDir, profile, probe) {
  const deadline = Date.now() + OUTPUT_TIMEOUT_MILLIS;
  let last = { trace: undefined, log: undefined, metric: undefined, metricSamples: 0 };
  while (Date.now() < deadline) {
    last = summarizeSignals(readDocuments(outDir, profile), {
      serviceName: probe.serviceName,
      workflowId: probe.workflowId,
      body: probe.body,
    });
    if (last.trace && last.log && last.metric) return last;
    await sleep(150);
  }
  return last;
}

function verifySignals(probe, signals) {
  const { trace, log, metric } = signals;
  assert(trace !== undefined, `${probe.name}: workflow trace was not exported.`);
  assert(/^[0-9a-f]{32}$/.test(trace.traceId), `${probe.name}: traceId ${trace.traceId} is not 32 hex characters.`);
  assert(/^[0-9a-f]{16}$/.test(trace.spanId), `${probe.name}: spanId ${trace.spanId} is not 16 hex characters.`);
  assert(trace.kind === 1, `${probe.name}: expected an INTERNAL span (kind 1), got ${trace.kind}.`);
  assert(trace.statusCode === 1, `${probe.name}: expected status OK (1), got ${trace.statusCode}.`);
  assert(trace.scopeName === SMOKE.scopeName, `${probe.name}: trace scope ${trace.scopeName} != ${SMOKE.scopeName}.`);
  assert(trace.resource["service.name"] === probe.serviceName, `${probe.name}: trace resource service.name mismatch.`);
  assert(trace.attributes["gen_ai.agent.a2at.workflow.id"] === probe.workflowId, `${probe.name}: trace workflow.id mismatch.`);
  assert(trace.attributes["gen_ai.agent.a2at.workflow.type"] === SMOKE.workflowType, `${probe.name}: trace workflow.type mismatch.`);
  assert(trace.attributes["gen_ai.agent.a2at.workflow.status"] === "running", `${probe.name}: trace workflow.status mismatch.`);
  assert(trace.attributes["gen_ai.agent.a2at.workflow.automated"] === true, `${probe.name}: trace workflow.automated mismatch.`);

  assert(log !== undefined, `${probe.name}: log record was not exported.`);
  assert(log.body === probe.body, `${probe.name}: log body ${JSON.stringify(log.body)} != ${JSON.stringify(probe.body)}.`);
  assert(log.eventName === SMOKE.logEventName, `${probe.name}: log eventName ${log.eventName} != ${SMOKE.logEventName}.`);
  assert(log.severityText === "INFO", `${probe.name}: log severityText ${log.severityText} != INFO.`);
  assert(log.severityNumber === 9, `${probe.name}: log severityNumber ${log.severityNumber} != 9.`);
  assert(log.traceId === trace.traceId, `${probe.name}: log traceId ${log.traceId} is not correlated with the span.`);
  assert(log.spanId === trace.spanId, `${probe.name}: log spanId ${log.spanId} is not correlated with the span.`);
  assert(log.scopeName === SMOKE.scopeName, `${probe.name}: log scope ${log.scopeName} != ${SMOKE.scopeName}.`);
  assert(log.resource["service.name"] === probe.serviceName, `${probe.name}: log resource service.name mismatch.`);
  assert(log.attributes["gen_ai.agent.a2at.workflow.id"] === probe.workflowId, `${probe.name}: log workflow.id mismatch.`);
  assert(log.attributes["gen_ai.agent.a2at.workflow.status"] === "completed", `${probe.name}: log workflow.status mismatch.`);

  assert(metric !== undefined, `${probe.name}: workflow.count metric was not exported.`);
  assert(metric.value >= 1, `${probe.name}: workflow.count value ${metric.value} < 1.`);
  assert(metric.scopeName === SMOKE.scopeName, `${probe.name}: metric scope ${metric.scopeName} != ${SMOKE.scopeName}.`);
  assert(metric.resource["service.name"] === probe.serviceName, `${probe.name}: metric resource service.name mismatch.`);
  assert(metric.attributes["gen_ai.agent.a2at.workflow.type"] === SMOKE.workflowType, `${probe.name}: metric workflow.type mismatch.`);
  assert(metric.attributes["gen_ai.agent.a2at.workflow.status"] === "completed", `${probe.name}: metric workflow.status mismatch.`);
  assert(metric.attributes["gen_ai.agent.a2at.workflow.automated"] === true, `${probe.name}: metric workflow.automated mismatch.`);
  assert(
    !Object.hasOwn(metric.attributes, "gen_ai.agent.a2at.workflow.id"),
    `${probe.name}: metric must not carry the workflow.id attribute.`,
  );
  return `trace=${trace.traceId.slice(0, 8)}.../${trace.spanId} log="${log.body}" INFO metric=${metric.value}`;
}

/**
 * Starts a local HTTPS authentication gateway in front of the Collector's
 * plaintext OTLP HTTP receiver. It validates both the bearer token and the
 * custom `x-openan-api-key` header before forwarding a request upstream, and
 * counts accepted headers and rejection reasons for assertions.
 */
async function startGateway(options) {
  const { port, token, apiKey, cert, key, upstreamPort } = options;
  const stats = { authorized: 0, forwarded: 0, upstreamErrors: 0, rejections: {}, acceptedHeaders: [] };
  const server = createHttpsServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
    const verdict = checkGatewayRequest(req.headers, { token, apiKey });
    if (!verdict.accepted) {
      stats.rejections[verdict.reason] = (stats.rejections[verdict.reason] ?? 0) + 1;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized", reason: verdict.reason }));
      return;
    }
    stats.authorized += 1;
    stats.acceptedHeaders.push({
      [SECURITY_GATEWAY.authorizationHeader]: req.headers[SECURITY_GATEWAY.authorizationHeader],
      [SECURITY_GATEWAY.apiKeyHeader]: req.headers[SECURITY_GATEWAY.apiKeyHeader],
    });
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: upstreamPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, host: `127.0.0.1:${upstreamPort}` },
      },
      (upstreamResponse) => {
        stats.forwarded += 1;
        res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(res);
      },
    );
    upstream.on("error", (error) => {
      stats.upstreamErrors += 1;
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad-gateway", message: error.message }));
    });
    req.on("error", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.keepAliveTimeout = 1000;
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  return {
    port: address.port,
    stats,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}

function plainProbe(name, port) {
  return {
    name,
    profile: "plain",
    protocol: "http/protobuf",
    serviceName: `${SECURITY_SMOKE.servicePrefix}-${name}`,
    endpoint: `http://127.0.0.1:${port}`,
    trustedCertificate: "none",
    clientCertificate: "none",
    headers: undefined,
    expectSuccess: name === "recovery-http",
    workflowId: `${SMOKE.workflowIdPrefix}${name}`,
    body: `${SECURITY_SMOKE.logBodyPrefix}${name}`,
  };
}

/**
 * Proves that flush() reports failure in bounded time while a TCP server
 * accepts connections but never sends a response, and that close() does not
 * hang afterwards. The blackhole listener and its sockets are always closed.
 */
async function checkFlushTimeout() {
  const sockets = new Set();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;
  const closeServer = () =>
    new Promise((done) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => done());
    });
  const sdk = ObservabilitySdk.start({
    serviceName: `${SECURITY_SMOKE.servicePrefix}-flush-timeout`,
    endpoint: `http://127.0.0.1:${port}`,
    protocol: "http/protobuf",
    metricIntervalMillis: METRIC_INTERVAL_MILLIS,
    exportTimeoutMillis: EXPORT_TIMEOUT_MILLIS,
    spanBatch: { scheduleDelayMillis: 50, exportTimeoutMillis: EXPORT_TIMEOUT_MILLIS },
    logBatch: { scheduleDelayMillis: 50, exportTimeoutMillis: EXPORT_TIMEOUT_MILLIS },
  });
  let closed = false;
  try {
    const observe = sdk.observe();
    const attributes = {
      "workflow.id": `${SMOKE.workflowIdPrefix}flush-timeout`,
      "workflow.type": SMOKE.workflowType,
      "workflow.status": "running",
      "workflow.automated": true,
    };
    const span = observe.trace(SMOKE.traceName, SignalKind.INTERNAL, attributes);
    await span.makeCurrent(async () => {
      observe.log(SMOKE.logEventName, LogSeverity.INFO, `${SECURITY_SMOKE.logBodyPrefix}flush-timeout`, {
        ...attributes,
        "workflow.status": "completed",
      });
      observe.metric(
        "workflow.count",
        1,
        { "workflow.type": SMOKE.workflowType, "workflow.status": "completed", "workflow.automated": true },
        span,
      );
      span.ok();
    });
    span.end();

    const flushStarted = Date.now();
    const flushed = await sdk.flush(SHORT_FLUSH_TIMEOUT_MILLIS);
    const flushElapsed = Date.now() - flushStarted;
    assert(flushed === false, "flush-timeout: flush() must return false when the receiver never responds.");
    assert(
      flushElapsed < SHORT_FLUSH_MAX_MILLIS,
      `flush-timeout: flush(${SHORT_FLUSH_TIMEOUT_MILLIS}) took ${flushElapsed} ms; expected a bounded return.`,
    );

    const closeStarted = Date.now();
    await sdk.close();
    closed = true;
    const closeElapsed = Date.now() - closeStarted;
    assert(closeElapsed < CLOSE_MAX_MILLIS, `flush-timeout: close() took ${closeElapsed} ms; expected a bounded close.`);
    return { flushElapsed, closeElapsed };
  } finally {
    if (!closed) await sdk.close().catch(() => {});
    await closeServer();
  }
}

async function main() {
  if (ARGS.has("--help")) {
    console.log("Usage: npm run test:security [-- --keep] [-- --strict]");
    return;
  }
  const dockerProblem = checkDocker(IMAGE);
  if (dockerProblem !== undefined) {
    skip(dockerProblem, STRICT);
    return;
  }
  const opensslBin = findOpenssl();
  if (opensslBin === undefined) {
    skip("OpenSSL was not found. Put `openssl` on PATH, set OPENSSL_BIN, or install Git for Windows.", STRICT);
    return;
  }
  console.log(`Collector image: ${IMAGE}`);
  console.log(`OpenSSL: ${opensslBin}`);

  const tempDir = mkdtempSync(join(tmpdir(), "openan-collector-security-"));
  const certsDir = join(tempDir, "certs");
  const outDir = join(tempDir, "out");
  const containerName = `openan-collector-security-${process.pid}-${Date.now().toString(36)}`;
  let containerStarted = false;
  let gateway;
  const passed = [];
  try {
    mkdirSync(outDir, { recursive: true });
    const tlsMaterial = generateCertificates(opensslBin, certsDir);
    writeFileSync(
      join(tempDir, "config.yaml"),
      buildSecurityCollectorConfig({ certsDir: `${CONFIG_MOUNT}/certs`, outDir: `${CONFIG_MOUNT}/out` }),
    );
    const hostPorts = await allocateHostPorts(SECURITY_PROFILES.map((profile) => profile.name));

    // 1. Nothing listens on the plain HTTP port yet: exports must fail fast.
    const unavailable = plainProbe("unavailable-http", hostPorts.plain.http);
    const unavailableResult = await runProbe(unavailable, tlsMaterial);
    assert(unavailableResult.flushed === false, "unavailable-http: flush must report failure while the Collector is down.");
    assert(totalFailures(unavailableResult.failures) > 0, "unavailable-http: export failures must be counted.");
    assert(
      unavailableResult.elapsedMillis < UNAVAILABLE_MAX_MILLIS,
      `unavailable-http: flush took ${unavailableResult.elapsedMillis} ms; expected a fast failure.`,
    );
    passed.push(unavailable.name);
    console.log(
      `[PASS] ${unavailable.name} (${unavailable.protocol} -> ${unavailable.endpoint}): flush=false in ${unavailableResult.elapsedMillis} ms, failures=${totalFailures(unavailableResult.failures)}`,
    );

    // 2. Local HTTPS authentication gateway in front of the plaintext receiver.
    gateway = await startGateway({
      port: 0,
      token: SECURITY_GATEWAY.token,
      apiKey: SECURITY_GATEWAY.apiKey,
      cert: tlsMaterial.serverCert,
      key: tlsMaterial.serverKey,
      upstreamPort: hostPorts.plain.http,
    });
    console.log(`Auth gateway listening on https://localhost:${gateway.port} -> http://127.0.0.1:${hostPorts.plain.http}`);

    // 3. Start the real Collector and wait for all eight receivers.
    const started = run("docker", buildSecurityDockerRunArgs({ image: IMAGE, name: containerName, tempDir, hostPorts }));
    if (started.status !== 0) {
      throw new Error(`docker run failed: ${(started.stderr || started.stdout || "").trim()}`);
    }
    containerStarted = true;
    console.log(`Collector container ${containerName} started; waiting for ${SECURITY_PROFILES.length * 2} receivers...`);
    await waitForCollector(containerName, hostPorts, READY_TIMEOUT_MILLIS);
    console.log("All receivers are reachable.");

    // 4. Recovery: the same plaintext endpoint that just failed now succeeds.
    const recovery = plainProbe("recovery-http", hostPorts.plain.http);
    const recoveryResult = await runProbe(recovery, tlsMaterial);
    assert(recoveryResult.flushed === true, "recovery-http: flush must succeed once the Collector is running.");
    assert(totalFailures(recoveryResult.failures) === 0, "recovery-http: export failures were reported after recovery.");
    const recoverySignals = await waitForSignals(outDir, recovery.profile, recovery);
    const recoverySummary = verifySignals(recovery, recoverySignals);
    passed.push(recovery.name);
    console.log(`[PASS] ${recovery.name} (${recovery.protocol} -> ${recovery.endpoint}): ${recoverySummary}`);

    // 5. Positive controls, then negative TLS/mTLS and gateway probes.
    const matrix = buildSecurityProbeMatrix(hostPorts, {
      port: gateway.port,
      token: SECURITY_GATEWAY.token,
      apiKey: SECURITY_GATEWAY.apiKey,
    });
    const positiveProbes = matrix.filter((probe) => probe.expectSuccess);
    const negativeProbes = matrix.filter((probe) => !probe.expectSuccess);

    for (const probe of positiveProbes) {
      const forwardedBefore = gateway.stats.forwarded;
      const result = await runProbe(probe, tlsMaterial);
      assert(
        result.flushed === true,
        `${probe.name}: expected flush to succeed, got false (failures=${JSON.stringify(result.failures)}).`,
      );
      assert(totalFailures(result.failures) === 0, `${probe.name}: unexpected export failures ${JSON.stringify(result.failures)}.`);
      if (probe.name === "auth-ok-http") {
        assert(gateway.stats.forwarded > forwardedBefore, "auth-ok-http: the gateway did not forward the request.");
        assert(
          gateway.stats.acceptedHeaders.some(
            (headers) =>
              headers[SECURITY_GATEWAY.authorizationHeader] === `Bearer ${SECURITY_GATEWAY.token}` &&
              headers[SECURITY_GATEWAY.apiKeyHeader] === SECURITY_GATEWAY.apiKey,
          ),
          "auth-ok-http: the gateway did not observe both configured headers.",
        );
      }
      const signals = await waitForSignals(outDir, probe.profile, probe);
      const summary = verifySignals(probe, signals);
      passed.push(probe.name);
      console.log(`[PASS] ${probe.name} (${probe.protocol} -> ${probe.endpoint}): ${summary}`);
    }

    for (const probe of negativeProbes) {
      const rejectedBefore = { ...gateway.stats.rejections };
      const authorizedBefore = gateway.stats.authorized;
      const forwardedBefore = gateway.stats.forwarded;
      const result = await runProbe(probe, tlsMaterial);
      assert(result.flushed === false, `${probe.name}: expected flush to fail, got true.`);
      const failures = totalFailures(result.failures);
      assert(failures > 0, `${probe.name}: expected export failures to be counted.`);
      if (probe.expectedGatewayReason !== undefined) {
        const rejectedAfter = gateway.stats.rejections[probe.expectedGatewayReason] ?? 0;
        assert(
          rejectedAfter > (rejectedBefore[probe.expectedGatewayReason] ?? 0),
          `${probe.name}: the gateway did not reject the request with ${probe.expectedGatewayReason}.`,
        );
        assert(gateway.stats.authorized === authorizedBefore, `${probe.name}: an unauthorized request was accepted.`);
        assert(gateway.stats.forwarded === forwardedBefore, `${probe.name}: an unauthorized request was forwarded.`);
      }
      passed.push(probe.name);
      console.log(
        `[PASS] ${probe.name} (${probe.protocol} -> ${probe.endpoint}): rejected (flush=false, failures=${failures})`,
      );
    }

    // 6. A client certificate paired with a non-matching private key must be
    // rejected by the SDK configuration before any export is attempted.
    const mismatchProbe = {
      serviceName: `${SECURITY_SMOKE.servicePrefix}-mtls-client-key-mismatch`,
      endpoint: `https://localhost:${hostPorts.mtls.http}`,
      protocol: "http/protobuf",
      trustedCertificate: "ca",
      clientCertificate: "valid",
    };
    let mismatchRejected = false;
    try {
      const sdk = ObservabilitySdk.start({
        ...buildProbeConfig(mismatchProbe, tlsMaterial),
        clientPrivateKey: tlsMaterial.mismatchedClientKey,
      });
      await sdk.close();
    } catch (error) {
      mismatchRejected = error instanceof TypeError && /Invalid OTLP TLS configuration/.test(error.message);
    }
    assert(mismatchRejected, "mtls-client-key-mismatch: expected ObservabilitySdk.start to reject the mismatched client key.");
    passed.push("mtls-client-key-mismatch");
    console.log("[PASS] mtls-client-key-mismatch: ObservabilitySdk.start rejected the mismatched client key (TypeError).");

    // 7. A receiver that accepts TCP connections but never responds must make
    // a short flush() return false in bounded time and close() stay bounded.
    const timeoutResult = await checkFlushTimeout();
    passed.push("flush-timeout");
    console.log(
      `[PASS] flush-timeout: flush(${SHORT_FLUSH_TIMEOUT_MILLIS}) returned false in ${timeoutResult.flushElapsed} ms; close() finished in ${timeoutResult.closeElapsed} ms`,
    );

    // 8. None of the rejected scenarios may have reached the Collector.
    await sleep(SETTLE_MILLIS);
    const services = collectServiceNames(readAllDocuments(outDir));
    for (const probe of [...negativeProbes, mismatchProbe]) {
      assert(
        !services.has(probe.serviceName),
        `${probe.name}: rejected telemetry reached the Collector (service ${probe.serviceName} present).`,
      );
    }
    assert(services.has(recovery.serviceName), "recovery-http: positive service is missing from the Collector output.");
    assert(services.has(`${SECURITY_SMOKE.servicePrefix}-auth-ok-http`), "auth-ok-http: positive service is missing from the Collector output.");
    passed.push("rejected-exports-absent");

    console.log(`\nSecurity smoke passed for ${passed.length} checks (${IMAGE}).`);
  } catch (error) {
    if (containerStarted) printContainerLogs(containerName);
    throw error;
  } finally {
    if (gateway !== undefined) await gateway.close().catch(() => {});
    if (containerStarted) {
      const removed = run("docker", ["rm", "--force", containerName]);
      if (removed.status !== 0) {
        console.error(`Warning: could not remove container ${containerName}: ${(removed.stderr || "").trim()}`);
      }
    }
    if (KEEP) {
      console.log(`Kept smoke artifacts in ${tempDir}`);
    } else {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(`Security smoke FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
