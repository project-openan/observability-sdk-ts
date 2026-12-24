# A2A adapter integration guide

[简体中文](../zh/A2A集成指南.md) · [Signal catalog](signal-catalog.md) · [API reference](api-reference.md) · [OpenTelemetry mapping](otel-mapping.md)

This guide covers `openan-observability-sdk-a2a`, the optional package in the repository's `a2a/` directory. It implements the official `@a2a-js/sdk` `A2APlugin` hooks and records A2A calls through an OpenAN `Observability` facade. The adapter only observes: the official SDK's `Client`, `DefaultRequestHandler`, transports, handlers, and stream lifecycle perform the actual work. It does not create another client, transport, or request handler, and the core `openan-observability-sdk` package does not depend on A2A.

The adapter is an optional package inside this repository, not a separately published npm package. It is not part of the core `openan-observability-sdk` release.

> **Dependency status.** The published `@a2a-js/sdk` 1.3.0 does **not** contain the `@a2a-js/sdk/plugins` entry point or `A2APlugin`. The official repository's `main` branch contains that API at commit `e324a1c57ebedc0eda1d66871883cb9959ed1dc4` (the SDK's `package.json` still reports 1.3.0 there). The adapter targets that API, so it needs an official release that ships the plugins entry point, or the internal tarball installation described below. The `>=1.3.0 <2` peer range records the intended A2A SDK generation; npm 1.3.0 alone cannot run this adapter.

## Compatibility

| Component | Requirement |
| --- | --- |
| Node.js | 22.15.0 or later |
| OpenAN core | `openan-observability-sdk` ^1.0.0 |
| Official A2A SDK | `@a2a-js/sdk` with `@a2a-js/sdk/plugins`; the adapter targets official commit `e324a1c57ebedc0eda1d66871883cb9959ed1dc4` |

## Install for internal evaluation (before the official release)

The adapter is **not published to npm**. Until an official `@a2a-js/sdk` release includes the `plugins` entry point, internal consumers should install the pinned local tarballs instead of depending on `a2a/` as a workspace package.

After setting up the repository (`npm install` at the root, then `npm --prefix a2a install --no-package-lock`), run once from the repository root:

```sh
npm --prefix a2a run test:consumer
```

This builds the pinned official SDK, the core package, and the adapter, installs all three tarballs into a fresh temporary project, and verifies runtime trace propagation and TypeScript types. It leaves these artifacts under `a2a/.cache/`:

- `a2a-js-sdk-e324a1c57ebe.tgz`
- `consumer-pack/openan-observability-sdk-1.0.0.tgz`
- `consumer-pack/openan-observability-sdk-a2a-1.0.0.tgz`

Install the three tarballs together in the application:

```sh
npm install \
  /path/to/observability-sdk-ts/a2a/.cache/a2a-js-sdk-e324a1c57ebe.tgz \
  /path/to/observability-sdk-ts/a2a/.cache/consumer-pack/openan-observability-sdk-1.0.0.tgz \
  /path/to/observability-sdk-ts/a2a/.cache/consumer-pack/openan-observability-sdk-a2a-1.0.0.tgz
```

