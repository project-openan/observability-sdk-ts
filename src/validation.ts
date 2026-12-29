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

/** Fixed diagnostic reasons; no attribute values or payloads are ever included. */
export type ValidationReason =
  | "UNKNOWN_SIGNAL"
  | "INVALID_KIND"
  | "INVALID_ATTRIBUTE"
  | "INVALID_TYPE"
  | "INVALID_VALUE"
  | "MISSING_REQUIRED_ATTRIBUTE"
  | "INVALID_EXTENSION"
  | "INVALID_ARGUMENT"
  | "INTERNAL_ERROR";

/**
 * Internal validation failure; not part of the supported public API. The
 * optional subject names the identifier that failed validation (a signal,
 * attribute, or extension name). It is never a value or a payload.
 */
export class ValidationFailure extends Error {
  readonly subject?: string;

  constructor(readonly reason: ValidationReason, subject?: unknown) {
    super(reason);
    this.name = "ValidationFailure";
    const identifier = diagnosticIdentifier(subject);
    if (identifier !== undefined) this.subject = identifier;
  }
}

/** Maps any thrown value to a fixed, value-free diagnostic reason. */
export function rejectionReason(error: unknown): ValidationReason {
  return error instanceof ValidationFailure ? error.reason : "INTERNAL_ERROR";
}

/**
 * Bounds a caller-provided identifier before it reaches the diagnostic
 * channel: control characters become "?" and the text is cut at 128
 * characters. Non-string input yields no identifier.
 */
export function diagnosticIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/[\u0000-\u001f\u007f]/g, "?").slice(0, 128);
}

/** Formats "reason=..." plus the offending attribute, when known. */
export function describeRejection(error: unknown): string {
  const reason = `reason=${rejectionReason(error)}`;
  const subject = error instanceof ValidationFailure ? error.subject : undefined;
  return subject === undefined ? reason : `${reason} attribute="${subject}"`;
}

/**
 * Writes a fixed reason, the signal name, and the offending attribute (when
 * known) to the diagnostic channel. Values and payloads are never included.
 */
export function warnRejected(signal: string, error: unknown, name?: unknown): void {
  const parts = [`Observation ${signal} rejected`, describeRejection(error)];
  const signalName = diagnosticIdentifier(name);
  if (signalName !== undefined) parts.push(`name="${signalName}"`);
  console.warn(parts.join(" "));
}
