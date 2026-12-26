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
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SdkConfig } from "../dist/config.js";
import { resolveServiceInstanceId } from "../dist/sdk.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("SdkConfig defaults and diagnostic summary match Java settings", () => {
  const resolved = new SdkConfig({}).resolve({});
  assert.equal(resolved.endpoint, "http://localhost:4317");
  assert.equal(resolved.protocol, "grpc");
  assert.equal(resolved.serviceName, "unknown_service");
  assert.equal(resolved.metricIntervalMillis, 60_000);
  assert.equal(resolved.exportTimeoutMillis, 10_000);
  assert.equal(resolved.histogramAggregation, "explicit_bucket_histogram");
  assert.equal(resolved.captureA2aPayloads, true);
  assert.equal(resolved.redactSensitiveData, false);
  assert.equal(resolved.sampler, "parentbased_always_on");
  assert.equal(resolved.samplerArg, 1);
  assert.deepEqual(resolved.spanBatch, {
    maxQueueSize: 2048,
    maxExportBatchSize: 512,
    scheduleDelayMillis: 5000,
    exportTimeoutMillis: 30000,
  });
  assert.deepEqual(resolved.logBatch, {
    maxQueueSize: 2048,
    maxExportBatchSize: 512,
    scheduleDelayMillis: 1000,
    exportTimeoutMillis: 30000,
  });
  const summary = new SdkConfig({}).diagnosticSummary({});
  assert.deepEqual(summary, {
    endpointOrigin: "http://localhost:4317",
    protocol: "grpc",
    serviceName: "unknown_service",
    metricInterval: "PT1M",
    exportTimeout: "PT10S",
    histogramAggregation: "explicit_bucket_histogram",
    histogramAggregationSource: "default",
    captureA2aPayloads: "true",
    redactSensitiveData: "false",
    endpointSource: "default",
    protocolSource: "default",
    serviceNameSource: "default",
    metricIntervalSource: "default",
    exportTimeoutSource: "default",
    headersSource: "default",
    sampler: "parentbased_always_on",
    samplerSource: "default",
  });
  assert.equal(Object.isFrozen(summary), true);
  for (const value of Object.values(summary)) assert.equal(typeof value, "string");
});

test("environment values are parsed with OTLP units, encoding, and source tracking", () => {
  const env = {
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_SERVICE_NAME: "env-service",
    OTEL_METRIC_EXPORT_INTERVAL: "123",
    OTEL_EXPORTER_OTLP_TIMEOUT: "456",
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20token,x-value=a%3Db%2Cc,plus=a+b",
    OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION: "BASE2_EXPONENTIAL_BUCKET_HISTOGRAM",
  };
  const config = new SdkConfig({});
  const resolved = config.resolve(env);
  assert.equal(resolved.endpoint, "http://localhost:4318");
  assert.equal(resolved.protocol, "http/protobuf");
  assert.equal(resolved.serviceName, "env-service");
  assert.equal(resolved.metricIntervalMillis, 123);
  assert.equal(resolved.exportTimeoutMillis, 456);
  assert.equal(resolved.histogramAggregation, "base2_exponential_bucket_histogram");
  assert.deepEqual(resolved.headers, {
    authorization: "Bearer token",
    "x-value": "a=b,c",
    plus: "a b",
  });
  const summary = config.diagnosticSummary(env);
  assert.equal(summary.endpointSource, "default");
  for (const key of ["protocolSource", "serviceNameSource", "metricIntervalSource",
    "exportTimeoutSource", "headersSource", "histogramAggregationSource"]) {
    assert.equal(summary[key], "environment", key);
  }
  assert.equal(summary.metricInterval, "PT0.123S");
  assert.equal(summary.exportTimeout, "PT0.456S");
});

