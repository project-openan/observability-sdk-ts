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
 * Runtime helpers shared by the Docker-based Collector smoke scripts: Docker
 * and OpenSSL discovery, throwaway certificate generation, free-port
 * allocation, and readiness checks. Everything here touches the host, so it
 * is intentionally kept out of the pure `collector-config` modules that the
 * offline unit tests import.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";

/** Resolves after the given number of milliseconds. */
export const sleep = (millis) => new Promise((resolveSleep) => setTimeout(resolveSleep, millis));

/** Runs a command synchronously and captures its output as UTF-8 text. */
export function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", ...options });
}

/**
 * Reports a missing prerequisite. Prints `SKIP:` and only sets a failing exit
 * code when `--strict` was requested; the smoke scripts then return cleanly.
 */
export function skip(reason, strict = false) {
  console.error(`SKIP: ${reason}`);
  if (strict) {
    console.error("--strict is set, so a missing prerequisite fails the smoke test.");
    process.exitCode = 1;
  }
  return true;
}

/** Finds an OpenSSL binary: OPENSSL_BIN, PATH, Git for Windows, or common paths. */
export function findOpenssl() {
  const candidates = [];
  if (process.env.OPENSSL_BIN) candidates.push(process.env.OPENSSL_BIN);
  candidates.push("openssl");
  if (process.platform === "win32") {
    candidates.push("C:\\Program Files\\Git\\usr\\bin\\openssl.exe");
  }
  candidates.push("/usr/bin/openssl", "/usr/local/bin/openssl");
  for (const candidate of candidates) {
    if (candidate !== "openssl" && !existsSync(candidate)) continue;
    const result = run(candidate, ["version"]);
    if (result.status === 0 && /openssl/i.test(result.stdout ?? "")) return candidate;
  }
  return undefined;
}

/**
 * Verifies Docker is usable and the Collector image is present locally,
 * pulling it only when it is missing. Returns an error message or undefined.
 */
export function checkDocker(image) {
  const version = run("docker", ["version", "--format", "{{.Server.Version}}"]);
  if (version.status !== 0) {
    return `Docker is not available (${(version.stderr || version.stdout || "docker version failed").trim()}).`;
  }
  const inspect = run("docker", ["image", "inspect", image]);
  if (inspect.status !== 0) {
    console.error(`Image ${image} is not cached locally; pulling it...`);
    const pull = run("docker", ["pull", image], { stdio: "inherit" });
    if (pull.status !== 0) return `Could not pull ${image}.`;
  }
  return undefined;
}

