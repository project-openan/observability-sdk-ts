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

import { ObservabilitySdk, OpenanLogBridge } from "openan-observability-sdk";

// Point OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_PROTOCOL at a
// Collector (or change the start() options below) before running this file.
const sdk = ObservabilitySdk.start({ serviceName: "log-bridge-example" });
const observe = sdk.observe();

// Structured mode. Only records whose marker equals "OPENAN" reach the SDK;
// attributes are validated against the configured "workflow" signal rules.
const structured = new OpenanLogBridge(observe, {
  eventName: "workflow",
  marker: "OPENAN",
});

const workflow = {
  "workflow.id": "wf-001",
  "workflow.type": "fault-diagnosis",
  "workflow.status": "running",
  "business.domain": "network-operations",
};

// Convenience methods attach the configured marker by default, so they pass
// the bridge's own filter.
structured.info("workflow started", workflow);

// emit() accepts records produced by any logging framework. A record whose
// marker does not match is dropped before it reaches the SDK.
const filtered = structured.emit({ severity: "INFO", body: "not exported", marker: "OTHER" });
console.log(`marker mismatch accepted=${filtered}`); // false

// MDC-style attributes: traceId/spanId are always removed from the exported
// attributes. A valid lowercase W3C pair becomes a remote sampled span context
// attached to the log, so the record correlates with that trace even when no
// span is active locally.
const accepted = structured.emit({
  severity: "INFO",
  body: "workflow step completed",
  attributes: {
    ...workflow,
    "workflow.status": "completed",
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "00f067aa0ba902b7",
  },
  marker: "OPENAN",
});
console.log(`remote trace accepted=${accepted}`); // true

// General mode: no marker filter, no signal schema. Timestamp and exception
// are forwarded to the general log record; unknown severities map to TRACE.
const general = new OpenanLogBridge(observe, {
  eventName: "app.request",
  general: true,
});

general.error("request failed", { "app.component": "gateway" }, {
  timestamp: new Date(),
  exception: new Error("upstream timed out"),
});

general.trace("cache lookup", { "app.component": "gateway" });

// A real adapter would simply forward its framework's log events here, e.g.
// `bridge.emit({ severity: level.name, body: message, attributes: mdc, marker })`.
await sdk.close();