test("explicit options override environment values and keep raw headers", () => {
  const config = new SdkConfig({
    endpoint: "https://collector.example:4318/private-secret",
    protocol: "grpc",
    serviceName: "explicit",
    metricIntervalMillis: 2000,
    exportTimeoutMillis: 321,
    headers: { Authorization: "Bearer explicit+raw", "X-Test": "value" },
    histogramAggregation: "base2_exponential_bucket_histogram",
    captureA2aPayloads: false,
    redactSensitiveData: true,
  });
  const env = {
    OTEL_SERVICE_NAME: "environment",
    OTEL_METRIC_EXPORT_INTERVAL: "invalid",
    OTEL_EXPORTER_OTLP_TIMEOUT: "invalid",
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20environment,environment-only=x",
    OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION: "invalid",
  };
  const resolved = config.resolve(env);
  assert.equal(resolved.serviceName, "explicit");
  assert.equal(resolved.metricIntervalMillis, 2000);
  assert.equal(resolved.exportTimeoutMillis, 321);
  assert.deepEqual(resolved.headers, { authorization: "Bearer explicit+raw", "x-test": "value" });
  assert.equal(resolved.histogramAggregation, "base2_exponential_bucket_histogram");
  assert.equal(resolved.captureA2aPayloads, false);
  assert.equal(resolved.redactSensitiveData, true);
  const summary = config.diagnosticSummary(env);
  assert.equal(summary.endpointOrigin, "https://collector.example:4318");
  assert.equal(summary.endpointSource, "builder");
  assert.equal(summary.protocolSource, "builder");
  assert.equal(summary.serviceNameSource, "builder");
  assert.equal(summary.metricIntervalSource, "builder");
  assert.equal(summary.exportTimeoutSource, "builder");
  assert.equal(summary.headersSource, "builder");
  assert.equal(summary.histogramAggregationSource, "builder");
  assert.equal(summary.captureA2aPayloads, "false");
  assert.equal(summary.redactSensitiveData, "true");
  assert.equal(JSON.stringify(summary).includes("private-secret"), false);
  assert.equal(JSON.stringify(summary).includes("explicit+raw"), false);
});

test("zero timeouts are allowed while negative or invalid values are rejected", () => {
  const zero = new SdkConfig({
    exportTimeoutMillis: 0,
    spanBatch: { scheduleDelayMillis: 0, exportTimeoutMillis: 0 },
    logBatch: { scheduleDelayMillis: 0, exportTimeoutMillis: 0 },
  }).resolve({});
  assert.equal(zero.exportTimeoutMillis, 0);
  assert.equal(zero.spanBatch.scheduleDelayMillis, 0);
  assert.equal(zero.spanBatch.exportTimeoutMillis, 0);
  assert.equal(zero.logBatch.scheduleDelayMillis, 0);
  assert.equal(zero.logBatch.exportTimeoutMillis, 0);
  assert.equal(new SdkConfig({}).diagnosticSummary({ OTEL_EXPORTER_OTLP_TIMEOUT: "0" }).exportTimeout, "PT0S");
  assert.equal(new SdkConfig({}).resolve({ OTEL_EXPORTER_OTLP_TIMEOUT: "0" }).exportTimeoutMillis, 0);

  assert.throws(() => new SdkConfig({ metricIntervalMillis: 0 }).resolve({}), /Invalid OTEL_METRIC_EXPORT_INTERVAL/);
  assert.throws(() => new SdkConfig({ metricIntervalMillis: -1 }).resolve({}), /Invalid OTEL_METRIC_EXPORT_INTERVAL/);
  assert.throws(() => new SdkConfig({ metricIntervalMillis: 1.5 }).resolve({}), /Invalid OTEL_METRIC_EXPORT_INTERVAL/);
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_METRIC_EXPORT_INTERVAL: "0" }), /Invalid OTEL_METRIC_EXPORT_INTERVAL/);
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_METRIC_EXPORT_INTERVAL: "-100" }), /Invalid OTEL_METRIC_EXPORT_INTERVAL/);
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_METRIC_EXPORT_INTERVAL: "not-a-number" }), /Invalid OTEL_METRIC_EXPORT_INTERVAL/);
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_METRIC_EXPORT_INTERVAL: " 1000 " }), /Invalid OTEL_METRIC_EXPORT_INTERVAL/);
  assert.throws(() => new SdkConfig({ exportTimeoutMillis: -1 }).resolve({}), /Invalid OTLP export timeout/);
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_EXPORTER_OTLP_TIMEOUT: "-1" }), /Invalid OTLP export timeout/);
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_EXPORTER_OTLP_TIMEOUT: "not-a-number" }), /Invalid OTLP export timeout/);
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_EXPORTER_OTLP_TIMEOUT: " 1000 " }), /Invalid OTLP export timeout/);
  assert.throws(() => new SdkConfig({ spanBatch: { scheduleDelayMillis: -1 } }).resolve({}), /non-negative/);
  assert.throws(() => new SdkConfig({ spanBatch: { exportTimeoutMillis: -1 } }).resolve({}), /non-negative/);
  assert.throws(() => new SdkConfig({ spanBatch: { maxQueueSize: 10, maxExportBatchSize: 11 } }).resolve({}), /maxExportBatchSize/);
  assert.throws(() => new SdkConfig({ spanBatch: { maxQueueSize: 0 } }).resolve({}), /maxQueueSize/);
});

