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
 * Installs the built packages into a clean temporary consumer project and
 * exercises the public TypeScript and ESM entry points.
 *
 * This verifies that the built core and adapter tarballs can be installed
 * together with the published @a2a-js/sdk 1.3.0 package. It does not publish
 * anything to a registry.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_DIR, "..");
const CACHE_DIR = join(PACKAGE_DIR, ".cache");
const PACK_DIR = join(CACHE_DIR, "consumer-pack");

function run(command, args, cwd, options = {}) {
  console.log(`> ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Command failed (exit ${String(result.status)}): ${command} ${args.join(" ")}`);
  }
}

function npm(args, cwd) {
  const execPath = process.env.npm_execpath;
  if (execPath !== undefined && execPath.endsWith(".js")) {
    run(process.execPath, [execPath, ...args], cwd);
  } else {
    run("npm", args, cwd, { shell: process.platform === "win32" });
  }
}

function findTarball(directory, pattern) {
  if (!existsSync(directory)) return undefined;
  const match = readdirSync(directory).find((name) => pattern.test(name));
  return match === undefined ? undefined : join(directory, match);
}

function preparePackages() {
  npm(["run", "build"], REPO_ROOT);
  npm(["run", "build"], PACKAGE_DIR);
  rmSync(PACK_DIR, { recursive: true, force: true });
  mkdirSync(PACK_DIR, { recursive: true });
  npm(["pack", "--pack-destination", PACK_DIR, "--ignore-scripts"], REPO_ROOT);
  npm(["pack", "--pack-destination", PACK_DIR, "--ignore-scripts"], PACKAGE_DIR);
  const coreTarball = findTarball(PACK_DIR, /^openan-observability-sdk-1\.0\.0\.tgz$/);
  const adapterTarball = findTarball(PACK_DIR, /^openan-observability-sdk-a2a-1\.0\.0\.tgz$/);
  if (coreTarball === undefined || adapterTarball === undefined) {
    throw new Error(`Expected core and adapter tarballs in ${PACK_DIR}`);
  }
  return { coreTarball, adapterTarball };
}

const RUNTIME_SMOKE = [
  "import assert from 'node:assert/strict';",
  "import { ObservabilitySdk } from 'openan-observability-sdk';",
  "import { observeA2ATransport } from 'openan-observability-sdk-a2a';",
  "import { Client } from '@a2a-js/sdk/client';",
  "import { Role, TaskState } from '@a2a-js/sdk';",
  "const sdk = ObservabilitySdk.start({",
  "  serviceName: 'consumer-smoke',",
  "  endpoint: 'http://127.0.0.1:1',",
  "  protocol: 'http/protobuf',",
  "  exportTimeoutMillis: 100,",
  "});",
  "const calls = [];",
  "const transport = {",
  "  protocolName: 'JSONRPC',",
  "  protocolVersion: '1.0',",
  "  async sendMessage(params, options) {",
  "    calls.push({ params, options });",
  "    return {",
  "      id: 't1',",
  "      contextId: 'c1',",
  "      status: { state: TaskState.TASK_STATE_COMPLETED },",
  "      artifacts: [],",
  "      history: [],",
  "      metadata: {},",
  "    };",
  "  },",
  "};",
  "const card = {",
  "  name: 'Smoke',",
  "  description: '',",
  "  version: '1.0.0',",
  "  supportedInterfaces: [],",
  "  capabilities: { extensions: [], streaming: false, pushNotifications: false, extendedAgentCard: false },",
  "  defaultInputModes: ['text/plain'],",
  "  defaultOutputModes: ['text/plain'],",
  "  skills: [],",
  "};",
  "const observed = observeA2ATransport(transport, sdk.observe());",
  "const client = new Client(observed, card);",
  "const message = {",
  "  messageId: 'm1',",
  "  contextId: 'c1',",
  "  taskId: '',",
  "  role: Role.ROLE_USER,",
  "  parts: [{ content: { $case: 'text', value: 'hello' }, mediaType: 'text/plain', metadata: {} }],",
  "  metadata: {},",
  "  extensions: [],",
  "  referenceTaskIds: [],",
  "};",
  "await client.sendMessage({ tenant: '', message, configuration: undefined, metadata: {} });",
  "assert.equal(calls.length, 1);",
  "assert.match(calls[0].options.serviceParameters.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);",
  "// The smoke test intentionally uses an unreachable endpoint; the exporter",
  "// failure is expected and must not hide the adapter behavior under test.",
  "await sdk.close().catch(() => undefined);",
  "console.log('consumer runtime smoke passed');",
].join("\n");

