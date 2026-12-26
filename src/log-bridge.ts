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
  isSpanContextValid,
  isValidSpanId,
  isValidTraceId,
  ROOT_CONTEXT,
  TraceFlags,
  trace,
  type Context,
} from "@opentelemetry/api";
import { LogSeverity } from "./enums.js";
import type { Observability } from "./observability.js";

const TRACE_ID_ATTRIBUTE = "traceId";
const SPAN_ID_ATTRIBUTE = "spanId";
// W3C traceparent identifiers are lowercase hex; the Java SDK validates the
// same way, while the JavaScript isValid* helpers also accept uppercase hex.
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;

/**
 * Severity accepted by the log bridge. Severity names are matched
 * case-insensitively: FATAL, ERROR, WARN, INFO and DEBUG map to the
 * corresponding {@link LogSeverity}; any other value maps to TRACE.
 */
export type LogBridgeSeverity = LogSeverity | `${LogSeverity}` | (string & {});

/** Options for an {@link OpenanLogBridge}. */
export interface LogBridgeOptions {
  /**
   * Event name passed to the SDK. In structured mode it selects the signal
   * definition; in general mode it becomes the OpenTelemetry event name.
   */
  eventName: string;
  /**
   * When true, records are exported with `observe.logRecord` (general OTel
   * log records with timestamp and exception). When false (default), records
   * use `observe.log` (structured, schema-validated signal logs).
   */
  general?: boolean;
  /**
   * Optional marker name. When set, `emit` only forwards records whose
   * `marker` equals this value; records without a marker are dropped.
   * When omitted, markers are not inspected and every record is eligible.
   */
  marker?: string;
}

/** A log record accepted by {@link OpenanLogBridge.emit}. */
export interface LogBridgeRecord {
  /** Severity name, for example `INFO`, `info`, or `warn`. Unknown names map to TRACE. */
  severity: string;
  /** Log message body. */
  body: string;
  /**
   * Attributes copied into the exported record. `traceId` and `spanId` are
   * always removed before export; a valid pair is turned into a remote
   * sampled span context instead (see the class documentation).
   */
  attributes?: Readonly<Record<string, unknown>>;
  /** Record timestamp. Used by general mode only; ignored in structured mode. */
  timestamp?: Date;
  /** Error attached to the record. Used by general mode only; ignored in structured mode. */
  exception?: Error;
  /**
   * Context used as the starting point for this record instead of the active
   * context. In structured mode a valid `traceId`/`spanId` pair takes
   * precedence over this context; in general mode a valid span in this
   * context takes precedence over the pair.
   */
  context?: Context;
  /** Marker compared with the bridge's configured marker. */
  marker?: string;
}

/** Per-call options for the severity convenience methods. */
export interface LogBridgeEntryOptions {
  /** Record timestamp. Used by general mode only; ignored in structured mode. */
  timestamp?: Date;
  /** Error attached to the record. Used by general mode only; ignored in structured mode. */
  exception?: Error;
  /** Context used as the starting point for this record instead of the active context. */
  context?: Context;
  /**
   * Marker for this record. Defaults to the bridge's configured marker so
   * that convenience calls pass the bridge's own filter.
   */
  marker?: string;
}

/**
 * Framework-agnostic bridge from an application's log records to the
 * OpenTelemetry signals exported by an {@link Observability} facade.
 *
 * The bridge mirrors the Java Log4j2 appender:
 *
 * - Records are filtered by an optional marker (exact string match).
 * - `attributes` are copied, never mutated. `traceId` and `spanId` are always
 *   removed. When both are valid W3C identifiers (32 and 16 lowercase hex
 *   characters, not all zero), a remote sampled span context is built and
 *   used as the record context; otherwise the current (or supplied) context
 *   is used.
 * - Structured mode (`general: false`, default) calls `observe.log` with the
 *   configured event name and the selected context. Like the Java appender,
 *   it does not forward timestamp or exception; the SDK validates attributes
 *   against the signal definition.
 * - General mode (`general: true`) calls `observe.logRecord` with the
 *   configured event name, timestamp and exception. A valid span in the
 *   current (or supplied) context takes precedence over the remote
 *   `traceId`/`spanId` fallback; otherwise the remote context is used.
 *
 * The bridge validates its own arguments and throws `TypeError` for
 * programming errors such as an empty event name, a non-string body, an
 * invalid `Date`, or a malformed context. SDK-side validation (for example
 * signal attribute allowlists, redaction, or the enabled switch) is unchanged
 * and remains non-throwing, exactly as when calling the facade directly.
 *
 * `emit` returns `true` once the bridge has accepted a record and handed it to
 * the SDK. It does not report whether the SDK exported it: records rejected
 * by SDK validation or dropped because the SDK is disabled or already closed
 * still return `true` when the bridge itself accepted them. Disabled SDKs are
 * detected through `observe.isEnabled()` and return `false` without calling
 * the SDK. After `ObservabilitySdk.close()` the enabled flag is unchanged, so
 * the bridge keeps returning `true` and the SDK silently drops the record
 * without throwing, matching direct facade calls.
 */