test("diagnostic durations follow Java Duration.toString formatting", () => {
  const cases = [
    [1, "PT0.001S"],
    [100, "PT0.1S"],
    [123, "PT0.123S"],
    [1000, "PT1S"],
    [1500, "PT1.5S"],
    [5000, "PT5S"],
    [60_000, "PT1M"],
    [60_001, "PT1M0.001S"],
    [61_500, "PT1M1.5S"],
    [90_000, "PT1M30S"],
    [3_600_000, "PT1H"],
    [3_723_040, "PT1H2M3.04S"],
    [86_400_000, "PT24H"],
  ];
  assert.equal(new SdkConfig({ exportTimeoutMillis: 0 }).diagnosticSummary({}).exportTimeout, "PT0S");
  for (const [millis, expected] of cases) {
    const summary = new SdkConfig({
      metricIntervalMillis: millis,
      exportTimeoutMillis: millis,
    }).diagnosticSummary({});
    assert.equal(summary.metricInterval, expected, `metricInterval ${millis}`);
    assert.equal(summary.exportTimeout, expected, `exportTimeout ${millis}`);
  }
});

test("diagnostic endpointOrigin keeps Java raw authority casing and explicit ports", () => {
  const cases = [
    ["https://Collector.Example:443/path", "https://Collector.Example:443"],
    ["http://LOCALHOST:80", "http://LOCALHOST:80"],
    ["https://Collector.Example:443/", "https://Collector.Example:443"],
    ["http://[::1]:4317/private", "http://[::1]:4317"],
  ];
  for (const [endpoint, expected] of cases) {
    const resolved = new SdkConfig({ endpoint }).resolve({});
    assert.equal(resolved.diagnostics.endpointOrigin, expected, endpoint);
    assert.equal(new SdkConfig({ endpoint }).diagnosticSummary({}).endpointOrigin, expected, endpoint);
  }
  const configured = new SdkConfig({ endpoint: "https://Collector.Example:443/path" }).resolve({});
  assert.equal(configured.endpoint, "https://Collector.Example:443/path");
});

test("configuration errors are sanitized and name the setting", () => {
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_EXPORTER_OTLP_PROTOCOL: "http/json" }), {
    message: "Invalid OTEL_EXPORTER_OTLP_PROTOCOL",
  });
  assert.throws(() => new SdkConfig({ protocol: "http" }).resolve({}), {
    message: "Invalid OTEL_EXPORTER_OTLP_PROTOCOL",
  });
  for (const endpoint of ["ftp://localhost:4317", "http:///path", "http://localhost:4317?x=1", "http://localhost:4317#frag",
    "http://user:pass@127.0.0.1:4317", "ht!tp://invalid"]) {
    assert.throws(() => new SdkConfig({ endpoint }).resolve({}), {
      message: "Invalid OTEL_EXPORTER_OTLP_ENDPOINT",
    }, endpoint);
  }
  assert.throws(() => new SdkConfig({ serviceName: "   " }).resolve({}), { message: "serviceName is empty" });
  assert.throws(() => new SdkConfig({ histogramAggregation: "unknown" }).resolve({}), {
    message: "Invalid OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION",
  });
  assert.throws(() => new SdkConfig({}).resolve({ OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION: "unknown" }), {
    message: "Invalid OTEL_EXPORTER_OTLP_METRICS_DEFAULT_HISTOGRAM_AGGREGATION",
  });
  assert.throws(() => new SdkConfig({ enabled: "true" }).resolve({}), /enabled must be a boolean/);
  assert.throws(() => new SdkConfig({ captureA2aPayloads: "true" }).resolve({}), /captureA2aPayloads must be a boolean/);
  assert.throws(() => new SdkConfig({ redactSensitiveData: 1 }).resolve({}), /redactSensitiveData must be a boolean/);
});

