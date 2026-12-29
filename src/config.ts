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

import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createSecureContext } from "node:tls";
import { URL } from "node:url";
import { diag } from "@opentelemetry/api";

const HEADER_NAME = /^[a-z0-9][a-z0-9_.-]*$/;
const INTEGER_TEXT = /^[+-]?\d+$/;
const SAMPLER_ARG_TEXT = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const DEFAULT_TRACE_SAMPLER: TraceSamplerName = "parentbased_always_on";
const TRACE_SAMPLER_NAMES: ReadonlySet<string> = new Set<TraceSamplerName>([
  "always_on",
  "always_off",
  "traceidratio",
  "parentbased_always_on",
  "parentbased_always_off",
  "parentbased_traceidratio",
]);

export type OtlpProtocol = "grpc" | "http/protobuf";
export type HistogramAggregation = "explicit_bucket_histogram" | "base2_exponential_bucket_histogram";
export type ConfigSource = "builder" | "environment" | "default";
export type TraceSamplerName =
  | "always_on"
  | "always_off"
  | "traceidratio"
  | "parentbased_always_on"
  | "parentbased_always_off"
  | "parentbased_traceidratio";

export interface BatchConfig {
  maxQueueSize?: number;
  maxExportBatchSize?: number;
  scheduleDelayMillis?: number;
  exportTimeoutMillis?: number;
}

export interface SdkConfigOptions {
  endpoint?: string;
  protocol?: string;
  serviceName?: string;
  metricIntervalMillis?: number;
  exportTimeoutMillis?: number;
  headers?: Readonly<Record<string, string>>;
  trustedCertificate?: string;
  clientCertificate?: string;
  clientPrivateKey?: string;
  enabled?: boolean;
  spanBatch?: BatchConfig;
  logBatch?: BatchConfig;
  /** Histogram aggregation for metric instruments. Defaults to explicit_bucket_histogram. */
  histogramAggregation?: HistogramAggregation | string;
  /** Export A2A request/response attributes and message bodies. Defaults to true. */
  captureA2aPayloads?: boolean;
  /** Redact credentials and URL details. Defaults to false. */
  redactSensitiveData?: boolean;
  /** Trace sampler name. Defaults to OTEL_TRACES_SAMPLER or parentbased_always_on. */
  sampler?: TraceSamplerName | string;
  /** Sampling ratio for traceidratio and parentbased_traceidratio. Defaults to OTEL_TRACES_SAMPLER_ARG or 1. */
  samplerArg?: number;
}

export interface ResolvedBatchConfig {
  maxQueueSize: number;
  maxExportBatchSize: number;
  scheduleDelayMillis: number;
  exportTimeoutMillis: number;
}

export interface ResolvedSdkConfig {
  endpoint: string;
  protocol: OtlpProtocol;
  serviceName: string;
  metricIntervalMillis: number;
  exportTimeoutMillis: number;
  headers: Readonly<Record<string, string>>;
  trustedCertificateData?: Buffer;
  clientCertificateData?: Buffer;
  clientPrivateKeyData?: Buffer;
  enabled: boolean;
  spanBatch: ResolvedBatchConfig;
  logBatch: ResolvedBatchConfig;
  histogramAggregation: HistogramAggregation;
  captureA2aPayloads: boolean;
  redactSensitiveData: boolean;
  sampler: TraceSamplerName;
  samplerArg: number;
  /** Non-secret diagnostic snapshot of this resolved configuration. */
  diagnostics: Readonly<Record<string, string>>;
}

/** OTLP configuration. Durations in this API are expressed in milliseconds. */
export class SdkConfig {
  constructor(readonly options: SdkConfigOptions = {}) {}

