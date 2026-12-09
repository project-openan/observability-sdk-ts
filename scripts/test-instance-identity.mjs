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

import assert from "node:assert/strict";
import { ObservabilitySdk } from "../dist/sdk.js";

delete process.env.OTEL_RESOURCE_ATTRIBUTES;
const first = ObservabilitySdk.start();
const second = ObservabilitySdk.start();
const identity = first.traceProvider._resource.attributes["service.instance.id"];
assert.notEqual(identity, second.traceProvider._resource.attributes["service.instance.id"]);
assert.equal(identity, first.meterProvider._sharedState.resource.attributes["service.instance.id"]);
await first.close();
await second.close();
process.env.OTEL_RESOURCE_ATTRIBUTES = "service.instance.id=provided";
const configured = ObservabilitySdk.start();
assert.equal(configured.traceProvider._resource.attributes["service.instance.id"], "provided");
await configured.close();
