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

import type { AttributeValue, Attributes } from "@opentelemetry/api";
import { SIGNAL_CATALOG, shortName, type SignalCatalog, type SignalDefinition } from "./definitions.js";
import { ValidationFailure } from "./validation.js";

const A2AT_PREFIX = "gen_ai.agent.a2at.";
const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;
const QUOTED_CREDENTIAL = /((?:token|password|passwd|secret|api[_-]?key|authorization)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi;
const CREDENTIAL = /(bearer\s+)[^\s,;"']+|((?:token|password|passwd|secret|api[_-]?key|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s,;"']+/gi;
const SENSITIVE_KEY = /(?:^|[._-])(?:authorization|token|password|passwd|secret|api[_-]?key)(?:$|[._-])/i;

/**
 * Truncates to 2048 characters and, when redaction is enabled, removes common
 * credentials and URL query/user information. Redaction is opt-in.
 */
export function clean(value: string, redact = true): string {
  return cleanWithLimit(value, 2048, false, redact);
}

/**
 * Payload sanitizer for A2A message bodies and request/response attributes.
 * Retains up to 16384 characters and keeps surrounding quotes when masking.
 */
export function cleanPayload(value: string, redact = true): string {
  return cleanWithLimit(value, 16384, true, redact);
}

function cleanWithLimit(value: string, limit: number, preserveQuotes: boolean, redact: boolean): string {
  if (!redact) return value.length <= limit ? value : value.slice(0, limit);
  const masked = value
    .replace(QUOTED_CREDENTIAL, (_match, prefix: string) => `${prefix}${preserveQuotes ? '"[REDACTED]"' : "[REDACTED]"}`)
    .replace(CREDENTIAL, "$1$2[REDACTED]")
    .replace(URL_PATTERN, (match) => cleanUrl(match));
  return masked.length <= limit ? masked : masked.slice(0, limit);
}

function cleanUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (!parsed.hostname) return "[REDACTED_URL]";
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "[REDACTED_URL]";
  }
}

/** Selects an extension definition from the extension.name attribute, if present. */
export function selectExtension(
  attributes: Readonly<Record<string, unknown>> | null | undefined,
  definitions: ReadonlyMap<string, SignalDefinition>,
  catalog: SignalCatalog = SIGNAL_CATALOG,
): SignalDefinition | undefined {
  const extensionKey = `${catalog.a2a.attributePrefix}extension.name`;
  if (attributes === null || attributes === undefined || typeof attributes !== "object" || Array.isArray(attributes)) {
    throw new ValidationFailure("INVALID_ARGUMENT");
  }
  let found = false;
  let extensionValue: unknown;
  for (const [rawKey, value] of Object.entries(attributes)) {
    if (shortName(rawKey, catalog) === "extension.name") {
      if (found) throw new ValidationFailure("INVALID_VALUE", rawKey);
      found = true;
      extensionValue = value;
    }
  }
  if (!found) return undefined;
  if (typeof extensionValue !== "string") throw new ValidationFailure("INVALID_VALUE", extensionKey);
  const definition = definitions.get(extensionValue.toLowerCase());
  if (!definition) throw new ValidationFailure("INVALID_EXTENSION", extensionKey);
  return definition;
}

/**
 * Validates and converts structured signal attributes, mirroring the Java
 * AttributesConverter. Attributes not present in the schema are rejected.
 */
export function convertAttributes(
  input: Readonly<Record<string, unknown>> | null | undefined,
  signal: "S" | "M" | "L",
  allowed: ReadonlySet<string> | undefined,
  redact: boolean,
  catalog: SignalCatalog = SIGNAL_CATALOG,
): Record<string, AttributeValue> {
  if (input === null || input === undefined || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationFailure("INVALID_ARGUMENT");
  }
  const converted: Record<string, AttributeValue> = {};
  const seen = new Set<string>();
  for (const [rawKey, value] of Object.entries(input)) {
    const key = shortName(rawKey, catalog);
    const definition = catalog.attributes.get(key);
    if (
      typeof rawKey !== "string" ||
      !definition ||
      (rawKey !== key && rawKey !== definition.name) ||
      seen.has(key) ||
      !definition.signals.includes(signal) ||
      (allowed !== undefined && !allowed.has(key))
    ) {
      throw new ValidationFailure("INVALID_ATTRIBUTE", rawKey);
    }
    seen.add(key);
    converted[definition.name] = convertValue(key, value, definition.valueType, definition.values, redact);
  }
  return converted;
}

