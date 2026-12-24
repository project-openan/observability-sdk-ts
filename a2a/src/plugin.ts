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

import { context, ROOT_CONTEXT, type Context } from "@opentelemetry/api";
import type {
  A2APlugin,
  ClientRequest,
  ClientResponse,
  ServerRequest,
  ServerResponse,
} from "@a2a-js/sdk/plugins";
import {
  Observability,
  SignalKind,
  TraceContextPropagation,
  type ObservationSpan,
} from "openan-observability-sdk";
import {
  eventAttributes,
  inheritedServerEventAttributes,
  isStreamingOperation,
  isSupportedOperation,
  normalizeTraceHeaders,
  providerAttributes,
  providerEventAttributes,
  requestAttributes,
  supportsSide,
  type A2AOperation,
  type A2ASide,
} from "./mapping.js";

/** Optional hooks for application-known A2A-T attributes and response enrichment. */
export interface A2AObservabilityOptions {
  /**
   * Returns extra span attributes for a protocol operation. Called once per
   * call, before its main span is created, with the operation name, the
   * request payload and the side. The result is merged into the request span
   * and, where the core catalog allows it, into its `-event` child spans.
   * Unknown names, unavailable extension fields or a thrown error are logged
   * and ignored; the operation then uses protocol attributes only.
   */
  attributeProvider?: (
    operation: string,
    request: unknown,
    side: "client" | "server",
  ) => Readonly<Record<string, unknown>> | undefined;
  /**
   * Observes a response while its span is still open. Called per stream event
   * (`<operation>-event`), at the end of a stream (`<operation>-end` and the
   * main span), and for a successful unary result (the main span). Exceptions
   * are logged and never change the A2A result. The observer may add
   * attributes, but must not close the supplied span; the plugin owns it.
   */
  responseObserver?: (
    operation: string,
    request: unknown,
    response: unknown,
    span: ObservationSpan,
  ) => void;
}

interface CallState {
  readonly operation: A2AOperation;
  readonly side: A2ASide;
  readonly payload: unknown;
  readonly span: ObservationSpan;
  readonly startedAt: number;
  readonly streaming: boolean;
  readonly provided: Readonly<Record<string, unknown>>;
  readonly acceptedAttributes: Readonly<Record<string, unknown>>;
  lastEvent: unknown;
  sawDone: boolean;
  finished: boolean;
}

const CLIENT_DURATION_METRIC = "gen_ai.client.operation.duration";
const STREAMING_DURATION_METRIC = "gen_ai.agent.a2a.streaming.duration";
const CANCELLATION_ERROR_TYPE = "CancellationException";
const WARNING_PREFIX = "OpenAN A2A observability: ";

/**
 * A2A plugin that records protocol calls through an OpenAN `Observability`
 * facade. Register one instance (or `createA2APlugin(...)`) with the official
 * `Client` (`ClientConfig.plugins`) and `DefaultRequestHandler`
 * (`DefaultRequestHandlerOptions.plugins`). The plugin only observes; request
 * and response payloads pass through unchanged.
 */
export class OpenanA2APlugin implements A2APlugin {
  readonly name = "openan-observability";

  private readonly clientCalls = new WeakMap<object, CallState>();
  private readonly serverCalls = new WeakMap<object, CallState>();

  constructor(
    private readonly observe: Observability,
    private readonly options: A2AObservabilityOptions = {},
  ) {}

  beforeClientRequest(request: ClientRequest): void {
    if (!isSupportedOperation(request.method) || !supportsSide(request.method, "client")) return;
    if (!this.observe.isEnabled() || this.clientCalls.has(request.options)) return;
    const operation = request.method;
    const { base, extra } = this.describe(operation, request.payload, "client");
    const { span, attributes } = startSpan(this.observe, operation, SignalKind.CLIENT, base, extra);
    if (!span.valid) return;
    this.clientCalls.set(
      request.options,
      this.newState(operation, "client", request.payload, span, extra, attributes),
    );
    // Work on a copy so the caller's service parameters object is not mutated.
    const headers: Record<string, string> = { ...(request.options.serviceParameters ?? {}) };
    TraceContextPropagation.inject(span.context, headers);
    request.options.serviceParameters = headers;
  }

  aroundClientRequest<T>(request: ClientRequest, next: () => T): T {
    const state = this.clientCalls.get(request.options);
    return state === undefined ? next() : state.span.makeCurrent(() => next());
  }

  afterClientRequest(response: ClientResponse): void {
    const state = this.clientCalls.get(response.options);
    if (state === undefined) return;
    try {
      this.observeResponse(
        state,
        response.payload,
        response.error,
        response.isStreamEvent,
        response.isFinal,
      );
    } finally {
      if (response.isFinal) this.clientCalls.delete(response.options);
    }
  }