  resolve(environ: NodeJS.ProcessEnv = process.env): ResolvedSdkConfig {
    const env = environ ?? {};
    const options = this.options ?? {};

    const protocolSource = sourceOf(options.protocol !== undefined, env.OTEL_EXPORTER_OTLP_PROTOCOL);
    const protocolValue = select(options.protocol, env.OTEL_EXPORTER_OTLP_PROTOCOL, "grpc").toLowerCase();
    if (protocolValue !== "grpc" && protocolValue !== "http/protobuf") {
      throw new TypeError("Invalid OTEL_EXPORTER_OTLP_PROTOCOL");
    }
    const protocol: OtlpProtocol = protocolValue;

    const endpointSource = sourceOf(options.endpoint !== undefined, env.OTEL_EXPORTER_OTLP_ENDPOINT);
    const defaultEndpoint = protocol === "grpc" ? "http://localhost:4317" : "http://localhost:4318";
    const endpoint = select(options.endpoint, env.OTEL_EXPORTER_OTLP_ENDPOINT, defaultEndpoint).replace(/\/+$/, "");
    let parsedEndpoint: URL;
    if (!/^https?:\/\/[^/?#]/i.test(endpoint)) {
      throw new TypeError("Invalid OTEL_EXPORTER_OTLP_ENDPOINT");
    }
    try {
      parsedEndpoint = new URL(endpoint);
    } catch {
      throw new TypeError("Invalid OTEL_EXPORTER_OTLP_ENDPOINT");
    }
    if (
      !["http:", "https:"].includes(parsedEndpoint.protocol) ||
      !parsedEndpoint.hostname ||
      parsedEndpoint.username ||
      parsedEndpoint.password ||
      parsedEndpoint.search ||
      parsedEndpoint.hash
    ) {
      throw new TypeError("Invalid OTEL_EXPORTER_OTLP_ENDPOINT");
    }

    const histogramSource = sourceOf(
      options.histogramAggregation !== undefined,
      env.OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION,
    );
    const histogramRaw = select(
      options.histogramAggregation,
      env.OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION,
      "explicit_bucket_histogram",
    );
    if (typeof histogramRaw !== "string") {
      throw new TypeError("Invalid OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION");
    }
    const histogramAggregation = histogramRaw.toLowerCase();
    if (
      histogramAggregation !== "explicit_bucket_histogram" &&
      histogramAggregation !== "base2_exponential_bucket_histogram"
    ) {
      throw new TypeError("Invalid OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION");
    }

    const serviceNameSource = sourceOf(options.serviceName !== undefined, env.OTEL_SERVICE_NAME);
    const serviceName = select(options.serviceName, env.OTEL_SERVICE_NAME, "unknown_service");
    if (typeof serviceName !== "string" || !serviceName.trim()) throw new TypeError("serviceName is empty");
    const enabled = options.enabled ?? true;
    if (typeof enabled !== "boolean") throw new TypeError("enabled must be a boolean");
    const captureA2aPayloads = options.captureA2aPayloads ?? true;
    if (typeof captureA2aPayloads !== "boolean") throw new TypeError("captureA2aPayloads must be a boolean");
    const redactSensitiveData = options.redactSensitiveData ?? false;
    if (typeof redactSensitiveData !== "boolean") throw new TypeError("redactSensitiveData must be a boolean");

    const metricIntervalSource = sourceOf(
      options.metricIntervalMillis !== undefined,
      env.OTEL_METRIC_EXPORT_INTERVAL,
    );
    const metricIntervalMillis = positiveInteger(
      options.metricIntervalMillis ?? parseEnvironmentMillis(env.OTEL_METRIC_EXPORT_INTERVAL, 60_000, "Invalid OTEL_METRIC_EXPORT_INTERVAL"),
      "Invalid OTEL_METRIC_EXPORT_INTERVAL",
    );
    const exportTimeoutSource = sourceOf(
      options.exportTimeoutMillis !== undefined,
      env.OTEL_EXPORTER_OTLP_TIMEOUT,
    );
    const exportTimeoutMillis = nonNegativeInteger(
      options.exportTimeoutMillis ?? parseEnvironmentMillis(env.OTEL_EXPORTER_OTLP_TIMEOUT, 10_000, "Invalid OTLP export timeout"),
      "Invalid OTLP export timeout",
    );
    const traceSampler = resolveTraceSampler(options.sampler, options.samplerArg, env);
    const ratioSampler = traceSampler.sampler === "traceidratio" ||
      traceSampler.sampler === "parentbased_traceidratio";

    const headersSource = sourceOf(options.headers !== undefined, env.OTEL_EXPORTER_OTLP_HEADERS);
    const sourceHeaders = options.headers !== undefined
      ? options.headers
      : parseHeaders(env.OTEL_EXPORTER_OTLP_HEADERS);
    const headers = normalizeHeaders(sourceHeaders);

    const caPath = options.trustedCertificate ?? env.OTEL_EXPORTER_OTLP_CERTIFICATE;
    const clientCertificatePath = options.clientCertificate;
    const clientPrivateKeyPath = options.clientPrivateKey;
    if (caPath && parsedEndpoint.protocol !== "https:") {
      throw new TypeError("OTEL_EXPORTER_OTLP_CERTIFICATE requires an https endpoint");
    }
    if ((clientCertificatePath === undefined) !== (clientPrivateKeyPath === undefined)) {
      throw new TypeError("Client certificate and private key must be configured together");
    }
    if ((clientCertificatePath || clientPrivateKeyPath) && parsedEndpoint.protocol !== "https:") {
      throw new TypeError("Client TLS requires an https endpoint");
    }

    let trustedCertificateData: Buffer | undefined;
    let clientCertificateData: Buffer | undefined;
    let clientPrivateKeyData: Buffer | undefined;
    try {
      if (caPath) trustedCertificateData = readTrustedCertificate(caPath);
      if (clientCertificatePath && clientPrivateKeyPath) {
        clientCertificateData = readClientCertificate(clientCertificatePath, "Invalid OTLP client certificate");
        clientPrivateKeyData = readPrivateKey(clientPrivateKeyPath);
        createSecureContext({
          ca: trustedCertificateData,
          cert: clientCertificateData,
          key: clientPrivateKeyData,
        });
      } else if (trustedCertificateData) {
        createSecureContext({ ca: trustedCertificateData });
      }
    } catch (error) {
      if (error instanceof TypeError) throw error;
      throw new TypeError("Invalid OTLP TLS configuration");
    }

    const diagnostics: Readonly<Record<string, string>> = Object.freeze({
      endpointOrigin: rawEndpointOrigin(endpoint),
      protocol,
      serviceName,
      metricInterval: formatDuration(metricIntervalMillis),
      exportTimeout: formatDuration(exportTimeoutMillis),
      histogramAggregation,
      histogramAggregationSource: histogramSource,
      captureA2aPayloads: String(captureA2aPayloads),
      redactSensitiveData: String(redactSensitiveData),
      endpointSource,
      protocolSource,
      serviceNameSource,
      metricIntervalSource,
      exportTimeoutSource,
      headersSource,
      sampler: traceSampler.sampler,
      samplerSource: traceSampler.samplerSource,
      ...(ratioSampler
        ? {
            samplerArg: String(traceSampler.samplerArg),
            samplerArgSource: traceSampler.samplerArgSource,
          }
        : {}),
    });

    const result: ResolvedSdkConfig = {
      endpoint,
      protocol,
      serviceName,
      metricIntervalMillis,
      exportTimeoutMillis,
      headers,
      enabled,
      spanBatch: resolveBatch(options.spanBatch, {
        maxQueueSize: 2048,
        maxExportBatchSize: 512,
        scheduleDelayMillis: 5000,
        exportTimeoutMillis: 30000,
      }),
      logBatch: resolveBatch(options.logBatch, {
        maxQueueSize: 2048,
        maxExportBatchSize: 512,
        scheduleDelayMillis: 1000,
        exportTimeoutMillis: 30000,
      }),
      histogramAggregation,
      captureA2aPayloads,
      redactSensitiveData,
      sampler: traceSampler.sampler,
      samplerArg: traceSampler.samplerArg,
      diagnostics,
    };
    if (trustedCertificateData) result.trustedCertificateData = trustedCertificateData;
    if (clientCertificateData) result.clientCertificateData = clientCertificateData;
    if (clientPrivateKeyData) result.clientPrivateKeyData = clientPrivateKeyData;
    return result;
  }

  /**
   * Returns non-secret settings and their origins. Endpoint paths, headers, and
   * TLS material are omitted. The endpoint is reduced to scheme://authority.
   */
  diagnosticSummary(environ: NodeJS.ProcessEnv = process.env): Readonly<Record<string, string>> {
    return this.resolve(environ).diagnostics;
  }
}

function resolveBatch(config: BatchConfig | undefined, defaults: ResolvedBatchConfig): ResolvedBatchConfig {
  if (config !== undefined && (config === null || typeof config !== "object" || Array.isArray(config))) {
    throw new TypeError("Invalid batch processor configuration");
  }
  const result: ResolvedBatchConfig = { ...defaults };
  if (config) {
    for (const key of ["maxQueueSize", "maxExportBatchSize", "scheduleDelayMillis", "exportTimeoutMillis"] as const) {
      const value = config[key];
      if (value !== undefined) result[key] = value;
    }
  }
  if (!Number.isSafeInteger(result.maxQueueSize) || result.maxQueueSize < 1) {
    throw new TypeError("maxQueueSize must be positive");
  }
  if (
    !Number.isSafeInteger(result.maxExportBatchSize) ||
    result.maxExportBatchSize < 1 ||
    result.maxExportBatchSize > result.maxQueueSize
  ) {
    throw new TypeError("maxExportBatchSize must be positive and no larger than maxQueueSize");
  }
  for (const [name, value] of [
    ["scheduleDelayMillis", result.scheduleDelayMillis],
    ["exportTimeoutMillis", result.exportTimeoutMillis],
  ] as const) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new TypeError(`${name} must be non-negative`);
    }
  }
  return result;
}