export class OpenanLogBridge {
  private readonly observe: Observability;
  private readonly eventName: string;
  private readonly general: boolean;
  private readonly marker: string | undefined;

  /**
   * @param observe An {@link Observability} facade (or a compatible object
   * exposing `isEnabled`, `log`, and `logRecord`).
   * @param options Bridge configuration. `eventName` must be a non-empty
   * string; `marker`, when provided, must be a non-empty string.
   */
  constructor(observe: Observability, options: LogBridgeOptions) {
    if (!isObservability(observe)) {
      throw new TypeError("OpenanLogBridge requires an Observability facade with isEnabled, log and logRecord methods");
    }
    if (!isRecord(options)) {
      throw new TypeError("OpenanLogBridge options must be an object");
    }
    const { eventName, general = false, marker } = options;
    if (typeof eventName !== "string" || eventName.trim().length === 0) {
      throw new TypeError("OpenanLogBridge eventName must be a non-empty string");
    }
    if (typeof general !== "boolean") {
      throw new TypeError("OpenanLogBridge general must be a boolean");
    }
    if (marker !== undefined && (typeof marker !== "string" || marker.trim().length === 0)) {
      throw new TypeError("OpenanLogBridge marker must be a non-empty string when provided");
    }
    this.observe = observe;
    this.eventName = eventName;
    this.general = general;
    this.marker = marker;
  }

  /**
   * Forwards a log record to the SDK when the bridge's marker filter accepts
   * it and the SDK is enabled.
   *
   * @returns `true` if the record was handed to the SDK, `false` if it was
   * dropped by the marker filter or because `observe.isEnabled()` is false.
   * @throws {TypeError} When the record shape is invalid. The record is
   * validated before marker filtering and the enabled check.
   */
  emit(record: LogBridgeRecord): boolean {
    if (!isRecord(record)) {
      throw new TypeError("OpenanLogBridge.emit requires a log record object");
    }
    const { severity, body, attributes, timestamp, exception, context: recordContext, marker } = record;
    if (typeof severity !== "string" || severity.trim().length === 0) {
      throw new TypeError("Log record severity must be a non-empty string");
    }
    if (typeof body !== "string") {
      throw new TypeError("Log record body must be a string");
    }
    if (attributes !== undefined && !isRecord(attributes)) {
      throw new TypeError("Log record attributes must be an object");
    }
    if (timestamp !== undefined && (!(timestamp instanceof Date) || Number.isNaN(timestamp.valueOf()))) {
      throw new TypeError("Log record timestamp must be a valid Date");
    }
    if (exception !== undefined && !(exception instanceof Error)) {
      throw new TypeError("Log record exception must be an Error");
    }
    if (recordContext !== undefined && !isContext(recordContext)) {
      throw new TypeError("Log record context must be an OpenTelemetry Context");
    }
    if (marker !== undefined && typeof marker !== "string") {
      throw new TypeError("Log record marker must be a string");
    }

    if (this.marker !== undefined && marker !== this.marker) return false;
    if (!this.observe.isEnabled()) return false;

    const source = attributes ?? {};
    const traceId = ownValue(source, TRACE_ID_ATTRIBUTE);
    const spanId = ownValue(source, SPAN_ID_ATTRIBUTE);
    const forwarded: Record<string, unknown> = { ...source };
    delete forwarded[TRACE_ID_ATTRIBUTE];
    delete forwarded[SPAN_ID_ATTRIBUTE];

    const baseContext = recordContext ?? context.active();
    const remoteContext = remoteSpanContext(traceId, spanId);
    const logSeverity = bridgeSeverity(severity);

    if (this.general) {
      // Java parity: in general mode a valid current span wins over the
      // traceId/spanId fallback; without one the remote context is used.
      const activeSpan = trace.getSpan(baseContext);
      const hasActiveSpan = activeSpan !== undefined && isSpanContextValid(activeSpan.spanContext());
      const logContext = hasActiveSpan ? baseContext : remoteContext ?? baseContext;
      this.observe.logRecord(logSeverity, body, forwarded, {
        eventName: this.eventName,
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(exception !== undefined ? { exception } : {}),
        context: logContext,
      });
    } else {
      // Java parity: structured logs always use the selected context, where a
      // valid remote traceId/spanId pair overrides the current context.
      this.observe.log(this.eventName, logSeverity, body, forwarded, {
        context: remoteContext ?? baseContext,
      });
    }
    return true;
  }

