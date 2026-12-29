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

import { Role, TaskState } from "@a2a-js/sdk";

/** A2A operations handled by the adapter; names match the official SDK method names. */
export const A2A_OPERATIONS = [
  "SendMessage",
  "SendStreamingMessage",
  "GetTask",
  "ListTasks",
  "CancelTask",
  "CreateTaskPushNotificationConfig",
  "GetTaskPushNotificationConfig",
  "ListTaskPushNotificationConfigs",
  "DeleteTaskPushNotificationConfig",
  "GetExtendedAgentCard",
  "SubscribeToTask",
] as const;

export type A2AOperation = (typeof A2A_OPERATIONS)[number];

export type A2ASide = "client" | "server";

const OPERATION_SET: ReadonlySet<string> = new Set(A2A_OPERATIONS);
const STREAMING_OPERATIONS: ReadonlySet<string> = new Set(["SendStreamingMessage", "SubscribeToTask"]);
/** Core trace names that only accept CLIENT spans. */
const CLIENT_ONLY_OPERATIONS: ReadonlySet<string> = new Set(["GetExtendedAgentCard"]);
/** Core trace names that accept A2A-T extension attributes. */
const EXTENSION_OPERATIONS: ReadonlySet<string> = new Set(["SendMessage", "SendStreamingMessage"]);

/**
 * A2A protocol attribute whitelist, mirroring `traces.a2a.span_attributes.allowed`
 * in the core signal catalog (`src/config/a2at.yaml`, version 1.0.0). The core
 * rejects the whole attribute set when one name is not allowed, so only these
 * names are ever passed. The catalog's allowed list also mentions
 * `gen_ai.agent.name` and `gen_ai.response.model`, which have no attribute
 * definition and are rejected by the core; they are intentionally omitted.
 */
export const A2A_SPAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  "operation.name",
  "task_id",
  "context_id",
  "message_id",
  "role",
  "extensions",
  "parts.number",
  "config_id",
  "request",
  "response",
  "error.type",
  "gen_ai.provider.name",
  "gen_ai.operation.name",
  "gen_ai.agent.id",
  "gen_ai.agent.version",
  "push_notification.event_kind",
  "transport",
  "protocol.version",
  "usage.input_tokens",
  "usage.output_tokens",
]);

/** Stream-event attribute whitelist, mirroring `traces.a2a.stream_event_attributes.allowed`. */
export const A2A_STREAM_EVENT_ATTRIBUTES: ReadonlySet<string> = new Set([
  "operation.name",
  "task_id",
  "context_id",
  "message_id",
  "role",
  "extensions",
  "parts.number",
  "config_id",
  "request",
  "response",
  "error.type",
  "streaming-event",
  "gen_ai.provider.name",
  "gen_ai.operation.name",
  "gen_ai.agent.id",
  "gen_ai.agent.version",
  "task.status.state",
  "artifact.name",
  "artifact.append",
  "artifact.last_chunk",
  "transport",
  "protocol.version",
  "usage.input_tokens",
  "usage.output_tokens",
]);

/**
 * Parent-call attributes copied into SERVER stream-event spans, mirroring the
 * Java adapter's COMMON whitelist. `gen_ai.agent.name` and
 * `gen_ai.response.model` are omitted for the same reason as on call spans.
 */
const A2A_SERVER_EVENT_PARENT_ATTRIBUTES: ReadonlySet<string> = new Set([
  "operation.name",
  "task_id",
  "context_id",
  "message_id",
  "role",
  "extensions",
  "parts.number",
  "config_id",
  "request",
  "response",
  "error.type",
  "gen_ai.provider.name",
  "gen_ai.operation.name",
  "gen_ai.agent.id",
  "gen_ai.agent.version",
  "transport",
  "protocol.version",
  "usage.input_tokens",
  "usage.output_tokens",
]);

interface ExtensionDefinition {
  readonly allowed: ReadonlySet<string>;
  readonly required: readonly string[];
}

/** A2A-T extension attribute whitelists from the core catalog's `extensions` section. */
const EXTENSIONS: Readonly<Record<string, ExtensionDefinition>> = {
  "task-t": {
    allowed: new Set(["extension.name", "task.type", "task.object", "task.status"]),
    required: ["extension.name", "task.type"],
  },
  "negotiation-t": {
    allowed: new Set([
      "extension.name",
      "negotiation.id",
      "negotiation.round",
      "negotiation.total_rounds",
      "negotiation.result",
      "negotiation.performative",
    ]),
    required: ["extension.name"],
  },
  "notification-t": {
    allowed: new Set([
      "extension.name",
      "notification.topic",
      "push.notification.url",
      "notification.result",
    ]),
    required: ["extension.name"],
  },
  "authorization-t": {
    allowed: new Set([
      "extension.name",
      "authorization.stage",
      "authorization.policy.operation.type",
      "authorization.result",
    ]),
    required: ["extension.name"],
  },
};

