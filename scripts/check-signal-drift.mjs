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

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLED_DIR = join(REPO_ROOT, "src", "config");
const JAVA_ROOT = resolve(process.argv[2] ?? process.env.JAVA_SDK_ROOT ?? join(REPO_ROOT, "..", "observability-sdk-java"));
const JAVA_DIR = join(JAVA_ROOT, "observability-sdk", "src", "main", "resources", "observability", "zh");

function yamlFiles(directory) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".yaml"))
    .map((entry) => entry.name)
    .sort();
}

function digest(buffer) {
  return createHash("sha256").update(buffer).digest("hex").slice(0, 12);
}

if (!existsSync(BUNDLED_DIR) || !existsSync(JAVA_DIR)) {
  console.error(`[signals] Missing YAML directory: bundled=${BUNDLED_DIR}, Java=${JAVA_DIR}`);
  console.error("[signals] Usage: node scripts/check-signal-drift.mjs [path-to-observability-sdk-java]");
  process.exit(1);
}

const bundledNames = yamlFiles(BUNDLED_DIR);
const javaNames = yamlFiles(JAVA_DIR);
const expected = new Set(javaNames);
const actual = new Set(bundledNames);
const errors = [];
for (const name of javaNames) {
  if (!actual.has(name)) errors.push(`missing bundled YAML "${name}" (present in Java ${JAVA_DIR})`);
}
for (const name of bundledNames) {
  if (!expected.has(name)) errors.push(`unexpected bundled YAML "${name}" (not present in Java ${JAVA_DIR})`);
}
let matched = 0;
for (const name of bundledNames.filter((name) => expected.has(name))) {
  const bundled = readFileSync(join(BUNDLED_DIR, name));
  const java = readFileSync(join(JAVA_DIR, name));
  if (!bundled.equals(java)) {
    errors.push(`YAML content differs for "${name}": bundled sha256=${digest(bundled)} (${bundled.length} bytes), Java sha256=${digest(java)} (${java.length} bytes)`);
  } else {
    matched += 1;
    console.log(`[signals] ${name}: byte-identical to Java resource`);
  }
}
if (errors.length > 0) {
  for (const error of errors) console.error(`[signals] ${error}`);
  console.error(`[signals] Signal definitions are out of sync with Java (${JAVA_ROOT}).`);
  process.exitCode = 1;
} else {
  console.log(`[signals] Verified ${matched} YAML file(s) against ${JAVA_DIR}.`);
}
