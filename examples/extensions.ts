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

import { LogSeverity, ObservationSpan, ObservabilitySdk, SignalKind } from "openan-observability-sdk";

type Attributes = Record<string, string | number | boolean>;

const sdk = ObservabilitySdk.start({ serviceName: "a2at-extensions-demo" });
const observe = sdk.observe();

function send(
  attributes: Attributes,
  extraLogAttributes: Attributes,
  emitMetrics: (span: ObservationSpan) => void,
): void {
  const span = observe.trace("SendMessage", SignalKind.CLIENT, attributes);
  observe.log(
    "message",
    LogSeverity.INFO,
    `extension sample ${attributes["extension.name"]}`,
    { ...attributes, ...extraLogAttributes },
    { span },
  );
  emitMetrics(span);
  span.ok();
  span.end();
}

send(
  { "extension.name": "task-t", "task.type": "diagnosis", "task.object": "demo-line" },
  {},
  (span) => {
    observe.metric("task.duration", 42, { "task.type": "diagnosis", "task.status": "completed" }, span);
    observe.metric("task.count", 1, { "task.type": "diagnosis", "task.status": "completed" }, span);
  },
);

send(
  {
    "extension.name": "negotiation-t",
    "negotiation.id": "session-1",
    "negotiation.round": 2,
    "negotiation.total_rounds": 3,
    "negotiation.result": "ACCEPT",
    "negotiation.performative": "PROPOSE",
  },
  { "negotiation.max_rounds": 4 },
  (span) => {
    observe.metric("negotiation.rounds", 2, { "negotiation.id": "session-1", "negotiation.result": "accept" }, span);
    observe.metric("negotiation.count", 1, { "negotiation.result": "accept" }, span);
  },
);

send(
  {
    "extension.name": "notification-t",
    "notification.topic": "demo-topic",
    "push.notification.url": "https://user:password@example.com/path?token=secret",
  },
  {},
  (span) => {
    observe.metric("notification.count", 1, { "notification.topic": "demo-topic", "notification.result": "sent" }, span);
  },
);

send(
  { "extension.name": "authorization-t", "authorization.stage": "EXECUTE", "authorization.policy.operation.type": "create" },
  {},
  (span) => {
    const preauthorize = {
      "authorization.stage": "preauthorize",
      "authorization.policy.operation.type": "create",
      "authorization.result": "allowed",
    };
    observe.metric("authorization.count", 1, preauthorize, span);
    observe.metric("authorization.duration", 0.025, preauthorize, span);
    observe.metric(
      "authorization.count",
      1,
      {
        "authorization.stage": "execute",
        "authorization.policy.operation.type": "create",
        "authorization.result": "allowed",
      },
      span,
    );
  },
);

// These samples are rejected with diagnostics and must not be exported.
observe.trace("SendMessage", SignalKind.CLIENT, { "extension.name": "unknown-extension", "task.type": "invalid-marker" }).end();
observe.log("message", LogSeverity.INFO, "invalid-marker", {
  "extension.name": "notification-t",
  "negotiation.id": "invalid-marker",
});
observe.trace("SendMessage", SignalKind.CLIENT, {
  "extension.name": "negotiation-t",
  "negotiation.max_rounds": 999,
}).end();
observe.metric("task.count", 999, { "task.type": "diagnosis", "notification.topic": "invalid-marker" });

if (!(await sdk.flush(10_000))) {
  throw new Error("Flush failed or timed out");
}
await sdk.close();