const TYPE_SMOKE = [
  "import { ObservabilitySdk } from 'openan-observability-sdk';",
  "import {",
  "  OpenanA2ATransport,",
  "  observeA2ARequestHandler,",
  "  observeA2ATransport,",
  "  observeA2ATransportFactory,",
  "  type A2AObservabilityOptions,",
  "} from 'openan-observability-sdk-a2a';",
  "import type { Transport, TransportFactory } from '@a2a-js/sdk/client';",
  "import type { A2ARequestHandler } from '@a2a-js/sdk/server';",
  "const options: A2AObservabilityOptions = {};",
  "const sdk = ObservabilitySdk.start({ serviceName: 'consumer-typecheck' });",
  "declare const transport: Transport;",
  "declare const factory: TransportFactory;",
  "declare const handler: A2ARequestHandler;",
  "const observedTransport: Transport = observeA2ATransport(transport, sdk.observe(), options);",
  "const observedFactory: TransportFactory = observeA2ATransportFactory(factory, sdk.observe(), options);",
  "const observedHandler: A2ARequestHandler = observeA2ARequestHandler(handler, sdk.observe(), options);",
  "const concrete = new OpenanA2ATransport(transport, sdk.observe());",
  "void [observedTransport, observedFactory, observedHandler, concrete];",
  "void sdk.close();",
].join("\n");

function collectPackageCopies(nodeModulesDir, packageName, found = []) {
  if (!existsSync(nodeModulesDir)) return found;
  const candidate = join(nodeModulesDir, ...packageName.split("/"));
  if (existsSync(join(candidate, "package.json"))) found.push(candidate);
  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".bin") continue;
    const entryDir = join(nodeModulesDir, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of readdirSync(entryDir, { withFileTypes: true })) {
        if (!scoped.isDirectory()) continue;
        const nested = join(entryDir, scoped.name, "node_modules");
        if (existsSync(nested)) collectPackageCopies(nested, packageName, found);
      }
    } else {
      const nested = join(entryDir, "node_modules");
      if (existsSync(nested)) collectPackageCopies(nested, packageName, found);
    }
  }
  return found;
}

function assertSinglePackageCopy(consumerDir, packageName) {
  const copies = collectPackageCopies(join(consumerDir, "node_modules"), packageName);
  if (copies.length !== 1) {
    throw new Error(`Expected one installed ${packageName} copy, found ${copies.length}: ${copies.join(", ")}`);
  }
  console.log(`single ${packageName} copy: ${copies[0]}`);
}

function main() {
  const { coreTarball, adapterTarball } = preparePackages();
  const consumerDir = mkdtempSync(join(tmpdir(), "openan-a2a-consumer-"));
  try {
    writeFileSync(
      join(consumerDir, "package.json"),
      JSON.stringify({ name: "openan-a2a-consumer-smoke", private: true, type: "module" }, null, 2) + "\n",
    );
    npm(
      ["install", "--no-package-lock", "--no-audit", "--no-fund", "@a2a-js/sdk@1.3.0", coreTarball, adapterTarball],
      consumerDir,
    );
    npm(["ls", "@a2a-js/sdk", "openan-observability-sdk", "openan-observability-sdk-a2a"], consumerDir);
    for (const packageName of ["@a2a-js/sdk", "openan-observability-sdk", "openan-observability-sdk-a2a"]) {
      assertSinglePackageCopy(consumerDir, packageName);
    }
    writeFileSync(join(consumerDir, "smoke.mjs"), RUNTIME_SMOKE + "\n");
    writeFileSync(join(consumerDir, "smoke.ts"), TYPE_SMOKE + "\n");
    run(process.execPath, ["smoke.mjs"], consumerDir);
    const tsc = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
    if (existsSync(tsc)) {
      run(
        process.execPath,
        [tsc, "--noEmit", "--strict", "--skipLibCheck", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext", "smoke.ts"],
        consumerDir,
      );
    } else {
      console.warn("TypeScript compiler not found in the repository root; skipping consumer type check.");
    }
    console.log("Consumer tarball smoke test passed with published @a2a-js/sdk 1.3.0.");
  } finally {
    rmSync(consumerDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