  /** Bridges a TRACE-level record. */
  trace(body: string, attributes?: Readonly<Record<string, unknown>>, options?: LogBridgeEntryOptions): boolean {
    return this.write(LogSeverity.TRACE, body, attributes, options);
  }

  /** Bridges a DEBUG-level record. */
  debug(body: string, attributes?: Readonly<Record<string, unknown>>, options?: LogBridgeEntryOptions): boolean {
    return this.write(LogSeverity.DEBUG, body, attributes, options);
  }

  /** Bridges an INFO-level record. */
  info(body: string, attributes?: Readonly<Record<string, unknown>>, options?: LogBridgeEntryOptions): boolean {
    return this.write(LogSeverity.INFO, body, attributes, options);
  }

  /** Bridges a WARN-level record. */
  warn(body: string, attributes?: Readonly<Record<string, unknown>>, options?: LogBridgeEntryOptions): boolean {
    return this.write(LogSeverity.WARN, body, attributes, options);
  }

  /** Bridges an ERROR-level record. */
  error(body: string, attributes?: Readonly<Record<string, unknown>>, options?: LogBridgeEntryOptions): boolean {
    return this.write(LogSeverity.ERROR, body, attributes, options);
  }

  /** Bridges a FATAL-level record. */
  fatal(body: string, attributes?: Readonly<Record<string, unknown>>, options?: LogBridgeEntryOptions): boolean {
    return this.write(LogSeverity.FATAL, body, attributes, options);
  }

  private write(
    severity: LogSeverity,
    body: string,
    attributes: Readonly<Record<string, unknown>> | undefined,
    options: LogBridgeEntryOptions | undefined,
  ): boolean {
    if (options !== undefined && !isRecord(options)) {
      throw new TypeError("Log bridge options must be an object");
    }
    const entryOptions: LogBridgeEntryOptions = options === undefined ? {} : options;
    const marker = entryOptions.marker !== undefined ? entryOptions.marker : this.marker;
    const record: LogBridgeRecord = {
      severity,
      body,
      ...(attributes !== undefined ? { attributes } : {}),
      ...(entryOptions.timestamp !== undefined ? { timestamp: entryOptions.timestamp } : {}),
      ...(entryOptions.exception !== undefined ? { exception: entryOptions.exception } : {}),
      ...(entryOptions.context !== undefined ? { context: entryOptions.context } : {}),
      ...(marker !== undefined ? { marker } : {}),
    };
    return this.emit(record);
  }
}

/** Creates an {@link OpenanLogBridge} for the given facade and options. */
export function createLogBridge(observe: Observability, options: LogBridgeOptions): OpenanLogBridge {
  return new OpenanLogBridge(observe, options);
}

function bridgeSeverity(severity: string): LogSeverity {
  switch (severity.trim().toUpperCase()) {
    case "FATAL": return LogSeverity.FATAL;
    case "ERROR": return LogSeverity.ERROR;
    case "WARN": return LogSeverity.WARN;
    case "INFO": return LogSeverity.INFO;
    case "DEBUG": return LogSeverity.DEBUG;
    default: return LogSeverity.TRACE;
  }
}

/**
 * Builds a root context carrying a remote sampled span when both identifiers
 * are valid W3C trace/span IDs. Returns undefined otherwise so callers fall
 * back to the current context.
 */
function remoteSpanContext(traceId: unknown, spanId: unknown): Context | undefined {
  if (typeof traceId !== "string" || typeof spanId !== "string") return undefined;
  if (!TRACE_ID_PATTERN.test(traceId) || !SPAN_ID_PATTERN.test(spanId)) return undefined;
  if (!isValidTraceId(traceId) || !isValidSpanId(spanId)) return undefined;
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    traceFlags: TraceFlags.SAMPLED,
    isRemote: true,
  });
}

function ownValue(source: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContext(value: unknown): value is Context {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Context>;
  return typeof candidate.getValue === "function" &&
    typeof candidate.setValue === "function" &&
    typeof candidate.deleteValue === "function";
}

function isObservability(value: unknown): value is Observability {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Observability>;
  return typeof candidate.isEnabled === "function" &&
    typeof candidate.log === "function" &&
    typeof candidate.logRecord === "function";
}