/** Stream events whose trace name merges extension attributes in the core catalog. */
const STREAM_EVENT_ATTRIBUTES_WITH_EXTENSION: ReadonlySet<string> = new Set([
  ...A2A_STREAM_EVENT_ATTRIBUTES,
  "extension.name",
]);

export function isSupportedOperation(method: string): method is A2AOperation {
  return OPERATION_SET.has(method);
}

export function isStreamingOperation(operation: A2AOperation): boolean {
  return STREAMING_OPERATIONS.has(operation);
}

/** Whether the core catalog accepts a span of this side for the operation. */
export function supportsSide(operation: A2AOperation, side: A2ASide): boolean {
  return side === "client" || !CLIENT_ONLY_OPERATIONS.has(operation);
}

const ROLE_NAMES: ReadonlyMap<number, string> = new Map([
  [Role.ROLE_USER, "user"],
  [Role.ROLE_AGENT, "agent"],
]);

/** Mirrors the Java adapter: TaskState names lose the TASK_STATE_ prefix and are lower-cased. */
const TASK_STATE_NAMES: ReadonlyMap<number, string> = new Map([
  [TaskState.TASK_STATE_SUBMITTED, "submitted"],
  [TaskState.TASK_STATE_WORKING, "working"],
  [TaskState.TASK_STATE_COMPLETED, "completed"],
  [TaskState.TASK_STATE_FAILED, "failed"],
  [TaskState.TASK_STATE_CANCELED, "canceled"],
  [TaskState.TASK_STATE_INPUT_REQUIRED, "input_required"],
  [TaskState.TASK_STATE_REJECTED, "rejected"],
  [TaskState.TASK_STATE_AUTH_REQUIRED, "auth_required"],
]);

/**
 * Protocol-identity attributes of a request. Only identifiers and structural
 * counts are mapped; message parts, metadata and tenant values are never read.
 */
export function requestAttributes(operation: string, request: unknown): Record<string, unknown> {
  const attributes: Record<string, unknown> = {};
  const payload = asRecord(request);
  if (payload === undefined) return attributes;
  switch (operation) {
    case "SendMessage":
    case "SendStreamingMessage":
      addMessageAttributes(attributes, payload.message);
      break;
    case "GetTask":
    case "CancelTask":
    case "SubscribeToTask":
      putText(attributes, "task_id", payload.id);
      break;
    case "ListTasks":
      putText(attributes, "context_id", payload.contextId);
      break;
    case "CreateTaskPushNotificationConfig":
    case "GetTaskPushNotificationConfig":
    case "DeleteTaskPushNotificationConfig":
      putText(attributes, "task_id", payload.taskId);
      putText(attributes, "config_id", payload.id);
      break;
    case "ListTaskPushNotificationConfigs":
      putText(attributes, "task_id", payload.taskId);
      break;
    default:
      // GetExtendedAgentCard carries no protocol identity attributes.
      break;
  }
  return attributes;
}

/**
 * Attributes of one streaming event. `event` is the official `StreamResponse`
 * wrapper; unknown payload kinds still produce an `operation.name`-only set.
 */
export function eventAttributes(operation: string, event: unknown): Record<string, unknown> {
  const attributes: Record<string, unknown> = { "operation.name": operation };
  const wrapper = asRecord(event);
  const payload = asRecord(wrapper?.payload);
  if (payload === undefined) return attributes;
  const value = payload.value;
  switch (typeof payload.$case === "string" ? payload.$case : undefined) {
    case "task": {
      const task = asRecord(value);
      if (task === undefined) break;
      attributes["streaming-event"] = "Task";
      putText(attributes, "task_id", task.id);
      putText(attributes, "context_id", task.contextId);
      addStatusAttributes(attributes, task.status);
      break;
    }
    case "message":
      attributes["streaming-event"] = "Message";
      addMessageAttributes(attributes, value);
      break;
    case "statusUpdate": {
      const update = asRecord(value);
      if (update === undefined) break;
      attributes["streaming-event"] = "TaskStatusUpdateEvent";
      putText(attributes, "task_id", update.taskId);
      putText(attributes, "context_id", update.contextId);
      addStatusAttributes(attributes, update.status);
      break;
    }
    case "artifactUpdate": {
      const update = asRecord(value);
      if (update === undefined) break;
      attributes["streaming-event"] = "TaskArtifactUpdateEvent";
      putText(attributes, "task_id", update.taskId);
      putText(attributes, "context_id", update.contextId);
      const artifact = asRecord(update.artifact);
      if (artifact !== undefined) {
        putText(attributes, "artifact.name", artifact.name);
        if (Array.isArray(artifact.parts)) attributes["parts.number"] = artifact.parts.length;
      }
      if (typeof update.append === "boolean") attributes["artifact.append"] = update.append;
      if (typeof update.lastChunk === "boolean") {
        attributes["artifact.last_chunk"] = update.lastChunk;
      }
      break;
    }
    case "messageUpdate": {
      const update = asRecord(value);
      if (update === undefined) break;
      attributes["streaming-event"] = "TaskMessageUpdateEvent";
      putText(attributes, "task_id", update.taskId);
      putText(attributes, "context_id", update.contextId);
      addMessageAttributes(attributes, update.message);
      break;
    }
    case "error": {
      const failure = asRecord(value);
      if (failure === undefined) break;
      attributes["streaming-event"] = "StreamError";
      putText(attributes, "task_id", failure.taskId);
      break;
    }
    default:
      break;
  }
  return attributes;
}