function select(explicit: string | undefined, environment: string | undefined, fallback: string): string {
  return explicit ?? (environment?.trim() ? environment : fallback);
}

interface ResolvedTraceSampler {
  sampler: TraceSamplerName;
  samplerArg: number;
  samplerSource: ConfigSource;
  samplerArgSource: ConfigSource;
}

function isTraceSamplerName(value: string): value is TraceSamplerName {
  return TRACE_SAMPLER_NAMES.has(value);
}

function resolveTraceSampler(
  explicitSampler: string | undefined,
  explicitArg: number | undefined,
  env: NodeJS.ProcessEnv,
): ResolvedTraceSampler {
  const samplerRaw = select(explicitSampler, env.OTEL_TRACES_SAMPLER, DEFAULT_TRACE_SAMPLER);
  const configuredSource = sourceOf(explicitSampler !== undefined, env.OTEL_TRACES_SAMPLER);
  const normalized = typeof samplerRaw === "string" ? samplerRaw.toLowerCase() : "";
  let sampler: TraceSamplerName = DEFAULT_TRACE_SAMPLER;
  let samplerSource: ConfigSource = "default";
  if (isTraceSamplerName(normalized)) {
    sampler = normalized;
    samplerSource = configuredSource;
  } else {
    diag.warn(`Invalid ${explicitSampler !== undefined ? "sampler" : "OTEL_TRACES_SAMPLER"} value; using ${DEFAULT_TRACE_SAMPLER}`);
  }

  if (sampler !== "traceidratio" && sampler !== "parentbased_traceidratio") {
    return { sampler, samplerArg: 1, samplerSource, samplerArgSource: "default" };
  }

  let samplerArg = 1;
  let samplerArgSource: ConfigSource = "default";
  if (explicitArg !== undefined) {
    if (typeof explicitArg === "number" && Number.isFinite(explicitArg) && explicitArg >= 0 && explicitArg <= 1) {
      samplerArg = explicitArg === 0 ? 0 : explicitArg;
      samplerArgSource = "builder";
    } else {
      diag.warn("Invalid samplerArg value; using 1.0");
    }
  } else if (env.OTEL_TRACES_SAMPLER_ARG !== undefined && env.OTEL_TRACES_SAMPLER_ARG.trim() !== "") {
    const raw = env.OTEL_TRACES_SAMPLER_ARG;
    const parsed = SAMPLER_ARG_TEXT.test(raw) ? Number(raw) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      samplerArg = parsed === 0 ? 0 : parsed;
      samplerArgSource = "environment";
    } else {
      diag.warn("Invalid OTEL_TRACES_SAMPLER_ARG value; using 1.0");
    }
  }
  return { sampler, samplerArg, samplerSource, samplerArgSource };
}