  beforeHandlerRun(request: ServerRequest): void {
    if (
      !isSupportedOperation(request.method) ||
      !supportsSide(request.method, "server") ||
      !this.observe.isEnabled() ||
      this.serverCalls.has(request.context)
    ) {
      return;
    }
    const operation = request.method;
    // The default ServerCallContext builder stores the raw request headers
    // under "headers" (STATE_HEADERS_KEY). Extraction starts from ROOT_CONTEXT,
    // so a call without trace headers never inherits an unrelated active span.
    let parent: Context = ROOT_CONTEXT;
    try {
      const headers = normalizeTraceHeaders(request.context.state.get("headers"));
      parent = TraceContextPropagation.extract(headers);
    } catch (error) {
      warn(`failed to extract trace context for ${operation}; starting a root span`, error);
    }
    const { base, extra } = this.describe(operation, request.payload, "server");
    const { span, attributes } = context.with(parent, () =>
      startSpan(this.observe, operation, SignalKind.SERVER, base, extra),
    );
    if (!span.valid) return;
    this.serverCalls.set(
      request.context,
      this.newState(operation, "server", request.payload, span, extra, attributes),
    );
  }

  aroundHandlerRun<T>(request: ServerRequest, next: () => T): T {
    const state = this.serverCalls.get(request.context);
    if (state === undefined) return next();
    return state.span.makeCurrent(() => observeNextResult(state, next()));
  }

  afterHandlerRun(response: ServerResponse): void {
    const state = this.serverCalls.get(response.context);
    if (state === undefined) return;
    try {
      this.observeResponse(
        state,
        response.payload,
        response.error,
        response.isStreamEvent,
        response.isFinal,
      );
    } finally {
      if (response.isFinal) this.serverCalls.delete(response.context);
    }
  }

  private describe(
    operation: A2AOperation,
    payload: unknown,
    side: A2ASide,
  ): { base: Record<string, unknown>; extra: Record<string, unknown> } {
    const base: Record<string, unknown> = {
      "operation.name": operation,
      ...requestAttributes(operation, payload),
    };
    return { base, extra: this.provided(operation, payload, side) };
  }

  private provided(
    operation: A2AOperation,
    payload: unknown,
    side: A2ASide,
  ): Record<string, unknown> {
    const provider = this.options.attributeProvider;
    if (provider === undefined) return {};
    let raw: Readonly<Record<string, unknown>> | undefined;
    try {
      raw = provider(operation, payload, side);
    } catch (error) {
      warn(`attributeProvider threw for ${operation}; using protocol attributes only`, error);
      return {};
    }
    if (raw === undefined || raw === null) return {};
    const validated = providerAttributes(operation, raw);
    if (validated === undefined) {
      warn(`attributeProvider returned unsupported attributes for ${operation}; using protocol attributes only`);
      return {};
    }
    return validated;
  }

  private newState(
    operation: A2AOperation,
    side: A2ASide,
    payload: unknown,
    span: ObservationSpan,
    provided: Readonly<Record<string, unknown>>,
    acceptedAttributes: Readonly<Record<string, unknown>>,
  ): CallState {
    return {
      operation,
      side,
      payload,
      span,
      startedAt: performance.now(),
      streaming: isStreamingOperation(operation),
      provided,
      acceptedAttributes,
      lastEvent: undefined,
      sawDone: false,
      finished: false,
    };
  }

  private observeResponse(
    state: CallState,
    payload: unknown,
    error: unknown,
    isStreamEvent: boolean,
    isFinal: boolean,
  ): void {
    if (isStreamEvent) {
      state.lastEvent = payload;
      if (!state.finished) this.observeEvent(state, payload);
    }
    if (!isFinal || state.finished) return;
    state.finished = true;
    this.finish(state, payload, error);
  }

  private observeEvent(state: CallState, event: unknown): void {
    const name = `${state.operation}-event`;
    const kind = state.side === "client" ? SignalKind.CLIENT : SignalKind.SERVER;
    const eventBase = eventAttributes(state.operation, event);
    const base =
      state.side === "server"
        ? { ...inheritedServerEventAttributes(state.acceptedAttributes), ...eventBase }
        : eventBase;
    const extra = providerEventAttributes(state.operation, state.provided);
    const { span } = startSpan(this.observe, name, kind, base, extra, state.span);
    if (!span.valid) return;
    this.notify(name, state.payload, event, span);
    span.ok();
    span.close();
  }