test("header validation rejects invalid names, values, and duplicates without leaking values", () => {
  const cases = [
    [{ OTEL_EXPORTER_OTLP_HEADERS: "novalue" }, /Invalid OTEL_EXPORTER_OTLP_HEADERS/],
    [{ OTEL_EXPORTER_OTLP_HEADERS: "x=a,x=b" }, /Invalid OTEL_EXPORTER_OTLP_HEADERS/],
    [{ OTEL_EXPORTER_OTLP_HEADERS: "=test-secret" }, /Invalid OTEL_EXPORTER_OTLP_HEADERS/],
    [{ OTEL_EXPORTER_OTLP_HEADERS: "x=%ZZ" }, /Invalid OTEL_EXPORTER_OTLP_HEADERS/],
  ];
  for (const [env, pattern] of cases) {
    assert.throws(() => new SdkConfig({}).resolve(env), (error) => {
      assert.match(error.message, pattern);
      assert.equal(error.message.includes("test-secret"), false);
      return true;
    });
  }
  for (const headers of [
    { "X Test": "value" },
    { " X-Test": "value" },
    { "X-Test": "value\nwith\nnewline" },
    { "X-Test": "value\rtest" },
    { "X-Test": "value\0null" },
    { "X-Test": "value\u007f" },
    { "X-Test": "first", "x-test": "second" },
    { "X-Test": null },
  ]) {
    assert.throws(() => new SdkConfig({ headers }).resolve({}), { message: "Invalid OTLP request headers" });
  }
  const valid = new SdkConfig({ headers: { "X-Test": "value\ttab", "1st-header": "value" } }).resolve({});
  assert.deepEqual(valid.headers, { "x-test": "value\ttab", "1st-header": "value" });
  assert.deepEqual(new SdkConfig({}).resolve({ OTEL_EXPORTER_OTLP_HEADERS: "" }).headers, {});
  assert.deepEqual(new SdkConfig({}).resolve({ OTEL_EXPORTER_OTLP_HEADERS: "   " }).headers, {});
});

test("TLS configuration requires HTTPS and paired client credentials", () => {
  assert.throws(() => new SdkConfig({
    endpoint: "http://localhost:4318",
    trustedCertificate: "missing-ca.pem",
  }).resolve({}), /OTEL_EXPORTER_OTLP_CERTIFICATE requires an https endpoint/);
  assert.throws(() => new SdkConfig({
    endpoint: "http://localhost:4318",
    clientCertificate: "client.pem",
    clientPrivateKey: "key.pem",
  }).resolve({}), /Client TLS requires an https endpoint/);
  assert.throws(() => new SdkConfig({
    endpoint: "https://localhost:4318",
    clientCertificate: "client.pem",
  }).resolve({}), /Client certificate and private key must be configured together/);
  assert.throws(() => new SdkConfig({
    endpoint: "https://localhost:4318",
    trustedCertificate: "missing-private-location-ca.pem",
  }).resolve({}), (error) => {
    assert.equal(error.message, "Invalid OTEL_EXPORTER_OTLP_CERTIFICATE");
    assert.equal(error.message.includes("missing-private-location-ca.pem"), false);
    return true;
  });
  assert.throws(() => new SdkConfig({}).resolve({
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4317",
    OTEL_EXPORTER_OTLP_CERTIFICATE: "some-cert.pem",
  }), /requires an https endpoint/);
});

test("service.instance.id resolution follows Java environment parsing", () => {
  assert.match(resolveServiceInstanceId(undefined), UUID);
  assert.notEqual(resolveServiceInstanceId(undefined), resolveServiceInstanceId(undefined));
  assert.equal(resolveServiceInstanceId("other=x,service.instance.id=node%2Fa+b"), "node/a+b");
  assert.equal(resolveServiceInstanceId("service.instance.id= first ,service.instance.id=second "), "second");
  assert.equal(resolveServiceInstanceId("service.instance.id=%20node%20"), " node ");
  assert.equal(resolveServiceInstanceId(undefined, "existing"), "existing");
  assert.match(resolveServiceInstanceId("service.instance.id="), UUID);
  assert.match(resolveServiceInstanceId("service.instance.id=%20%20"), UUID);
  assert.match(resolveServiceInstanceId("service.instance.id=bad%ZZ"), UUID);
  assert.match(resolveServiceInstanceId("service.instance.id=" + "x".repeat(201)), UUID);
  assert.match(resolveServiceInstanceId(undefined, "   "), UUID);
  assert.equal(resolveServiceInstanceId("service.instance.id=" + "x".repeat(200)), "x".repeat(200));
});

