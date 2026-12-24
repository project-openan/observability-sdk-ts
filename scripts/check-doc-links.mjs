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

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_ROOTS = ["README.md", "README.zh-CN.md", "CONTRIBUTING.md", "doc", "a2a", "examples"];
const SKIP_DIRS = new Set([".git", ".cache", ".venv", "build", "coverage", "dist", "node_modules"]);
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

function collectMarkdown(target, files) {
  if (!existsSync(target)) return;
  const stat = statSync(target);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue;
      collectMarkdown(join(target, entry.name), files);
    }
    return;
  }
  if (extname(target).toLowerCase() === ".md") files.add(target);
}

function markdownTargets(line) {
  const targets = [];
  let cursor = 0;
  while (true) {
    const start = line.indexOf("](", cursor);
    if (start === -1) break;
    let j = start + 2;
    while (j < line.length && /\s/.test(line[j])) j += 1;
    let target;
    if (line[j] === "<") {
      const end = line.indexOf(">", j + 1);
      if (end === -1) {
        cursor = start + 2;
        continue;
      }
      target = line.slice(j + 1, end);
      j = end + 1;
    } else {
      const begin = j;
      let depth = 0;
      while (j < line.length) {
        const ch = line[j];
        if (ch === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (ch === "(") depth += 1;
        if (ch === ")") {
          if (depth === 0) break;
          depth -= 1;
        }
        if (/\s/.test(ch) && depth === 0) break;
        j += 1;
      }
      target = line.slice(begin, j);
    }
    while (j < line.length && /\s/.test(line[j])) j += 1;
    if (line[j] === '"' || line[j] === "'") {
      const quote = line[j];
      const end = line.indexOf(quote, j + 1);
      if (end === -1) {
        cursor = start + 2;
        continue;
      }
      j = end + 1;
      while (j < line.length && /\s/.test(line[j])) j += 1;
    }
    if (line[j] === ")") {
      targets.push(target);
      cursor = j + 1;
    } else {
      cursor = start + 2;
    }
  }
  return targets;
}

function extractTargets(line) {
  const targets = markdownTargets(line);
  for (const match of line.matchAll(/^\s{0,3}\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/g)) {
    targets.push(match[1] ?? match[2]);
  }
  for (const match of line.matchAll(/<(?:a\b[^>]*?\bhref|img\b[^>]*?\bsrc)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi)) {
    targets.push(match[1] ?? match[2]);
  }
  return targets;
}

function scanFile(file, errors) {
  let checked = 0;
  const raw = readFileSync(file, "utf8").replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, " "));
  const lines = raw.split(/\r?\n/);
  let fence = null;
  let inPre = false;
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
      continue;
    }
    if (inPre) {
      const close = /<\/pre\s*>/i.exec(line);
      if (!close) continue;
      line = line.slice(close.index + close[0].length);
      inPre = false;
    }
    while (true) {
      const open = /<pre\b/i.exec(line);
      if (!open) break;
      const close = /<\/pre\s*>/i.exec(line.slice(open.index));
      if (close) {
        const end = open.index + close.index + close[0].length;
        line = line.slice(0, open.index) + " ".repeat(end - open.index) + line.slice(end);
      } else {
        line = line.slice(0, open.index);
        inPre = true;
        break;
      }
    }
    line = line.replace(/(`+)(.*?)\1/g, "");
    for (const target of extractTargets(line)) {
      if (!target || target.startsWith("#") || SCHEME.test(target) || target.startsWith("//")) continue;
      checked += 1;
      const location = `${relative(REPO_ROOT, file)}:${index + 1}`;
      const pathPart = target.replace(/[?#].*$/, "");
      if (!pathPart) continue;
      let decoded;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        errors.push(`${location}: invalid URL encoding in link "${target}"`);
        continue;
      }
      if (decoded.startsWith("/") || /^[A-Za-z]:[\\/]/.test(decoded)) {
        errors.push(`${location}: local link must be relative, got "${target}"`);
        continue;
      }
      const resolved = resolve(dirname(file), decoded);
      if (resolved !== REPO_ROOT && !resolved.startsWith(`${REPO_ROOT}${process.platform === "win32" ? "\\" : "/"}`)) {
        errors.push(`${location}: link escapes the repository: "${target}"`);
      } else if (!existsSync(resolved)) {
        errors.push(`${location}: missing local link target "${target}"`);
      }
    }
  }
  return checked;
}

const files = new Set();
for (const root of SCAN_ROOTS) collectMarkdown(join(REPO_ROOT, root), files);
const sortedFiles = [...files].sort();
const errors = [];
let checked = 0;
for (const file of sortedFiles) checked += scanFile(file, errors);
if (errors.length > 0) {
  for (const error of errors) console.error(`[docs] ${error}`);
  console.error(`[docs] Found ${errors.length} broken local link(s) across ${sortedFiles.length} Markdown file(s).`);
  process.exitCode = 1;
} else {
  console.log(`[docs] Checked ${checked} local link(s) across ${sortedFiles.length} Markdown file(s).`);
}
