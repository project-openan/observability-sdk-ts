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

import winston from "winston";
import Transport from "winston-transport";
import { ObservabilitySdk, OpenanLogBridge, type LogBridgeRecord } from "openan-observability-sdk";

// Point OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_PROTOCOL at a
// Collector (or change the start() options below) before running this file.
// pino and winston are development dependencies of this repository; an
// application using one of them only needs that logger plus this SDK.

function bodyOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function dateOf(value: unknown): Date | undefined {
  if (value instanceof Date) return Number.isNaN(value.valueOf()) ? undefined : value;
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? undefined : date;
}

/**
 * A winston transport that forwards each info object to an OpenAN log bridge.
 *
 * winston adds its envelope fields to the info object; they are removed before
 * the rest is passed as attributes. The callback is always invoked so winston
 * can finish the write even when the bridge drops a record.
 */
class OpenanWinstonTransport extends Transport {
  private readonly bridge: OpenanLogBridge;

  constructor(bridge: OpenanLogBridge) {
    super({});
    this.bridge = bridge;
  }

  log(info: Record<string, unknown>, callback: () => void): void {
    try {
      const { level, message, marker, timestamp, ...rest } = info;
      const attributes: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rest)) {
        if (value !== undefined) attributes[key] = value;
      }
      const time = dateOf(timestamp);
      const entry: LogBridgeRecord = {
        severity: typeof level === "string" ? level : "TRACE",
        body: bodyOf(message),
        attributes,
        ...(time !== undefined ? { timestamp: time } : {}),
        ...(typeof marker === "string" ? { marker } : {}),
      };
      this.bridge.emit(entry);
    } finally {
      callback();
    }
  }
}

const sdk = ObservabilitySdk.start({ serviceName: "winston-log-bridge-example" });
const observe = sdk.observe();

// Structured mode: defaultMeta carries the marker that the bridge requires.
const workflowBridge = new OpenanLogBridge(observe, {
  eventName: "workflow",
  marker: "OPENAN",
});
const workflowLogger = winston.createLogger({
  level: "info",
  defaultMeta: { marker: "OPENAN" },
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console(), new OpenanWinstonTransport(workflowBridge)],
});

const workflow = {
  "workflow.id": "wf-002",
  "workflow.type": "fault-diagnosis",
  "workflow.status": "running",
  "business.domain": "network-operations",
};
workflowLogger.info("workflow started", workflow);

// The marker can also be overridden per log call; the bridge drops records
// whose marker does not match its configured value.
workflowLogger.info("not exported by the workflow bridge", { ...workflow, marker: "OTHER" });

// General mode: the bridge forwards event timestamp and arbitrary attributes
// without validating a signal schema.
const appBridge = new OpenanLogBridge(observe, {
  eventName: "app.log",
  general: true,
  marker: "AUDIT",
});
const appLogger = winston.createLogger({
  level: "info",
  defaultMeta: { marker: "AUDIT" },
  format: winston.format.combine(winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console(), new OpenanWinstonTransport(appBridge)],
});
appLogger.info("request accepted", { "app.component": "gateway", "http.route": "/workflows" });
appLogger.error("request failed", { "app.component": "gateway", "error.code": "upstream_timeout" });

workflowLogger.close();
appLogger.close();
await sdk.close();
console.log("winston records forwarded to the OpenAN log bridge");