test("trusted CA accepts PEM bundles and DER X.509 input and rejects invalid certificates", () => {
  const directory = mkdtempSync(join(tmpdir(), "openan-ts-ca-"));
  try {
    const certificate = [
      "-----BEGIN CERTIFICATE-----",
      "MIIDCTCCAfGgAwIBAgIUePkBODa0S7EPMExOVwhMKhAsa6swDQYJKoZIhvcNAQEL",
      "BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyMjAyMDgzOFoXDTM2MTIx",
      "OTAyMDgzOFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF",
      "AAOCAQ8AMIIBCgKCAQEAxogs1ndeQb/g1KZXcLEWtxh1l6i9gJp+Z359OsKRPpQj",
      "EWyyVMqth0PzXXfcoBUrZYezCt/HObWqyeWxW8IpeVICW/EXVy97JlfFmazL0rWO",
      "hZIBZT6wF4b/v1qLnaNTQlMcXm3jhRi+QlczMGiy9MOaUe67JXVSyQC+cRvHyaXC",
      "BXDFRmq7OEkhvFOlmzoA2GyjWviPj7hVjGAb2GtDT2FlDShPYzJCsBNTMcf9ISLY",
      "5g30rQy2w22EOSniiTb36RnhNtUIPP4c7tLu7APCo5EeIrkVMwIHOZPCPqai+F81",
      "xB29YXn9jyAdINsbPRUR6m0S8BwaMaY7WB736EDZtwIDAQABo1MwUTAdBgNVHQ4E",
      "FgQU2CpprUR/JFo0bfd6Wru9VRcLsVYwHwYDVR0jBBgwFoAU2CpprUR/JFo0bfd6",
      "Wru9VRcLsVYwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAAzcn",
      "rdS3utnadTj6BzVBzVF/j6SDQkY9JGAhsLbJMWu5cYyI3Ou+zsq6bT7dttMjxkBy",
      "+37/1DTeuYyzJ+1n2+m5ewMWOF5x3S76Bq8UF8BMjDfombmEAqaqZUhJ1weV+l0K",
      "cWcjMhoK4oVDrgg+YL94AzFgfXsxp6g/aVZEkiv2GU2Cc6nHbISI6BYpRcYGiUu/",
      "Bx7wX4JiTLKoo7cRjMEAoO4Tk3pRkzlIT01j72vgQOUR+0YnC/ZG7akBzePcNT9J",
      "6jKeM7jGv3ghE7FopJRBBaHJq2QUWZUbd3YeaJvH5/t9w3W3OZ2W+O1K0TRUL1Oj",
      "mhbgcTrlYiAlfkSjqQ==",
      "-----END CERTIFICATE-----",
      "",
    ].join("\n");
    const pemPath = join(directory, "ca.pem");
    const derPath = join(directory, "ca.der");
    const badPath = join(directory, "bad.pem");
    writeFileSync(pemPath, certificate);
    writeFileSync(derPath, new X509Certificate(certificate).raw);
    writeFileSync(badPath, "-----BEGIN CERTIFICATE-----\nnot-a-certificate\n-----END CERTIFICATE-----\n");

    const pem = new SdkConfig({ endpoint: "https://localhost:4318", trustedCertificate: pemPath }).resolve({});
    assert.ok(pem.trustedCertificateData?.includes(Buffer.from("-----BEGIN CERTIFICATE-----")));
    const der = new SdkConfig({ endpoint: "https://localhost:4318", trustedCertificate: derPath }).resolve({});
    assert.ok(der.trustedCertificateData?.includes(Buffer.from("-----BEGIN CERTIFICATE-----")));
    assert.throws(() => new SdkConfig({ endpoint: "https://localhost:4318", trustedCertificate: badPath }).resolve({}), {
      message: "Invalid OTEL_EXPORTER_OTLP_CERTIFICATE",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("trace sampler environment values and ratio arguments follow OpenTelemetry conventions", () => {
  const config = new SdkConfig({});
  const env = {
    OTEL_TRACES_SAMPLER: "PARENTBASED_TRACEIDRATIO",
    OTEL_TRACES_SAMPLER_ARG: "0.25",
  };
  const resolved = config.resolve(env);
  assert.equal(resolved.sampler, "parentbased_traceidratio");
  assert.equal(resolved.samplerArg, 0.25);
  const summary = config.diagnosticSummary(env);
  assert.equal(summary.sampler, "parentbased_traceidratio");
  assert.equal(summary.samplerArg, "0.25");
  assert.equal(summary.samplerSource, "environment");
  assert.equal(summary.samplerArgSource, "environment");

  const zero = config.resolve({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "0" });
  assert.equal(zero.samplerArg, 0);
  assert.equal(zero.diagnostics.samplerArg, "0");
  const one = config.resolve({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "1e0" });
  assert.equal(one.samplerArg, 1);

  const alwaysOn = config.resolve({ OTEL_TRACES_SAMPLER: "ALWAYS_ON", OTEL_TRACES_SAMPLER_ARG: "0.25" });
  assert.equal(alwaysOn.sampler, "always_on");
  assert.equal(alwaysOn.samplerArg, 1);
  assert.equal(alwaysOn.diagnostics.samplerArg, undefined);
  assert.equal(alwaysOn.diagnostics.samplerArgSource, undefined);

  const defaults = config.resolve({ OTEL_TRACES_SAMPLER_ARG: "0.25" });
  assert.equal(defaults.sampler, "parentbased_always_on");
  assert.equal(defaults.samplerArg, 1);
  assert.equal(defaults.diagnostics.samplerSource, "default");
  assert.equal(defaults.diagnostics.samplerArg, undefined);
});

test("explicit trace sampler options override environment values and record builder sources", () => {
  const config = new SdkConfig({ sampler: "traceidratio", samplerArg: 0.5 });
  const env = { OTEL_TRACES_SAMPLER: "always_off", OTEL_TRACES_SAMPLER_ARG: "0.1" };
  const resolved = config.resolve(env);
  assert.equal(resolved.sampler, "traceidratio");
  assert.equal(resolved.samplerArg, 0.5);
  const summary = config.diagnosticSummary(env);
  assert.equal(summary.samplerSource, "builder");
  assert.equal(summary.samplerArgSource, "builder");
  assert.equal(summary.samplerArg, "0.5");

  const mixed = new SdkConfig({ sampler: "parentbased_traceidratio" }).resolve({
    OTEL_TRACES_SAMPLER: "always_off",
    OTEL_TRACES_SAMPLER_ARG: "0.2",
  });
  assert.equal(mixed.sampler, "parentbased_traceidratio");
  assert.equal(mixed.samplerArg, 0.2);
  assert.equal(mixed.diagnostics.samplerSource, "builder");
  assert.equal(mixed.diagnostics.samplerArgSource, "environment");
});

test("invalid trace sampler values fall back to default and invalid arguments to 1.0", () => {
  const config = new SdkConfig({});
  const invalidSampler = config.resolve({ OTEL_TRACES_SAMPLER: "not_a_sampler" });
  assert.equal(invalidSampler.sampler, "parentbased_always_on");
  assert.equal(invalidSampler.samplerArg, 1);
  assert.equal(invalidSampler.diagnostics.samplerSource, "default");
  const explicitInvalid = new SdkConfig({ sampler: "bogus" }).resolve({});
  assert.equal(explicitInvalid.sampler, "parentbased_always_on");
  assert.equal(explicitInvalid.diagnostics.samplerSource, "default");

  for (const arg of ["-0.1", "1.1", "not-a-number", "Infinity", "NaN", "0x1", " 0.5 "]) {
    const resolved = config.resolve({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: arg });
    assert.equal(resolved.sampler, "traceidratio", arg);
    assert.equal(resolved.samplerArg, 1, arg);
    assert.equal(resolved.diagnostics.samplerSource, "environment", arg);
    assert.equal(resolved.diagnostics.samplerArg, "1", arg);
    assert.equal(resolved.diagnostics.samplerArgSource, "default", arg);
  }
  for (const arg of [-0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
    const resolved = new SdkConfig({ sampler: "parentbased_traceidratio", samplerArg: arg }).resolve({});
    assert.equal(resolved.samplerArg, 1, String(arg));
    assert.equal(resolved.diagnostics.samplerArgSource, "default", String(arg));
  }
  const blankArg = config.resolve({ OTEL_TRACES_SAMPLER: "traceidratio", OTEL_TRACES_SAMPLER_ARG: "  " });
  assert.equal(blankArg.samplerArg, 1);
  assert.equal(blankArg.diagnostics.samplerArgSource, "default");
});