function openssl(opensslBin, args, cwd) {
  const result = run(opensslBin, args, { cwd });
  if (result.status !== 0) {
    throw new Error(`openssl ${args[0]} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
}

function writeExtensions(certsDir, fileName, lines) {
  writeFileSync(join(certsDir, fileName), [...lines, ""].join("\n"));
}

function issueCertificate(opensslBin, certsDir, options) {
  openssl(
    opensslBin,
    [
      "req", "-newkey", "rsa:2048", "-nodes", "-sha256",
      "-keyout", options.keyFile, "-out", options.csrFile, "-subj", options.subject,
    ],
    certsDir,
  );
  openssl(
    opensslBin,
    [
      "x509", "-req", "-in", options.csrFile, "-CA", options.caCert, "-CAkey", options.caKey,
      "-CAcreateserial", "-out", options.certFile, "-days", "2", "-sha256", "-extfile", options.extFile,
    ],
    certsDir,
  );
}

/**
 * Generates throwaway certificates in the temporary directory for the
 * Collector smoke tests. Nothing is written to the repository.
 *
 * - `ca-cert.pem` / `ca-key.pem`: the trusted CA.
 * - `wrong-ca-cert.pem` / `wrong-ca-key.pem`: an unrelated CA used to prove
 *   that a client trusting only the wrong CA fails the handshake.
 * - `server-cert.pem` / `server-key.pem`: server certificate for
 *   `localhost` and `127.0.0.1`, signed by the trusted CA.
 * - `localhost-server-cert.pem` / `localhost-server-key.pem`: server
 *   certificate for `localhost` only, used to prove hostname verification.
 * - `client-cert.pem` / `client-key.pem`: client certificate signed by the
 *   trusted CA (accepted by the mTLS receiver).
 * - `wrong-client-cert.pem` / `wrong-client-key.pem`: client certificate
 *   signed by the unrelated CA (rejected by the mTLS receiver).
 * - `mismatched-client-key.pem`: a valid private key that does not match
 *   `client-cert.pem` (rejected by the SDK configuration).
 */
export function generateCertificates(opensslBin, certsDir) {
  mkdirSync(certsDir, { recursive: true });

  const createCa = (keyFile, certFile, subject) => {
    openssl(
      opensslBin,
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "2",
        "-keyout", keyFile, "-out", certFile, "-subj", subject,
        "-addext", "basicConstraints=critical,CA:TRUE",
        "-addext", "keyUsage=critical,keyCertSign,cRLSign",
      ],
      certsDir,
    );
  };
  createCa("ca-key.pem", "ca-cert.pem", "/CN=OpenAN Collector Smoke CA");
  createCa("wrong-ca-key.pem", "wrong-ca-cert.pem", "/CN=OpenAN Collector Smoke Wrong CA");

  writeExtensions(certsDir, "server-ext.cnf", [
    "basicConstraints=CA:FALSE",
    "keyUsage=digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth",
    "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  writeExtensions(certsDir, "localhost-server-ext.cnf", [
    "basicConstraints=CA:FALSE",
    "keyUsage=digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth",
    "subjectAltName=DNS:localhost",
  ]);
  writeExtensions(certsDir, "client-ext.cnf", [
    "basicConstraints=CA:FALSE",
    "keyUsage=digitalSignature",
    "extendedKeyUsage=clientAuth",
  ]);

  issueCertificate(opensslBin, certsDir, {
    keyFile: "server-key.pem",
    csrFile: "server.csr",
    certFile: "server-cert.pem",
    subject: "/CN=localhost",
    caCert: "ca-cert.pem",
    caKey: "ca-key.pem",
    extFile: "server-ext.cnf",
  });
  issueCertificate(opensslBin, certsDir, {
    keyFile: "localhost-server-key.pem",
    csrFile: "localhost-server.csr",
    certFile: "localhost-server-cert.pem",
    subject: "/CN=localhost",
    caCert: "ca-cert.pem",
    caKey: "ca-key.pem",
    extFile: "localhost-server-ext.cnf",
  });
  issueCertificate(opensslBin, certsDir, {
    keyFile: "client-key.pem",
    csrFile: "client.csr",
    certFile: "client-cert.pem",
    subject: "/CN=openan-collector-smoke-client",
    caCert: "ca-cert.pem",
    caKey: "ca-key.pem",
    extFile: "client-ext.cnf",
  });
  issueCertificate(opensslBin, certsDir, {
    keyFile: "wrong-client-key.pem",
    csrFile: "wrong-client.csr",
    certFile: "wrong-client-cert.pem",
    subject: "/CN=openan-collector-smoke-wrong-client",
    caCert: "wrong-ca-cert.pem",
    caKey: "wrong-ca-key.pem",
    extFile: "client-ext.cnf",
  });
  openssl(opensslBin, ["genrsa", "-out", "mismatched-client-key.pem", "2048"], certsDir);

  const file = (name) => join(certsDir, name);
  return {
    ca: file("ca-cert.pem"),
    caKey: file("ca-key.pem"),
    wrongCa: file("wrong-ca-cert.pem"),
    wrongCaKey: file("wrong-ca-key.pem"),
    serverCert: file("server-cert.pem"),
    serverKey: file("server-key.pem"),
    localhostServerCert: file("localhost-server-cert.pem"),
    localhostServerKey: file("localhost-server-key.pem"),
    clientCertificate: file("client-cert.pem"),
    clientPrivateKey: file("client-key.pem"),
    wrongClientCertificate: file("wrong-client-cert.pem"),
    wrongClientPrivateKey: file("wrong-client-key.pem"),
    mismatchedClientKey: file("mismatched-client-key.pem"),
  };
}

/** Asks the OS for a free loopback TCP port. */
export function freePort() {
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

/** Allocates one gRPC and one HTTP host port for every named profile. */
export async function allocateHostPorts(profiles) {
  const ports = {};
  for (const profile of profiles) {
    ports[profile] = {};
    for (const key of ["grpc", "http"]) ports[profile][key] = await freePort();
  }
  return ports;
}

/** Returns true when a TCP connection to the loopback port succeeds quickly. */
export function canConnect(port) {
  return new Promise((resolveConnect) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveConnect(value);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** Returns true while the named Docker container reports Running=true. */
export function containerRunning(name) {
  const result = run("docker", ["inspect", "--format", "{{.State.Running}}", name]);
  return result.status === 0 && result.stdout.trim() === "true";
}

/** Prints the tail of a container's logs to stderr for failure diagnosis. */
export function printContainerLogs(name, tail = 60) {
  const logs = run("docker", ["logs", "--tail", String(tail), name]);
  const text = `${logs.stdout ?? ""}${logs.stderr ?? ""}`.trim();
  if (text !== "") console.error(`--- docker logs (${name}) ---\n${text}\n--- end docker logs ---`);
}

/**
 * Waits until every host port published for every profile accepts a TCP
 * connection, failing fast if the container exits early.
 */
export async function waitForCollector(name, hostPorts, timeoutMillis) {
  const deadline = Date.now() + timeoutMillis;
  const ports = [];
  for (const profile of Object.keys(hostPorts)) {
    for (const key of ["grpc", "http"]) {
      if (typeof hostPorts[profile]?.[key] === "number") ports.push(hostPorts[profile][key]);
    }
  }
  while (Date.now() < deadline) {
    const states = await Promise.all(ports.map((port) => canConnect(port)));
    if (states.every(Boolean)) return;
    if (!containerRunning(name)) {
      printContainerLogs(name);
      throw new Error("Collector container exited before its receivers became reachable.");
    }
    await sleep(250);
  }
  printContainerLogs(name);
  throw new Error(`Collector receivers were not reachable within ${timeoutMillis} ms.`);
}