/**
 * Validates the optional `attributeProvider` result for a request span. Returns
 * undefined when any name or required extension field is not in the core
 * catalog; the caller then warns and falls back to protocol attributes only.
 * `undefined` values are ignored so callers can build optional attributes.
 */
export function providerAttributes(
  operation: A2AOperation,
  raw: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw).filter(([, value]) => value !== undefined);
  const keys = new Set(entries.map(([key]) => key));
  const extensionOperation = EXTENSION_OPERATIONS.has(operation);
  if (!extensionOperation || !keys.has("extension.name")) {
    return entries.every(([key]) => A2A_SPAN_ATTRIBUTES.has(key)) ? Object.fromEntries(entries) : undefined;
  }
  const extensionName = raw["extension.name"];
  if (typeof extensionName !== "string") return undefined;
  const definition = EXTENSIONS[extensionName.toLowerCase()];
  if (definition === undefined) return undefined;
  const allowed = new Set([...A2A_SPAN_ATTRIBUTES, ...definition.allowed]);
  if (!entries.every(([key]) => allowed.has(key))) return undefined;
  if (!definition.required.every((key) => keys.has(key))) return undefined;
  return Object.fromEntries(entries);
}

/**
 * Picks the validated provider attributes that a streaming event span accepts.
 * Event spans of `SendStreamingMessage` only accept `extension.name` from the
 * extension whitelist; other events accept protocol event attributes only.
 */
export function providerEventAttributes(
  operation: A2AOperation,
  attributes: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const allowed =
    operation === "SendStreamingMessage"
      ? STREAM_EVENT_ATTRIBUTES_WITH_EXTENSION
      : A2A_STREAM_EVENT_ATTRIBUTES;
  const selected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined && allowed.has(key)) selected[key] = value;
  }
  return selected;
}

/**
 * Selects the recorded parent-call attributes that a SERVER stream-event span
 * inherits. Java copies the request span's attributes intersected with its
 * COMMON set before adding event attributes; client event spans do not
 * inherit parent attributes.
 */
export function inheritedServerEventAttributes(
  attributes: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const inherited: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined && A2A_SERVER_EVENT_PARENT_ATTRIBUTES.has(key)) inherited[key] = value;
  }
  return inherited;
}

/**
 * Copies the W3C trace headers of the official `ServerCallContext.state`
 * "headers" value into a plain lower-cased string map. Only `traceparent` and
 * `tracestate` are read; authorization headers and other values are ignored.
 */
export function normalizeTraceHeaders(headers: unknown): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (!isRecord(headers)) return normalized;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower !== "traceparent" && lower !== "tracestate") continue;
    if (typeof value === "string") {
      normalized[lower] = value;
    } else if (Array.isArray(value)) {
      const values = value.filter((item): item is string => typeof item === "string");
      if (values.length > 0) normalized[lower] = values.join(",");
    }
  }
  return normalized;
}

function addMessageAttributes(target: Record<string, unknown>, value: unknown): void {
  const message = asRecord(value);
  if (message === undefined) return;
  putText(target, "task_id", message.taskId);
  putText(target, "context_id", message.contextId);
  putText(target, "message_id", message.messageId);
  const role = typeof message.role === "number" ? ROLE_NAMES.get(message.role) : undefined;
  if (role !== undefined) target["role"] = role;
  if (Array.isArray(message.parts)) target["parts.number"] = message.parts.length;
  if (Array.isArray(message.extensions)) {
    const extensions = message.extensions.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
    if (extensions.length > 0) target["extensions"] = extensions.join(",");
  }
}

function addStatusAttributes(target: Record<string, unknown>, value: unknown): void {
  const status = asRecord(value);
  if (status === undefined) return;
  const state = typeof status.state === "number" ? TASK_STATE_NAMES.get(status.state) : undefined;
  if (state !== undefined) target["task.status.state"] = state;
}

function putText(target: Record<string, unknown>, name: string, value: unknown): void {
  if (typeof value === "string" && value.trim().length > 0) target[name] = value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
