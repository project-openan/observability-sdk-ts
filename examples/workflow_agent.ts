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

import { LogSeverity, ObservabilitySdk, SignalKind } from "openan-observability-sdk";

const sdk = ObservabilitySdk.start({ serviceName: "workflow-agent" });
const observe = sdk.observe();
const workflow = {
  "workflow.id": "wf-001",
  "workflow.type": "fault-diagnosis",
  "workflow.status": "running",
  "workflow.session_id": "session-001",
};
const workflowSpan = observe.trace("workflow", SignalKind.INTERNAL, workflow);

await workflowSpan.makeCurrent(async () => {
  const step = observe.trace("step.collect", SignalKind.INTERNAL, {
    "workflow.step.name": "collect",
    "workflow.step.id": "collect-1",
    "workflow.step.status": "completed",
    "workflow.step.owner_agent": "collector-agent",
  });
  observe.metric("step.duration", 50, { "workflow.step.status": "success", "gen_ai.agent.name": "collector-agent" }, step);
  observe.metric("step.count", 1, { "workflow.step.status": "success", "gen_ai.agent.name": "collector-agent" }, step);
  observe.log("step", LogSeverity.INFO, "Step completed", {
    "workflow.step.name": "collect",
    "workflow.step.id": "collect-1",
    "workflow.step.status": "completed",
    "workflow.step.owner_agent": "collector-agent",
  }, { span: step });
  step.ok();
  step.end();

  const workflowMetricAttributes = { "workflow.type": "fault-diagnosis", "workflow.status": "completed" };
  observe.metric("workflow.duration", 42, workflowMetricAttributes, workflowSpan);
  observe.metric("workflow.count", 1, workflowMetricAttributes, workflowSpan);
  observe.log("workflow", LogSeverity.INFO, "Workflow completed", {
    ...workflow,
    "workflow.status": "completed",
    "business.domain": "network-operations",
  }, { span: workflowSpan });
  workflowSpan.ok();
});

workflowSpan.end();
await sdk.close();