function sourceOf(explicit: boolean, environment: string | undefined): ConfigSource {
  return explicit ? "builder" : environment !== undefined && environment.trim() !== "" ? "environment" : "default";
}

function parseEnvironmentMillis(value: string | undefined, fallback: number, message: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const text = value;
  if (!INTEGER_TEXT.test(text)) throw new TypeError(message);
  const result = Number(text);
  if (!Number.isSafeInteger(result)) throw new TypeError(message);
  return result;
}

function positiveInteger(value: number, message: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(message);
  return value;
}

function nonNegativeInteger(value: number, message: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(message);
  return value;
}

function parseHeaders(value: string | undefined): Record<string, string> {
  if (!value?.trim()) return {};
  const headers: Record<string, string> = {};
  try {
    for (const pair of value.split(",")) {
      const separator = pair.indexOf("=");
      if (separator < 1) throw new Error();
      const name = pair.slice(0, separator);
      // Java URLDecoder semantics: %XX decoding and '+' as space.
      const headerValue = decodeURIComponent(pair.slice(separator + 1).replace(/\+/g, " "));
      if (Object.hasOwn(headers, name)) throw new Error();
      headers[name] = headerValue;
    }
  } catch {
    throw new TypeError("Invalid OTEL_EXPORTER_OTLP_HEADERS");
  }
  return headers;
}

