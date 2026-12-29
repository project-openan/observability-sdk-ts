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
  AgentCard,
  CancelTaskRequest,
  DeleteTaskPushNotificationConfigRequest,
  GetExtendedAgentCardRequest,
  GetTaskPushNotificationConfigRequest,
  GetTaskRequest,
  ListTaskPushNotificationConfigsRequest,
  ListTaskPushNotificationConfigsResponse,
  ListTasksRequest,
  ListTasksResponse,
  Message,
  SendMessageRequest,
  SendMessageResult,
  StreamResponse,
  SubscribeToTaskRequest,
  Task,
  TaskPushNotificationConfig,
} from "@a2a-js/sdk";
import type { RequestOptions, Transport, TransportFactory } from "@a2a-js/sdk/client";
import type { A2ARequestHandler, ServerCallContext } from "@a2a-js/sdk/server";
import {
  type Observability,
  type ObservationSpan,
  SignalKind,
  TraceContextPropagation,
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
   * attributes, but must not close the supplied span; the adapter owns it.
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

interface CallFailure {
  readonly error: unknown;
}

const CLIENT_DURATION_METRIC = "gen_ai.client.operation.duration";
const STREAMING_DURATION_METRIC = "gen_ai.agent.a2a.streaming.duration";
const CANCELLATION_ERROR_TYPE = "CancellationException";
const WARNING_PREFIX = "OpenAN A2A observability: ";

/**
 * Wraps an official A2A `Transport` with OpenAN protocol spans and metrics.
 * The wrapper delegates every transport method and leaves request/response
 * payloads unchanged. Use it with `Client` directly or through
 * `observeA2ATransportFactory`.
 */
export class OpenanA2ATransport implements Transport {
  constructor(
    private readonly transport: Transport,
    private readonly observe: Observability,
    private readonly options: A2AObservabilityOptions = {},
  ) {}

  get protocolName(): string {
    return this.transport.protocolName;
  }

  get protocolVersion(): string {
    return this.transport.protocolVersion;
  }

  getExtendedAgentCard(
    params: GetExtendedAgentCardRequest,
    options?: RequestOptions,
  ): Promise<AgentCard> {
    return runClientUnary(this.observe, this.options, "GetExtendedAgentCard", params, options, (observed) =>
      this.transport.getExtendedAgentCard(params, observed),
    );
  }

  sendMessage(params: SendMessageRequest, options?: RequestOptions): Promise<SendMessageResult> {
    return runClientUnary(this.observe, this.options, "SendMessage", params, options, (observed) =>
      this.transport.sendMessage(params, observed),
    );
  }

  sendMessageStream(
    params: SendMessageRequest,
    options?: RequestOptions,
  ): AsyncGenerator<StreamResponse, void, undefined> {
    return runClientStream(this.observe, this.options, "SendStreamingMessage", params, options, (observed) =>
      this.transport.sendMessageStream(params, observed),
    );
  }

  createTaskPushNotificationConfig(
    params: TaskPushNotificationConfig,
    options?: RequestOptions,
  ): Promise<TaskPushNotificationConfig> {
    return runClientUnary(this.observe, this.options, "CreateTaskPushNotificationConfig", params, options, (observed) =>
      this.transport.createTaskPushNotificationConfig(params, observed),
    );
  }

  getTaskPushNotificationConfig(
    params: GetTaskPushNotificationConfigRequest,
    options?: RequestOptions,
  ): Promise<TaskPushNotificationConfig> {
    return runClientUnary(this.observe, this.options, "GetTaskPushNotificationConfig", params, options, (observed) =>
      this.transport.getTaskPushNotificationConfig(params, observed),
    );
  }

  listTaskPushNotificationConfig(
    params: ListTaskPushNotificationConfigsRequest,
    options?: RequestOptions,
  ): Promise<ListTaskPushNotificationConfigsResponse> {
    return runClientUnary(this.observe, this.options, "ListTaskPushNotificationConfigs", params, options, (observed) =>
      this.transport.listTaskPushNotificationConfig(params, observed),
    );
  }

  deleteTaskPushNotificationConfig(
    params: DeleteTaskPushNotificationConfigRequest,
    options?: RequestOptions,
  ): Promise<void> {
    return runClientUnary(this.observe, this.options, "DeleteTaskPushNotificationConfig", params, options, (observed) =>
      this.transport.deleteTaskPushNotificationConfig(params, observed),
    );
  }

  getTask(params: GetTaskRequest, options?: RequestOptions): Promise<Task> {
    return runClientUnary(this.observe, this.options, "GetTask", params, options, (observed) =>
      this.transport.getTask(params, observed),
    );
  }

  cancelTask(params: CancelTaskRequest, options?: RequestOptions): Promise<Task> {
    return runClientUnary(this.observe, this.options, "CancelTask", params, options, (observed) =>
      this.transport.cancelTask(params, observed),
    );
  }

  listTasks(params: ListTasksRequest, options?: RequestOptions): Promise<ListTasksResponse> {
    return runClientUnary(this.observe, this.options, "ListTasks", params, options, (observed) =>
      this.transport.listTasks(params, observed),
    );
  }

  resubscribeTask(
    params: SubscribeToTaskRequest,
    options?: RequestOptions,
  ): AsyncGenerator<StreamResponse, void, undefined> {
    return runClientStream(this.observe, this.options, "SubscribeToTask", params, options, (observed) =>
      this.transport.resubscribeTask(params, observed),
    );
  }
}

/**
 * Wraps an official A2A request handler with OpenAN server spans and metrics.
 * `getAgentCard` and `getAuthenticatedExtendedAgentCard` delegate unchanged:
 * the core signal catalog observes GetExtendedAgentCard on the client only.
 */
export class OpenanA2ARequestHandler implements A2ARequestHandler {
  constructor(
    private readonly handler: A2ARequestHandler,
    private readonly observe: Observability,
    private readonly options: A2AObservabilityOptions = {},
  ) {}

  getAgentCard(): Promise<AgentCard> {
    return this.handler.getAgentCard();
  }

  getAuthenticatedExtendedAgentCard(
    params: GetExtendedAgentCardRequest,
    context: ServerCallContext,
  ): Promise<AgentCard> {
    return this.handler.getAuthenticatedExtendedAgentCard(params, context);
  }

  sendMessage(params: SendMessageRequest, context: ServerCallContext): Promise<Message | Task> {
    return runServerUnary(this.observe, this.options, "SendMessage", params, context, () =>
      this.handler.sendMessage(params, context),
    );
  }

  sendMessageStream(
    params: SendMessageRequest,
    context: ServerCallContext,
  ): AsyncGenerator<StreamResponse, void, undefined> {
    return runServerStream(this.observe, this.options, "SendStreamingMessage", params, context, () =>
      this.handler.sendMessageStream(params, context),
    );
  }

  getTask(params: GetTaskRequest, context: ServerCallContext): Promise<Task> {
    return runServerUnary(this.observe, this.options, "GetTask", params, context, () =>
      this.handler.getTask(params, context),
    );
  }

  cancelTask(params: CancelTaskRequest, context: ServerCallContext): Promise<Task> {
    return runServerUnary(this.observe, this.options, "CancelTask", params, context, () =>
      this.handler.cancelTask(params, context),
    );
  }

  createTaskPushNotificationConfig(
    params: TaskPushNotificationConfig,
    context: ServerCallContext,
  ): Promise<TaskPushNotificationConfig> {
    return runServerUnary(this.observe, this.options, "CreateTaskPushNotificationConfig", params, context, () =>
      this.handler.createTaskPushNotificationConfig(params, context),
    );
  }

  getTaskPushNotificationConfig(
    params: GetTaskPushNotificationConfigRequest,
    context: ServerCallContext,
  ): Promise<TaskPushNotificationConfig> {
    return runServerUnary(this.observe, this.options, "GetTaskPushNotificationConfig", params, context, () =>
      this.handler.getTaskPushNotificationConfig(params, context),
    );
  }

  listTaskPushNotificationConfigs(
    params: ListTaskPushNotificationConfigsRequest,
    context: ServerCallContext,
  ): Promise<ListTaskPushNotificationConfigsResponse> {
    return runServerUnary(this.observe, this.options, "ListTaskPushNotificationConfigs", params, context, () =>
      this.handler.listTaskPushNotificationConfigs(params, context),
    );
  }

  deleteTaskPushNotificationConfig(
    params: DeleteTaskPushNotificationConfigRequest,
    context: ServerCallContext,
  ): Promise<void> {
    return runServerUnary(this.observe, this.options, "DeleteTaskPushNotificationConfig", params, context, () =>
      this.handler.deleteTaskPushNotificationConfig(params, context),
    );
  }

  resubscribe(
    params: SubscribeToTaskRequest,
    context: ServerCallContext,
  ): AsyncGenerator<StreamResponse, void, undefined> {
    return runServerStream(this.observe, this.options, "SubscribeToTask", params, context, () =>
      this.handler.resubscribe(params, context),
    );
  }

  listTasks(params: ListTasksRequest, context: ServerCallContext): Promise<ListTasksResponse> {
    return runServerUnary(this.observe, this.options, "ListTasks", params, context, () =>
      this.handler.listTasks(params, context),
    );
  }
}

/** Creates an observed `Transport` for an existing official A2A transport. */
export function observeA2ATransport(
  transport: Transport,
  observe: Observability,
  options: A2AObservabilityOptions = {},
): Transport {
  return new OpenanA2ATransport(transport, observe, options);
}

/** Creates an observed `A2ARequestHandler` for an existing official handler. */
export function observeA2ARequestHandler(
  handler: A2ARequestHandler,
  observe: Observability,
  options: A2AObservabilityOptions = {},
): A2ARequestHandler {
  return new OpenanA2ARequestHandler(handler, observe, options);
}

/**
 * Wraps an official `TransportFactory` so transports it creates are observed.
 * This is the integration point for `ClientFactory`.
 */
export function observeA2ATransportFactory(
  factory: TransportFactory,
  observe: Observability,
  options: A2AObservabilityOptions = {},
): TransportFactory {
  return {
    get protocolName(): string {
      return factory.protocolName;
    },
    async create(url: string, agentCard: AgentCard): Promise<Transport> {
      return observeA2ATransport(await factory.create(url, agentCard), observe, options);
    },
  };
}

function runClientUnary<T>(
  observe: Observability,
  config: A2AObservabilityOptions,
  operation: A2AOperation,
  payload: unknown,
  options: RequestOptions | undefined,
  invoke: (options: RequestOptions | undefined) => Promise<T>,
): Promise<T> {
  const state = beginCall(observe, config, "client", operation, payload);
  if (state === undefined) return invoke(options);
  const observed = injectTraceHeaders(state.span, options);
  return (async () => {
    try {
      const result = await state.span.makeCurrent(async () => await invoke(observed));
      finishCall(observe, config, state, result, undefined);
      return result;
    } catch (error) {
      finishCall(observe, config, state, undefined, { error });
      throw error;
    }
  })();
}

function runClientStream(
  observe: Observability,
  config: A2AObservabilityOptions,
  operation: A2AOperation,
  payload: unknown,
  options: RequestOptions | undefined,
  invoke: (options: RequestOptions | undefined) => AsyncGenerator<StreamResponse, void, undefined>,
): AsyncGenerator<StreamResponse, void, undefined> {
  return (async function* () {
    const state = beginCall(observe, config, "client", operation, payload);
    if (state === undefined) {
      yield* invoke(options);
      return;
    }
    const observed = injectTraceHeaders(state.span, options);
    yield* observeStream(observe, config, state, () => invoke(observed));
  })();
}

function runServerUnary<T>(
  observe: Observability,
  config: A2AObservabilityOptions,
  operation: A2AOperation,
  payload: unknown,
  callContext: ServerCallContext,
  invoke: () => Promise<T>,
): Promise<T> {
  const state = beginCall(observe, config, "server", operation, payload, callContext);
  if (state === undefined) return invoke();
  return (async () => {
    try {
      const result = await state.span.makeCurrent(async () => await invoke());
      finishCall(observe, config, state, result, undefined);
      return result;
    } catch (error) {
      finishCall(observe, config, state, undefined, { error });
      throw error;
    }
  })();
}

function runServerStream(
  observe: Observability,
  config: A2AObservabilityOptions,
  operation: A2AOperation,
  payload: unknown,
  callContext: ServerCallContext,
  invoke: () => AsyncGenerator<StreamResponse, void, undefined>,
): AsyncGenerator<StreamResponse, void, undefined> {
  return (async function* () {
    const state = beginCall(observe, config, "server", operation, payload, callContext);
    if (state === undefined) {
      yield* invoke();
      return;
    }
    yield* observeStream(observe, config, state, invoke);
  })();
}

function beginCall(
  observe: Observability,
  config: A2AObservabilityOptions,
  side: A2ASide,
  operation: A2AOperation,
  payload: unknown,
  callContext?: ServerCallContext,
): CallState | undefined {
  if (!observe.isEnabled() || !isSupportedOperation(operation) || !supportsSide(operation, side)) {
    return undefined;
  }
  const base: Record<string, unknown> = {
    "operation.name": operation,
    ...requestAttributes(operation, payload),
  };
  const provided = providerValues(config, operation, payload, side);
  let started: StartedSpan;
  if (side === "client") {
    started = startSpan(observe, operation, SignalKind.CLIENT, base, provided);
  } else {
    let parent: Context = ROOT_CONTEXT;
    try {
      const headers = normalizeTraceHeaders(callContext?.state.get("headers"));
      parent = TraceContextPropagation.extract(headers);
    } catch (error) {
      warn(`failed to extract trace context for ${operation}; starting a root span`, error);
    }
    started = context.with(parent, () =>
      startSpan(observe, operation, SignalKind.SERVER, base, provided),
    );
  }
  const { span, attributes: acceptedAttributes } = started;
  if (!span.valid) return undefined;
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

function providerValues(
  config: A2AObservabilityOptions,
  operation: A2AOperation,
  payload: unknown,
  side: A2ASide,
): Record<string, unknown> {
  const provider = config.attributeProvider;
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

function injectTraceHeaders(span: ObservationSpan, options?: RequestOptions): RequestOptions {
  const headers: Record<string, string> = { ...(options?.serviceParameters ?? {}) };
  TraceContextPropagation.inject(span.context, headers);
  return { ...options, serviceParameters: headers };
}

async function* observeStream(
  observe: Observability,
  config: A2AObservabilityOptions,
  state: CallState,
  createIterator: () => AsyncGenerator<StreamResponse, void, undefined>,
): AsyncGenerator<StreamResponse, void, undefined> {
  let iterator: AsyncGenerator<StreamResponse, void, undefined> | undefined;
  let sourceClosed = false;
  try {
    iterator = state.span.makeCurrent(createIterator);
    while (true) {
      let next: IteratorResult<StreamResponse, void>;
      try {
        next = await state.span.makeCurrent(() => iterator!.next());
      } catch (error) {
        sourceClosed = true;
        throw error;
      }
      if (next.done) {
        state.sawDone = true;
        sourceClosed = true;
        break;
      }
      observeEvent(observe, config, state, next.value);
      yield next.value;
    }
    finishCall(observe, config, state, undefined, undefined);
  } catch (error) {
    finishCall(observe, config, state, undefined, { error });
    throw error;
  } finally {
    if (!sourceClosed) {
      try {
        await state.span.makeCurrent(async () => {
          await iterator?.return?.();
        });
      } catch (error) {
        warn(`failed to close the ${state.operation} stream iterator`, error);
      }
    }
    if (!state.finished) finishCall(observe, config, state, undefined, undefined);
  }
}

function observeEvent(
  observe: Observability,
  config: A2AObservabilityOptions,
  state: CallState,
  event: unknown,
): void {
  state.lastEvent = event;
  if (state.finished) return;
  const name = `${state.operation}-event`;
  const kind = state.side === "client" ? SignalKind.CLIENT : SignalKind.SERVER;
  const eventBase = eventAttributes(state.operation, event);
  const base =
    state.side === "server"
      ? { ...inheritedServerEventAttributes(state.acceptedAttributes), ...eventBase }
      : eventBase;
  const extra = providerEventAttributes(state.operation, state.provided);
  const { span } = startSpan(observe, name, kind, base, extra, state.span);
  if (!span.valid) return;
  notify(config, name, state.payload, event, span);
  span.ok();
  span.close();
}

function finishCall(
  observe: Observability,
  config: A2AObservabilityOptions,
  state: CallState,
  payload: unknown,
  failure: CallFailure | undefined,
): void {
  if (state.finished) return;
  state.finished = true;
  // A SERVER stream that closes without reaching the iterator's done result
  // was stopped by its consumer; record the Java adapter's cancellation.
  const cancelled =
    state.side === "server" && state.streaming && failure === undefined && !state.sawDone;
  const failed = failure !== undefined || cancelled;
  const error = failure?.error;
  const type = cancelled
    ? CANCELLATION_ERROR_TYPE
    : failure !== undefined
      ? errorType(error)
      : undefined;
  const kind = state.side === "client" ? SignalKind.CLIENT : SignalKind.SERVER;
  let endSpan: ObservationSpan | undefined;
  try {
    if (state.streaming) {
      const endName = `${state.operation}-end`;
      const endAttributes: Record<string, unknown> = { "operation.name": state.operation };
      if (type !== undefined) endAttributes["error.type"] = type;
      const candidate = observe.trace(endName, kind, endAttributes, state.span);
      if (candidate.valid) {
        endSpan = candidate;
        notify(config, endName, state.payload, state.lastEvent, candidate);
      }
      notify(config, state.operation, state.payload, state.lastEvent, state.span);
    } else if (!failed) {
      notify(config, state.operation, state.payload, payload, state.span);
    }
    if (failed && type !== undefined) {
      endSpan?.attributes({ "error.type": type });
      state.span.attributes({ "error.type": type });
    }
    if (endSpan !== undefined) applyOutcome(endSpan, error, failed);
    applyOutcome(state.span, error, failed);
    if (state.side === "client") recordDuration(observe, state, type);
  } finally {
    endSpan?.close();
    state.span.close();
  }
}

function recordDuration(observe: Observability, state: CallState, type: string | undefined): void {
  const duration = Math.max(0, performance.now() - state.startedAt) / 1000;
  const dimensions: Record<string, unknown> = { "operation.name": state.operation };
  if (type !== undefined) dimensions["error.type"] = type;
  observe.metric(CLIENT_DURATION_METRIC, duration, dimensions, state.span);
  if (state.streaming) {
    observe.metric(STREAMING_DURATION_METRIC, duration, dimensions, state.span);
  }
}

function notify(
  config: A2AObservabilityOptions,
  operation: string,
  request: unknown,
  response: unknown,
  span: ObservationSpan,
): void {
  const observer = config.responseObserver;
  if (observer === undefined) return;
  try {
    // Run the observer with its span current so logs and metrics it emits
    // without an explicit span/context correlate with that span.
    span.makeCurrent(() => observer(operation, request, response, span));
  } catch (error) {
    warn(`responseObserver threw for ${operation}; the A2A call is unaffected`, error);
  }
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
