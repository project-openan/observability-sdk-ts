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

import {
  context,
  ROOT_CONTEXT,
  SpanStatusCode,
  type AttributeValue,
  type Context,
  type Span,
  type SpanContext as OtelSpanContext,
} from "@opentelemetry/api";
import { clean, convertSignal, removeA2aPayloads } from "./_attributes.js";
import type { SignalCatalog, SignalDefinition } from "./definitions.js";
import { describeRejection } from "./validation.js";

export class ObservationSpan {
  private ended = false;

  constructor(
    private readonly span: Span | undefined,
    private readonly spanContext: Context,
    private readonly definition: SignalDefinition | undefined,
    private readonly catalog: SignalCatalog,
    private readonly captureA2aPayloads = true,
    private readonly redactSensitiveData = false,
    private readonly owned = true,
  ) {}

  /** Context containing this span; no-op handles track the active context. */
  get context(): Context {
    return this.definition === undefined ? context.active() : this.spanContext;
  }

  get valid(): boolean {
    return this.span !== undefined;
  }

  get spanContextInfo(): OtelSpanContext | undefined {
    return this.span?.spanContext();
  }

  /** Adds configured attributes; invalid input is rejected atomically and never thrown. */
  attributes(attributes: Readonly<Record<string, unknown>>): void {
    if (!this.span || !this.definition) return;
    try {
      const converted = convertSignal(
        attributes,
        "S",
        this.definition,
        false,
        this.redactSensitiveData,
        this.catalog,
      );
      this.span.setAttributes(removeA2aPayloads(converted, this.captureA2aPayloads, this.catalog));
    } catch (error) {
      console.warn(`Observation span attributes rejected ${describeRejection(error)}`);
    }
  }

  ok(): void {
    if (this.span && !this.ended) this.span.setStatus({ code: SpanStatusCode.OK });
  }

  /**
   * Marks the span as failed. With an Error, adds an "exception" event that
   * contains only exception.type and the cleaned exception.message.
   */
  error(error?: Error): void {
    if (error === undefined) {
      if (this.span && !this.ended) this.span.setStatus({ code: SpanStatusCode.ERROR });
      return;
    }
    if (!(error instanceof Error)) throw new TypeError("error must be an Error");
    if (!this.span || this.ended) return;
    const attributes: Record<string, AttributeValue> = {
      "exception.type": error.constructor?.name || error.name || "Error",
    };
    if (typeof error.message === "string") {
      attributes["exception.message"] = clean(error.message, this.redactSensitiveData);
    }
    this.span.addEvent("exception", attributes);
    this.span.setStatus({ code: SpanStatusCode.ERROR });
  }

  /** Runs a synchronous or asynchronous callback with this span active. */
  makeCurrent<T>(callback: () => T): T {
    return context.with(this.context, callback);
  }

  /** Ends an owned span once; borrowed handles never end their underlying span. */
  close(): void {
    if (!this.owned || this.ended || !this.span) return;
    this.ended = true;
    this.span.end();
  }

  /** Ends this span. Calling it more than once has no effect. */
  end(): void {
    this.close();
  }
}

/** Creates an invalid handle that preserves the caller's active context. */
export function noopObservationSpan(catalog: SignalCatalog): ObservationSpan {
  return new ObservationSpan(undefined, ROOT_CONTEXT, undefined, catalog, false, false, true);
}