function normalizeHeaders(headers: Readonly<Record<string, string>> | null | undefined): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {};
  try {
    if (headers === null || headers === undefined || typeof headers !== "object" || Array.isArray(headers)) {
      throw new Error();
    }
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase();
      if (
        !HEADER_NAME.test(key) ||
        typeof value !== "string" ||
        /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) ||
        Object.hasOwn(normalized, key)
      ) {
        throw new Error();
      }
      normalized[key] = value;
    }
  } catch {
    throw new TypeError("Invalid OTLP request headers");
  }
  return Object.freeze(normalized);
}

function readTrustedCertificate(path: string): Buffer {
  const errorMessage = "Invalid OTEL_EXPORTER_OTLP_CERTIFICATE";
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch {
    throw new TypeError(errorMessage);
  }
  if (data.length === 0) {
    throw new TypeError(errorMessage);
  }
  if (data.includes(Buffer.from("-----BEGIN CERTIFICATE-----"))) {
    try {
      validatePemCertificates(data.toString("ascii"));
    } catch {
      throw new TypeError(errorMessage);
    }
    return data;
  }
  try {
    // Java accepts either PEM or DER X.509 CA input; Node's TLS options require PEM.
    return Buffer.from(new X509Certificate(data).toString());
  } catch {
    throw new TypeError(errorMessage);
  }
}

function readClientCertificate(path: string, errorMessage: string): Buffer {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch {
    throw new TypeError(errorMessage);
  }
  if (data.length === 0 || !data.includes(Buffer.from("-----BEGIN CERTIFICATE-----"))) {
    throw new TypeError(errorMessage);
  }
  try {
    validatePemCertificates(data.toString("ascii"));
  } catch {
    throw new TypeError(errorMessage);
  }
  return data;
}

function validatePemCertificates(pem: string): void {
  const blocks = pem.match(PEM_CERTIFICATE);
  if (!blocks || blocks.length === 0) throw new Error("No certificates found");
  for (const block of blocks) new X509Certificate(block);
}

function readPrivateKey(path: string): Buffer {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch {
    throw new TypeError("Invalid OTLP client private key");
  }
  if (
    !data.includes(Buffer.from("-----BEGIN ")) ||
    !data.includes(Buffer.from("PRIVATE KEY-----")) ||
    !data.includes(Buffer.from("-----END "))
  ) {
    throw new TypeError("Invalid OTLP client private key");
  }
  return data;
}

/**
 * Returns scheme://authority exactly as configured. Unlike URL.origin this
 * keeps host casing and explicit default ports, matching Java URI rawAuthority.
 */
function rawEndpointOrigin(endpoint: string): string {
  const authorityStart = endpoint.indexOf("://") + 3;
  const pathStart = endpoint.indexOf("/", authorityStart);
  return endpoint.slice(0, pathStart === -1 ? endpoint.length : pathStart);
}

/** Formats a millisecond duration like Java Duration.toString() for diagnostics. */
function formatDuration(millis: number): string {
  if (millis === 0) return "PT0S";
  const hours = Math.floor(millis / 3_600_000);
  const minutes = Math.floor((millis % 3_600_000) / 60_000);
  const seconds = Math.floor((millis % 60_000) / 1000);
  const fraction = millis % 1000;
  let formatted = "PT";
  if (hours > 0) formatted += `${hours}H`;
  if (minutes > 0) formatted += `${minutes}M`;
  if (seconds === 0 && fraction === 0 && formatted.length > 2) return formatted;
  formatted += String(seconds);
  if (fraction > 0) formatted += `.${String(fraction).padStart(3, "0").replace(/0+$/, "")}`;
  return `${formatted}S`;
}