Use the same application code shown under [Register the plugin](#register-the-plugin). Keep exactly one `@a2a-js/sdk` copy in the application: the npm 1.3.0 package has no `./plugins` export, and a mixed install can make plugin types and runtime hooks refer to different copies. In a workspace/monorepo, add an override/resolution that maps `@a2a-js/sdk` to the tarball for every package, then verify deduplication with `npm ls @a2a-js/sdk` (or the equivalent for your package manager). Do not wire `prepare:a2a-sdk` into application install scripts; it is only for repository development.

### Release policy

Do not publish this adapter while the required official `@a2a-js/sdk/plugins` API has no released version. After the official release: update the peer and dev dependency to that version, make the pinned-HEAD preparation unnecessary in build/test, verify against the released package, then publish the core and adapter and replace these internal instructions with `npm install @a2a-js/sdk@<version> openan-observability-sdk openan-observability-sdk-a2a`.

## Build and test locally

The adapter's dev dependency `openan-observability-sdk: file:..` links it to the repository root. Build the core first so that `openan-observability-sdk/dist` exists:

```sh
# From the repository root
npm install
npm run build
```

Then install and build the adapter. `npm install --no-package-lock` installs the published `@a2a-js/sdk` 1.3.0, which has no plugins entry point; the preparation step below replaces it in `a2a/node_modules` with a build of the pinned official commit.

```sh
cd a2a
npm install --no-package-lock
npm run prepare:a2a-sdk   # optional: build and install the pinned SDK build
npm run build
npm run typecheck
npm test
```

- `npm run build` runs the preparation script and then compiles TypeScript to `a2a/dist`.
- `npm run typecheck` runs the preparation script and `tsc --noEmit`.
- `npm test` runs the build, then runs the adapter tests under `a2a/test`.
- `npm run prepare:a2a-sdk` can be run explicitly. `build`, `typecheck`, and `test` invoke the same script automatically.
- The preparation script resolves its own paths, so the scripts also work from the repository root with `npm --prefix a2a ...`.

### How local SDK preparation works

`a2a/scripts/prepare-a2a-sdk.mjs` checks for `node_modules/@a2a-js/sdk/dist/plugins`. When it is missing, the script:

1. fetches the official repository at the pinned commit into `a2a/.cache/a2a-js`;
2. runs `npm ci --ignore-scripts` and `npm run build` in that checkout;
3. packs the SDK as `a2a/.cache/a2a-js-sdk-e324a1c57ebe.tgz`;
4. installs that tarball into the adapter's `node_modules` with `npm install --no-save --no-package-lock`.

The first run needs `git` and network access. Later runs reuse the installed build or the cached tarball. Nothing is saved to `package.json` or a lockfile, and `a2a/.cache` is ignored by git. Running `npm install --no-package-lock` again can restore the published 1.3.0; the next `build`, `typecheck`, or `test` reinstalls the prepared SDK automatically.

The `prepare:a2a-sdk` script is only for developing and testing this repository; it is not an application installation method. Before an official release that ships the plugins API, applications should use the three local tarballs described under [Install for internal evaluation](#install-for-internal-evaluation-before-the-official-release). After the official release, install `@a2a-js/sdk@<version>`, `openan-observability-sdk`, and `openan-observability-sdk-a2a` from npm.

## Register the plugin

`createA2APlugin(observe, options)` returns an `A2APlugin`; `new OpenanA2APlugin(observe, options)` is the same class. The plugin is bound to the `Observability` facade you pass to it. Register the plugin once on the official client or handler; every call through that object is then observed.

```ts
import { ObservabilitySdk } from "openan-observability-sdk";
import { createA2APlugin } from "openan-observability-sdk-a2a";
import type { AgentCard } from "@a2a-js/sdk";
import {
  Client,
  ClientFactory,
  ClientFactoryOptions,
  type Transport,
} from "@a2a-js/sdk/client";
import {
  DefaultRequestHandler,
  type AgentExecutor,
  type TaskStore,
} from "@a2a-js/sdk/server";

// Application objects: use your real transport, card, store, and executor.
declare const transport: Transport;
declare const agentCard: AgentCard;
declare const taskStore: TaskStore;
declare const agentExecutor: AgentExecutor;

const sdk = ObservabilitySdk.start({ serviceName: "diagnosis-agent" });
const observe = sdk.observe();
const knownTaskTypes = new Map<unknown, string>();

const plugin = createA2APlugin(observe, {
  attributeProvider(operation, request) {
    // Return only application-known attributes. Never return message text,
    // credentials, or payload fields you cannot obtain cheaply.
    if (operation !== "SendMessage" && operation !== "SendStreamingMessage") {
      return undefined;
    }
    const taskType = knownTaskTypes.get(request);
    return taskType === undefined
      ? undefined
      : { "extension.name": "task-t", "task.type": taskType };
  },
  responseObserver(operation, _request, _response, span) {
    // Runs with `span` current while it is still open. Add accepted
    // attributes if needed, but never call span.end() or span.close():
    // the plugin owns the span lifecycle.
    if (operation === "GetTask") {
      span.attributes({ "gen_ai.agent.id": "diagnosis-agent" });
    }
  },
});

// Client: every call through this Client is observed.
const client = new Client(transport, agentCard, { plugins: [plugin] });

// Or configure clients created through the factory.
const factory = new ClientFactory(
  ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
    clientConfig: { plugins: [plugin] },
  }),
);

// Server: at the targeted SDK commit, options is the last constructor
// argument. The optional dependencies before it can be passed normally.
const handler = new DefaultRequestHandler(
  agentCard,
  taskStore,
  agentExecutor,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  { plugins: [plugin] },
);

// Use `client` / `factory.createFromAgentCard(agentCard)` and `handler` in
// your application. At shutdown, flush and close the SDK through your
// application lifecycle: await sdk.flush(); await sdk.close();
```

Notes:

- Register the plugin with the `{ plugins: [plugin] }` field of the official `Client` config, `ClientFactoryOptions.clientConfig.plugins`, or `DefaultRequestHandlerOptions.plugins`. The factory's `createFrom` merges plugin arrays.
- The official `DefaultRequestHandler` constructor at the targeted commit takes the options object as its ninth (last) parameter, after `agentCard`, `taskStore`, `agentExecutor`, `eventBusManager`, `pushNotificationStore`, `pushNotificationSender`, `extendedAgentCardProvider`, and `agentCardSignatureGenerator`. Pass any real optional dependencies in those positions. The plugins API is unreleased and may change before its official release; check the constructor and option field against the SDK revision you prepare.
- Client and server can receive the same plugin instance when it is bound to the same `observe` facade. Per-call state is kept in `WeakMap`s keyed by the official `RequestOptions` (client) and `ServerCallContext` (server), so the plugin keeps no global state and several clients or handlers can share or use separate instances.
- The plugin only reads and records. Request and response payloads, stream events, and errors passed to the official SDK are not replaced.

## What is recorded

| Operations | Side | Spans | Metrics |
| --- | --- | --- | --- |
| All supported operations | client | main `<operation>` span (CLIENT) | `gen_ai.client.operation.duration` |
| `SendStreamingMessage`, `SubscribeToTask` | client | plus `<operation>-event` CLIENT child per event and `<operation>-end` CLIENT child at the end | plus `gen_ai.agent.a2a.streaming.duration` |
| All supported operations except `GetExtendedAgentCard` | server | main `<operation>` span (SERVER) | none |
| `SendStreamingMessage`, `SubscribeToTask` | server | plus `<operation>-event` and `<operation>-end` SERVER children | none |

All eleven supported operations are `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`, `CreateTaskPushNotificationConfig`, `GetTaskPushNotificationConfig`, `ListTaskPushNotificationConfigs`, `DeleteTaskPushNotificationConfig`, `GetExtendedAgentCard`, and `SubscribeToTask`.

Span and metric behavior:

- The main span starts before the call and ends after the unary result or the final stream response. Event and end child spans have the main span as their explicit parent and the same kind (CLIENT or SERVER) as the main span.
- Each event child carries `operation.name`, the mapped event attributes below, and the provider attributes allowed on events; it is closed and marked OK when the event is observed. A later stream failure or cancellation does not change already-closed event spans. CLIENT event children inherit no main-span attributes; SERVER event children inherit the main span's recorded attributes in the Java adapter's common set (see [Server event attribute inheritance](#server-event-attribute-inheritance)).
- The `-end` child is created only for streaming operations and carries `operation.name` plus `error.type` on failure. It never inherits or receives provider attributes. On success the main and end spans are OK; on failure or a SERVER early-stop cancellation both are ERROR. An `Error` instance is passed to `ObservationSpan.error(error)`, which adds an `exception` event; other thrown values only set the ERROR status.
- `error.type` on failed main and end spans and on client metric dimensions is the error class name (falling back to `name` or `Error`) for an `Error`, and `typeof error` for a non-`Error` value.
- Client metrics use seconds. `gen_ai.client.operation.duration` is recorded for every client call (unary and streaming); `gen_ai.agent.a2a.streaming.duration` is recorded additionally for streaming calls. Each is recorded once when the call finishes. Dimensions are `operation.name`, plus `error.type` on failure; the core adds `gen_ai.system=a2a`. The server records spans only, with no duration metrics, matching the Java adapter.

Status, cancellation, and early stream termination:

- A successful call marks the main span OK (and the end span for streams). A failure marks the main span ERROR and, for streams, the end span ERROR too; `error.type` is added to both and to client metric dimensions. A transport-level stream failure after some events is therefore reported as ERROR on the main and end spans, while earlier event spans remain OK.
- `CancelTask` is an ordinary unary operation and is recorded like any other supported method. A canceled task state in a stream event is mapped to `task.status.state=canceled`. The plugin does not set the core's `a2a.stream.cancelled` attribute or open an `A2AStreamCancellation` scope.
- If the consumer stops pulling a **client** stream early (for example `iterator.return()`), the official SDK reaches the `after` hook without an error. The plugin still ends the event, end, and main spans, marks the end and main spans OK, and records the client duration metrics without `error.type`. If cancellation or an abort surfaces through the official hook as an error, it is treated as a failure.
- If a **server** stream is stopped before its consumer pulls the final done result, the official `after` hook also reports no error. The plugin detects that the stream did not reach its done result and records the Java adapter's cancellation: already-closed event spans remain OK, while the end and main spans are ERROR with `error.type=CancellationException`, no `exception` event, and no metrics (server streams record spans only). A server stream whose done result was pulled is OK. If an error reaches the hook instead, the normal error path applies.
- When the SDK is disabled (`observe.isEnabled()` is false) or the created span is invalid, no span, metric, trace header, or observer call is produced and the protocol call proceeds unchanged. Enabling the SDK again resumes recording.

## W3C trace context propagation

Client (`beforeClientRequest`):

- Copies `request.options.serviceParameters` (or starts an empty object), injects `traceparent` and `tracestate` from the new client span into the copy, and assigns the copy back. The caller's original service-parameters object is not mutated.
- Existing non-trace entries such as authorization or custom headers are preserved in the copy. The W3C trace headers in the copy describe the client span. No headers are injected when the SDK is disabled or the span is invalid.
- Because the headers are part of the official request options, they reach every official transport and every stream pull made through the registered `Client`.

Server (`beforeHandlerRun`):

- Reads only the values stored at `ServerCallContext.state.get("headers")`, the key used by the official default context builder, and only the `traceparent` and `tracestate` entries. Header names are matched case-insensitively. It extracts the remote context with `TraceContextPropagation.extract`, which starts from `ROOT_CONTEXT`.
- The SERVER span is created in that extracted context, so a valid client trace becomes its parent. With no headers, or without valid trace headers, the server span is a root span and never inherits an unrelated active worker context.
- Authorization headers, cookies, message bodies, metadata, and tenant values are not passed to the extractor or recorded. Only `traceparent`/`tracestate` are passed to the extractor.

In both hooks, `aroundClientRequest` and `aroundHandlerRun` run `next()` inside `span.makeCurrent(...)`; spans are started and finished in the `before`/`after` hooks, and the caller's active context is restored when the callback returns.

## Attribute mapping

Only protocol identifiers and structural fields are mapped automatically. Listed attribute names are the YAML keys used by the core; the exported OpenTelemetry names are defined in the [signal catalog](signal-catalog.md). Absent, blank, or wrongly typed fields are omitted.

| Operation | Client main span | Server main span | Request attributes besides `operation.name` |
| --- | --- | --- | --- |
| `SendMessage` | yes | yes | `task_id`, `context_id`, `message_id`, `role`, `parts.number`, `extensions` from `message` |
| `SendStreamingMessage` | yes | yes | same as `SendMessage` |
| `GetTask` | yes | yes | `task_id` from `id` |
| `ListTasks` | yes | yes | `context_id` from `contextId` |
| `CancelTask` | yes | yes | `task_id` from `id` |
| `CreateTaskPushNotificationConfig` | yes | yes | `task_id` from `taskId`, `config_id` from `id` |
| `GetTaskPushNotificationConfig` | yes | yes | `task_id` from `taskId`, `config_id` from `id` |
| `ListTaskPushNotificationConfigs` | yes | yes | `task_id` from `taskId` |
| `DeleteTaskPushNotificationConfig` | yes | yes | `task_id` from `taskId`, `config_id` from `id` |
| `GetExtendedAgentCard` | yes | no; passes through without a span | none |
| `SubscribeToTask` | yes | yes | `task_id` from `id` |

- `role` is mapped from the protocol role enum to `user` or `agent`. `parts.number` is the number of message parts. `extensions` is the comma-joined value of non-blank string extension entries. Message part contents, message text, metadata, tenant values, and raw request/response bodies are not mapped into attributes.
- `GetExtendedAgentCard` is client-only in the core trace catalog. On the server it passes through without a span or observer call. An unknown method name also passes through without creating a span or state. `SendPushNotification` push-notification hooks are not instrumented by this package.

Streaming event spans map the official `StreamResponse` wrapper as follows. Every event span also starts with `operation.name=SubscribeToTask` or `SendStreamingMessage`, and only attributes present on the event are added.

| `streaming-event` | Event attributes besides `operation.name` |
| --- | --- |
| `Task` | `task_id`, `context_id`, `task.status.state` |
| `TaskStatusUpdateEvent` | `task_id`, `context_id`, `task.status.state` |
| `TaskArtifactUpdateEvent` | `task_id`, `context_id`, `artifact.name`, `parts.number` (artifact parts), `artifact.append`, `artifact.last_chunk` |
| `Message` | `task_id`, `context_id`, `message_id`, `role`, `parts.number`, `extensions` |
| `TaskMessageUpdateEvent` | `task_id`, `context_id`, and the message attributes `message_id`, `role`, `parts.number`, `extensions` (message identifiers also apply when present) |
| `StreamError` | `task_id` only; error codes and messages are not recorded |

`task.status.state` is the lower-case task state name without the protocol enum prefix, for example `submitted`, `working`, `completed`, `failed`, `canceled`, `input_required`, `rejected`, or `auth_required`; unknown or unspecified states are omitted. `artifact.append` and `artifact.last_chunk` are recorded only when they are booleans. An unknown or malformed event wrapper produces an event span with no event-specific attributes. Stream event payload text and error messages are never recorded.

### Server event attribute inheritance

SERVER stream event children inherit the main span's recorded attributes from the portable subset of the Java adapter's common set, then apply the event's mapped attributes so event values win. The inherited set is `operation.name`, `task_id`, `context_id`, `message_id`, `role`, `extensions`, `parts.number`, `config_id`, `request`, `response`, `error.type`, `gen_ai.provider.name`, `gen_ai.operation.name`, `gen_ai.agent.id`, `gen_ai.agent.version`, `transport`, `protocol.version`, `usage.input_tokens`, and `usage.output_tokens`. `gen_ai.agent.name` and `gen_ai.response.model` are omitted because this core catalog has no attribute definitions for them. Only attributes the core accepted and recorded on the main span are inherited; extension-specific fields other than `extension.name` are excluded. Additional provider attributes supplied to events still follow the event whitelist; provider attributes already recorded on the main span are inherited through the common set. CLIENT event children do not inherit main-span attributes.

### attributeProvider

```ts
attributeProvider?: (
  operation: string,
  request: unknown,
  side: "client" | "server",
) => Readonly<Record<string, unknown>> | undefined;
```

- Called once per recorded call, before the main span is created, with the operation name (`SendMessage`, ...), the request payload, and the side. It is not called for calls that are passed through or not recorded.
- The returned attributes are validated and merged into the request/main span and, where the core catalog allows, into its `-event` child spans. Base protocol attributes win on conflicts. `-end` spans do not receive provider attributes. SERVER event children also inherit the main span's recorded protocol/core attributes as described in [Server event attribute inheritance](#server-event-attribute-inheritance).
- Extension attributes are accepted only where the core accepts them. On operations other than `SendMessage` and `SendStreamingMessage`, only names from the base A2A span whitelist are allowed. On those two operations, `extension.name` selects one of the extensions below; its allowed fields and required fields are enforced, and base A2A span attributes may be supplied alongside. Additional fields for an extension are:

| `extension.name` | Allowed additional fields | Required fields |
| --- | --- | --- |
| `task-t` | `extension.name`, `task.type`, `task.object`, `task.status` | `extension.name`, `task.type` |
| `negotiation-t` | `extension.name`, `negotiation.id`, `negotiation.round`, `negotiation.total_rounds`, `negotiation.result`, `negotiation.performative` | `extension.name` |
| `notification-t` | `extension.name`, `notification.topic`, `push.notification.url`, `notification.result` | `extension.name` |
| `authorization-t` | `extension.name`, `authorization.stage`, `authorization.policy.operation.type`, `authorization.result` | `extension.name` |

- Event child spans reuse the provider attributes that were already validated for the call, filtered to the event whitelist. For `SendStreamingMessage-event`, `extension.name` is the only extension field accepted; base event attributes such as `transport` or `protocol.version` are also accepted. `SubscribeToTask-event` accepts no extension fields. End spans receive none.
- If the provider returns an unknown name, an unsupported or missing extension field, a wrong value type that the core rejects, a non-object value, or throws, a warning is logged and the provider result is dropped for the affected span; the span keeps the protocol attributes and the A2A call is not affected. `undefined` attribute values are ignored, so optional fields can be returned as `undefined`.
- The base whitelist in `a2a/src/mapping.ts` mirrors the core A2A span whitelists from signal catalog 1.0.0. Return only application-known, low-cardinality attributes; never return message text, credentials, or metadata. Provider exceptions are caught and never change the A2A result.

### responseObserver

```ts
responseObserver?: (
  operation: string,
  request: unknown,
  response: unknown,
  span: ObservationSpan,
) => void;
```

The observer runs on both client and server while the supplied span is still open:

- For each received stream event: `operation = "<operation>-event"`, `request` is the original request payload, `response` is the event, and `span` is the event's child span.
- At the end of a stream: first `operation = "<operation>-end"` with `response` set to the last received event and the end span; then `operation = "<operation>"` with the same last event and the main span. If the stream produced no event, `response` is `undefined`. These calls happen for successful and failed streams.
- For a successful unary call: one call with `operation = "<operation>"`, `response` set to the result, and the main span. Failed unary calls do not invoke the observer.

The observer runs with the supplied span current, so logs and metrics emitted inside it without an explicit span or context correlate with that span. It may add attributes accepted by the span, but it must **not** close or end it: the plugin owns the span lifecycle and the handle is an owned `ObservationSpan`. Any exception thrown by the observer is caught, logged as a warning, and ignored; it never changes the A2A result, stream, or error propagation. The `response` argument is the official SDK object or event, so do not record message bodies, credentials, or other sensitive payload fields.

## Java adapter comparison

The Java `observability-sdk-a2a-java` module wraps official objects or composes with official OpenTelemetry decorators. The TypeScript adapter instead uses the official JavaScript SDK's `A2APlugin` hook points:

| Java adapter concept | TypeScript optional A2A adapter | Notes |
| --- | --- | --- |
| `ObservedClientTransport` | Client `A2APlugin` registered on the official `Client` or `ClientFactory` config | The plugin hooks run in the official `Client`; no transport wrapper is needed or provided. |
| `ObservedRequestHandler` / `ObservedServerPublisher` | Server `A2APlugin` registered in `DefaultRequestHandler` options | The plugin hooks run around requests handled by the official `DefaultRequestHandler`. |
| `A2AClientSpanEnricher` / `A2AServerSpanEnricher` (enrichers) | Optional `attributeProvider` and `responseObserver` callbacks | They only enrich the spans the plugin already owns; they do not create additional spans. |
| `ObservedHttpHandler` | No separate HTTP-handler wrapper | The official `DefaultRequestHandler` plugin path covers requests handled by that handler. Register the server plugin there; do not add a second wrapper. |

## Limitations and safe use

- Only the official `Client` and `DefaultRequestHandler` plugin paths are observed. A custom request handler implementation, or code that invokes a transport directly without going through the official `Client`, is not automatically observed.
- The official plugins API is not in the published 1.3.0 release and may evolve before it is released. The adapter and its preparation script target the pinned commit above; check compatibility when upgrading `@a2a-js/sdk`. The `>=1.3.0 <2` peer range is not a guarantee that every published SDK in that range has the plugins API.
- The static attribute whitelists in `a2a/src/mapping.ts` mirror the core signal catalog 1.0.0 (the core's `src/config/a2at.yaml`). When upgrading the core, review and synchronize those whitelists with the new catalog; attributes the core does not accept are never passed through.
- There is no Java-style HTTP-handler-specific wrapper (`ObservedHttpHandler`) and no Log4j2-equivalent log bridge. The adapter records only the protocol spans and client duration metrics listed above; emit A2A-T business metrics/logs, Workflow/Agent signals, and message logs through the core `observe` facade at the real events.
- Choose one trace creator for each protocol entry point. Do not register this plugin alongside other A2A protocol instrumentation or also create manual `observe.trace("SendMessage", ...)` entry spans for the same calls, or the same call will be recorded more than once. The adapter's spans are owned by the plugin; do not end or close them from observer callbacks.
