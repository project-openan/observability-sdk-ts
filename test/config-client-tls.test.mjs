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
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SdkConfig } from "../dist/config.js";
import { TEST_CERTIFICATE_PEM, TEST_PRIVATE_KEY_PEM } from "./tls-fixtures.mjs";

const ENDPOINT = "https://localhost:4318";

function tempDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "openan-ts-client-tls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("client certificate and private key accept a matching PEM pair", (t) => {
  const directory = tempDirectory(t);
  const certificate = join(directory, "client.pem");
  const privateKey = join(directory, "client-key.pem");
  writeFileSync(certificate, TEST_CERTIFICATE_PEM);
  writeFileSync(privateKey, TEST_PRIVATE_KEY_PEM);

  const options = { endpoint: ENDPOINT, clientCertificate: certificate, clientPrivateKey: privateKey };
  const resolved = new SdkConfig(options).resolve({});
  assert.equal(resolved.endpoint, ENDPOINT);
  assert.equal(resolved.clientCertificateData.toString("utf8"), TEST_CERTIFICATE_PEM);
  assert.equal(resolved.clientPrivateKeyData.toString("utf8"), TEST_PRIVATE_KEY_PEM);
  const summary = new SdkConfig(options).diagnosticSummary({});
  assert.equal(summary.endpointOrigin, ENDPOINT);
  assert.equal(JSON.stringify(summary).includes("PRIVATE KEY"), false);
  assert.equal(JSON.stringify(summary).includes("CERTIFICATE"), false);
});

test("client TLS rejects missing files and PEM material that cannot be loaded", (t) => {
  const directory = tempDirectory(t);
  const certificate = join(directory, "client.pem");
  const privateKey = join(directory, "client-key.pem");
  const missing = join(directory, "missing.pem");
  writeFileSync(certificate, TEST_CERTIFICATE_PEM);
  writeFileSync(privateKey, TEST_PRIVATE_KEY_PEM);
  const resolve = (clientCertificate, clientPrivateKey) =>
    new SdkConfig({ endpoint: ENDPOINT, clientCertificate, clientPrivateKey }).resolve({});

  assert.throws(() => resolve(missing, privateKey), {
    message: 'Invalid OTLP client certificate (option "clientCertificate"): cannot read the configured file',
  });
  assert.throws(() => resolve(certificate, missing), {
    message: 'Invalid OTLP client private key (option "clientPrivateKey"): cannot read the configured file',
  });

  const plainText = join(directory, "plain.txt");
  writeFileSync(plainText, "not a PEM file\n");
  assert.throws(() => resolve(plainText, privateKey), {
    message: 'Invalid OTLP client certificate (option "clientCertificate"): expected a PEM certificate',
  });
  assert.throws(() => resolve(certificate, plainText), {
    message: 'Invalid OTLP client private key (option "clientPrivateKey"): expected a PEM private key',
  });

  const invalidCertificate = join(directory, "invalid-cert.pem");
  writeFileSync(
    invalidCertificate,
    "-----BEGIN CERTIFICATE-----\nnot-a-certificate\n-----END CERTIFICATE-----\n",
  );
  assert.throws(() => resolve(invalidCertificate, privateKey), {
    message: 'Invalid OTLP client certificate (option "clientCertificate"): expected a PEM certificate',
  });

  const invalidKey = join(directory, "invalid-key.pem");
  writeFileSync(
    invalidKey,
    "-----BEGIN PRIVATE KEY-----\nnot-a-private-key\n-----END PRIVATE KEY-----\n",
  );
  assert.throws(() => resolve(certificate, invalidKey), {
    message: "Invalid OTLP TLS configuration: the client certificate and private key must be a matching PEM pair",
  });

  const truncatedKey = join(directory, "truncated-key.pem");
  writeFileSync(truncatedKey, "-----BEGIN PRIVATE KEY-----\ntruncated\n");
  assert.throws(() => resolve(certificate, truncatedKey), {
    message: 'Invalid OTLP client private key (option "clientPrivateKey"): expected a PEM private key',
  });
});

test("client TLS rejects a private key that does not match the certificate", (t) => {
  const directory = tempDirectory(t);
  const certificate = join(directory, "client.pem");
  const mismatchedKey = join(directory, "other-key.pem");
  writeFileSync(certificate, TEST_CERTIFICATE_PEM);
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  writeFileSync(mismatchedKey, privateKey);

  assert.throws(() => new SdkConfig({
    endpoint: ENDPOINT,
    clientCertificate: certificate,
    clientPrivateKey: mismatchedKey,
  }).resolve({}), {
    message: "Invalid OTLP TLS configuration: the client certificate and private key must be a matching PEM pair",
  });
});