  private finish(state: CallState, payload: unknown, error: unknown): void {
    // A SERVER stream that closes without ever seeing the iterator's done
    // result was stopped by its consumer; the official after hook reports no
    // error in that case, so synthesize the Java adapter's cancellation.
    const cancelled =
      state.side === "server" && state.streaming && error === undefined && !state.sawDone;
    const failed = error !== undefined || cancelled;
    const type = cancelled
      ? CANCELLATION_ERROR_TYPE
      : error !== undefined
        ? errorType(error)
        : undefined;
    const kind = state.side === "client" ? SignalKind.CLIENT : SignalKind.SERVER;
    let endSpan: ObservationSpan | undefined;
    try {
      if (state.streaming) {
        const endName = `${state.operation}-end`;
        const endAttributes: Record<string, unknown> = { "operation.name": state.operation };
        if (type !== undefined) endAttributes["error.type"] = type;
        const candidate = this.observe.trace(endName, kind, endAttributes, state.span);
        if (candidate.valid) {
          endSpan = candidate;
          this.notify(endName, state.payload, state.lastEvent, candidate);
        }
        this.notify(state.operation, state.payload, state.lastEvent, state.span);
      } else if (!failed) {
        this.notify(state.operation, state.payload, payload, state.span);
      }
      if (failed && type !== undefined) {
        endSpan?.attributes({ "error.type": type });
        state.span.attributes({ "error.type": type });
      }
      if (endSpan !== undefined) applyOutcome(endSpan, error, failed);
      applyOutcome(state.span, error, failed);
      if (state.side === "client") this.recordDuration(state, type);
    } finally {
      endSpan?.close();
      state.span.close();
    }
  }

  private recordDuration(state: CallState, type: string | undefined): void {
    const duration = Math.max(0, performance.now() - state.startedAt) / 1000;
    const dimensions: Record<string, unknown> = { "operation.name": state.operation };
    if (type !== undefined) dimensions["error.type"] = type;
    this.observe.metric(CLIENT_DURATION_METRIC, duration, dimensions, state.span);
    if (state.streaming) {
      this.observe.metric(STREAMING_DURATION_METRIC, duration, dimensions, state.span);
    }
  }

  private notify(
    operation: string,
    request: unknown,
    response: unknown,
    span: ObservationSpan,
  ): void {
    const observer = this.options.responseObserver;
    if (observer === undefined) return;
    try {
      // Run the observer with its span current so logs and metrics it emits
      // without an explicit span/context correlate with that span.
      span.makeCurrent(() => observer(operation, request, response, span));
    } catch (error) {
      warn(`responseObserver threw for ${operation}; the A2A call is unaffected`, error);
    }
  }
}

/** Creates an {@link OpenanA2APlugin} for the given OpenAN observability facade. */
export function createA2APlugin(
  observe: Observability,
  options: A2AObservabilityOptions = {},
): A2APlugin {
  return new OpenanA2APlugin(observe, options);
}

interface StartedSpan {
  readonly span: ObservationSpan;
  readonly attributes: Readonly<Record<string, unknown>>;
}

/**
 * Creates a span with provider attributes and falls back to the protocol-only
 * attributes when the core rejects the merged set. `base` wins over `extra`;
 * `operation.name` and other protocol-derived fields cannot be overridden.
 */
function startSpan(
  observe: Observability,
  name: string,
  kind: SignalKind,
  base: Readonly<Record<string, unknown>>,
  extra: Readonly<Record<string, unknown>>,
  parent?: ObservationSpan,
): StartedSpan {
  if (!observe.isEnabled()) {
    return { span: observe.trace(name, kind, base, parent), attributes: base };
  }
  if (Object.keys(extra).length > 0) {
    const attributes = { ...extra, ...base };
    const span = observe.trace(name, kind, attributes, parent);
    if (span.valid) return { span, attributes };
    warn(`attributes were rejected for ${name}; using protocol attributes only`);
  }
  return { span: observe.trace(name, kind, base, parent), attributes: base };
}

function applyOutcome(span: ObservationSpan, error: unknown, failed: boolean): void {
  if (!failed) {
    span.ok();
    return;
  }
  if (error instanceof Error) {
    span.error(error);
  } else {
    span.error();
  }
}

/**
 * Tracks the official stream loop's `{ done: true }` result. Without it a
 * SERVER stream final callback means the consumer stopped early.
 */
function observeNextResult<T>(state: CallState, result: T): T {
  if (isPromiseLike(result)) {
    Promise.resolve(result).then(
      (value) => {
        if (isIteratorDone(value)) state.sawDone = true;
      },
      () => undefined,
    );
  } else if (isIteratorDone(result)) {
    state.sawDone = true;
  }
  return result;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function isIteratorDone(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { done?: unknown }).done === true;
}

/** Low-cardinality error type: the error class name, or the non-object kind. */
function errorType(error: unknown): string {
  if (error instanceof Error) {
    return error.constructor?.name || error.name || "Error";
  }
  return typeof error;
}

function warn(message: string, error?: unknown): void {
  if (error === undefined) {
    console.warn(WARNING_PREFIX + message);
  } else {
    console.warn(WARNING_PREFIX + message + ":", error);
  }
}