function convertValue(
  key: string,
  value: unknown,
  valueType: "string" | "integer" | "boolean" | "string_array",
  allowedValues: ReadonlySet<string>,
  redact: boolean,
): AttributeValue {
  if (valueType === "integer") {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new ValidationFailure("INVALID_TYPE", key);
    if (key === "parts.number" && value < 0) throw new ValidationFailure("INVALID_VALUE", key);
    return value;
  }
  if (valueType === "boolean") {
    if (typeof value !== "boolean") throw new ValidationFailure("INVALID_TYPE", key);
    return value;
  }
  if (valueType === "string_array") {
    if (!Array.isArray(value) || value.length === 0) throw new ValidationFailure("INVALID_VALUE", key);
    return value.map((item) => {
      if (typeof item !== "string" || !item.trim()) throw new ValidationFailure("INVALID_VALUE", key);
      return clean(item, redact);
    });
  }
  if (typeof value !== "string") throw new ValidationFailure("INVALID_TYPE", key);
  let result = value;
  if (allowedValues.size > 0) {
    result = value.toLowerCase();
    if (!allowedValues.has(result)) throw new ValidationFailure("INVALID_VALUE", key);
  }
  if (key === "gen_ai.system" && result !== "a2a") throw new ValidationFailure("INVALID_VALUE", key);
  if (key === "operation.name" && !result.trim()) throw new ValidationFailure("INVALID_VALUE", key);
  return key === "request" || key === "response" ? cleanPayload(result, redact) : clean(result, redact);
}

/** Validates attributes against a selected signal definition and its required fields. */
export function convertSignal(
  input: Readonly<Record<string, unknown>> | null | undefined,
  signal: "S" | "M" | "L",
  definition: SignalDefinition,
  requireFields: boolean,
  redact: boolean,
  catalog: SignalCatalog = SIGNAL_CATALOG,
): Record<string, AttributeValue> {
  const attributes = convertAttributes(input, signal, definition.allowed, redact, catalog);
  if (requireFields) {
    for (const key of definition.required) {
      const name = catalog.attributes.get(key)?.name ?? A2AT_PREFIX + key;
      if (!Object.hasOwn(attributes, name)) throw new ValidationFailure("MISSING_REQUIRED_ATTRIBUTE", name);
    }
  }
  const extension = attributes[A2AT_PREFIX + "extension.name"];
  const taskType = attributes[A2AT_PREFIX + "task.type"];
  if (extension !== undefined && extension !== definition.extension) {
    throw new ValidationFailure("INVALID_VALUE", `${A2AT_PREFIX}extension.name`);
  }
  if (taskType !== undefined && typeof taskType === "string" && !taskType.trim()) {
    throw new ValidationFailure("INVALID_VALUE", `${A2AT_PREFIX}task.type`);
  }
  return attributes;
}

/** Omits only the A2A request/response attributes after validating the complete input. */
export function removeA2aPayloads(
  attributes: Record<string, AttributeValue>,
  capture: boolean,
  catalog: SignalCatalog = SIGNAL_CATALOG,
): Record<string, AttributeValue> {
  if (capture) return attributes;
  const requestKey = `${catalog.a2a.attributePrefix}request`;
  const responseKey = `${catalog.a2a.attributePrefix}response`;
  if (!Object.hasOwn(attributes, requestKey) && !Object.hasOwn(attributes, responseKey)) return attributes;
  const filtered: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (key !== requestKey && key !== responseKey) filtered[key] = value;
  }
  return filtered;
}

/**
 * Converts general (non-schema) log attributes. Sensitive keys are masked as a
 * whole value when redaction is enabled; supported types are string, boolean,
 * safe integer, finite number, and string[].
 */
export function convertGeneralLogAttributes(
  input: Readonly<Record<string, unknown>> | null | undefined,
  redact: boolean,
): Attributes {
  if (input === null || input === undefined) return {};
  if (typeof input !== "object" || Array.isArray(input)) throw new ValidationFailure("INVALID_ARGUMENT");
  const converted = Object.create(null) as Record<string, AttributeValue>;
  for (const [key, value] of Object.entries(input)) {
    if (typeof key !== "string" || !key.trim() || value === null || value === undefined) {
      throw new ValidationFailure("INVALID_VALUE", key);
    }
    if (redact && SENSITIVE_KEY.test(key)) {
      converted[key] = "[REDACTED]";
    } else if (typeof value === "string") {
      converted[key] = clean(value, redact);
    } else if (typeof value === "boolean") {
      converted[key] = value;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
        throw new ValidationFailure("INVALID_VALUE", key);
      }
      converted[key] = value;
    } else if (Array.isArray(value)) {
      const cleaned: string[] = [];
      for (const item of value) {
        if (typeof item !== "string") throw new ValidationFailure("INVALID_VALUE", key);
        cleaned.push(clean(item, redact));
      }
      converted[key] = cleaned;
    } else {
      throw new ValidationFailure("INVALID_TYPE", key);
    }
  }
  return converted;
}

export function metricShortName(name: string): string {
  return name.startsWith(A2AT_PREFIX) ? name.slice(A2AT_PREFIX.length) : name;
}
