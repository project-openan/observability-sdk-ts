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

import pino from "pino";
import { ObservabilitySdk, OpenanLogBridge, type LogBridgeRecord } from "openan-observability-sdk";

// Point OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_PROTOCOL at a
// Collector (or change the start() options below) before running this file.
// pino and winston are development dependencies of this repository; an
// application using one of them only needs that logger plus this SDK.

const PINO_LEVELS: Record<number, string> = {
  10: "TRACE",
  20: "DEBUG",
  30: "INFO",
  40: "WARN",
  50: "ERROR",
  60: "FATAL",
};

function severityOf(level: unknown): string {
  if (typeof level === "string") return level;
  if (typeof level === "number") return PINO_LEVELS[level] ?? "TRACE";
  return "TRACE";
}

function bodyOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * A pino destination that turns each JSON log line into an OpenAN log record.
 *
 * pino writes newline-delimited JSON. The destination extracts the pino
 * envelope fields (level, time, msg, marker) and forwards the remaining
 * fields as attributes. The bridge still applies its marker filter and signal
 * validation, so this adapter stays deliberately thin.
 */
class OpenanPinoDestination {
  private readonly bridge: OpenanLogBridge;
  private buffer = "";

  constructor(bridge: OpenanLogBridge) {
    this.bridge = bridge;
  }

  write(chunk: string): void {
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length > 0) this.forward(line);
    }
  }

  private forward(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    const { level, time, msg, marker, ...rest } = record;
    const timestamp = typeof time === "number" && Number.isFinite(time) ? new Date(time) : undefined;
    const entry: LogBridgeRecord = {
      severity: severityOf(level),
      body: bodyOf(msg),
      attributes: rest,
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(typeof marker === "string" ? { marker } : {}),
    };
    this.bridge.emit(entry);
  }
}

const sdk = ObservabilitySdk.start({ serviceName: "pino-log-bridge-example" });
const observe = sdk.observe();

// Structured mode: the marker filter accepts records carrying marker
// "OPENAN", and the "workflow" schema validates the exported attributes.
const workflowBridge = new OpenanLogBridge(observe, {
  eventName: "workflow",
  marker: "OPENAN",
});
const workflowLogger = pino(
  {
    level: "info",
    base: { marker: "OPENAN" },
    formatters: { level: (label) => ({ level: label }) },
  },
  new OpenanPinoDestination(workflowBridge),
);

const workflow = {
  "workflow.id": "wf-001",
  "workflow.type": "fault-diagnosis",
  "workflow.status": "running",
  "business.domain": "network-operations",
};
workflowLogger.info(workflow, "workflow started");

// A child logger can change bindings while keeping the destination. A
// record without the matching marker is dropped by the bridge filter.
const otherLogger = workflowLogger.child({ marker: "OTHER" });
otherLogger.info(workflow, "not exported by the workflow bridge");

// General mode: no marker filter is required when the bridge omits marker.
// This bridge uses its own marker so it only accepts general records.
const appBridge = new OpenanLogBridge(observe, {
  eventName: "app.log",
  general: true,
  marker: "AUDIT",
});
const appLogger = pino(
  {
    level: "info",
    base: { marker: "AUDIT" },
    formatters: { level: (label) => ({ level: label }) },
  },
  new OpenanPinoDestination(appBridge),
);
appLogger.info({ "app.component": "gateway", "http.route": "/workflows" }, "request accepted");
appLogger.error({ "app.component": "gateway", "error.code": "upstream_timeout" }, "request failed");

await sdk.close();
console.log("pino records forwarded to the OpenAN log bridge");
