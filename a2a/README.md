# openan-observability-sdk-a2a

Optional OpenAN observability adapter for the official A2A JavaScript SDK. It
implements the official `A2APlugin` hooks and records A2A calls through an
OpenAN `Observability` facade. It only observes: the official client, server,
transports and stream lifecycle stay in `@a2a-js/sdk`, and the core
`openan-observability-sdk` package is used unchanged.

## Compatibility

- Node.js >= 22.15.0
- `openan-observability-sdk` ^1.0.0 (the core signal catalog is version 1.0.0)
- `@a2a-js/sdk` with the `@a2a-js/sdk/plugins` entry point

> **The published `@a2a-js/sdk` 1.3.0 does not contain `A2APlugin` yet.** The
> plugin API is present in the official repository's main branch (commit
> `e324a1c57ebedc0eda1d66871883cb9959ed1dc4`, whose `package.json` still says
> 1.3.0). This adapter targets that API and requires an official release (or
> build) that ships `@a2a-js/sdk/plugins`. The peer range `>=1.3.0 <2` records
> the intended A2A SDK generation; version 1.3.0 alone is not usable.

### Internal tarball installation (before the official release)

This package is **not published to npm**. For an internal evaluation before an
official A2A SDK release ships the plugin API, use the repository's pinned
build through local tarballs. After installing the repository dependencies
(`npm install` at the root and `npm --prefix a2a install --no-package-lock`),
run once from the repository root:

```sh
npm --prefix a2a run test:consumer
```

The command builds the pinned official SDK, the core and this adapter, then
installs all three tarballs into a fresh temporary project and runs runtime
and TypeScript smoke checks. It leaves the tarballs under `a2a/.cache/`:

- `a2a-js-sdk-e324a1c57ebe.tgz`
- `consumer-pack/openan-observability-sdk-1.0.0.tgz`
- `consumer-pack/openan-observability-sdk-a2a-1.0.0.tgz`

Install the three local tarballs together in your application:

```sh
npm install \
  /path/to/observability-sdk-ts/a2a/.cache/a2a-js-sdk-e324a1c57ebe.tgz \
  /path/to/observability-sdk-ts/a2a/.cache/consumer-pack/openan-observability-sdk-1.0.0.tgz \
  /path/to/observability-sdk-ts/a2a/.cache/consumer-pack/openan-observability-sdk-a2a-1.0.0.tgz
```

The application code is the same as the registry-installed case below
(`createA2APlugin` plus the official `Client`/`DefaultRequestHandler`
`plugins` option). Keep a single `@a2a-js/sdk` copy in the application: the
official package on npm (1.3.0) does not export `./plugins`, and a mixed
install can make plugin types and runtime hooks refer to different copies. In
a workspace, use an override/resolution pointing `@a2a-js/sdk` at the tarball
for every package, then confirm with `npm ls @a2a-js/sdk` (or the equivalent
for your package manager) that it is deduped. Do not add `prepare:a2a-sdk` to
the application's install scripts; it is a repository development helper only.

### Release policy

Do not publish this adapter while the required official
`@a2a-js/sdk/plugins` API has no released version. After the official release:
update the peer and dev dependency to that version, make the pinned-HEAD
preparation unnecessary in build/test, verify against the released package,
then publish the core and this adapter and replace the internal instructions
above with registry installation.

### Local development preparation

The dev dependency `openan-observability-sdk: file:..` links this package to the
repository root, so build the core once before building this package:
`cd .. && npm install && npm run build` (this creates
`openan-observability-sdk/dist`).

`npm run prepare:a2a-sdk` checks for `node_modules/@a2a-js/sdk/dist/plugins`.
When it is missing (for example after `npm install` installed the published
1.3.0), the script:

1. fetches the pinned official commit into `a2a/.cache/a2a-js`,
2. runs `npm ci --ignore-scripts` and `npm run build` there,
3. packs the SDK into `a2a/.cache/a2a-js-sdk-e324a1c57ebe.tgz`,
4. installs that tarball into this package's `node_modules` with
   `npm install --no-save --no-package-lock`.

`build`, `typecheck` and `test` run the script automatically, and repeated runs
reuse the installed build or the cached tarball. The first run needs `git` and
network access. Nothing is saved to `package.json` or a lockfile, and `.cache/`
is ignored by git. Running `npm install --no-package-lock` again replaces the
overlay with the published 1.3.0; the next build/test restores the plugin API
automatically.

```sh
npm install --no-package-lock
npm run build
npm run typecheck
npm test
```

All npm scripts in this package start from the package directory or from the
repository root (`npm --prefix a2a ...`); the preparation script resolves its
own paths, so it also works when started from another working directory.

## Usage

```ts
import { ObservabilitySdk } from "openan-observability-sdk";
import { createA2APlugin } from "openan-observability-sdk-a2a";
import { Client, ClientFactory, ClientFactoryOptions } from "@a2a-js/sdk/client";
import { DefaultRequestHandler } from "@a2a-js/sdk/server";

const sdk = ObservabilitySdk.start({ serviceName: "diagnosis-agent" });
const observe = sdk.observe();

// Pass application-known attributes explicitly. Never return message bodies,
// credentials or values you cannot obtain cheaply.
const knownTaskTypes = new Map<unknown, string>();
const plugin = createA2APlugin(observe, {
  attributeProvider(operation, request, side) {
    const taskType = knownTaskTypes.get(request);
    if (operation === "SendMessage" || operation === "SendStreamingMessage") {
      return taskType === undefined ? undefined : { "extension.name": "task-t", "task.type": taskType };
    }
    return undefined;
  },
});

// Client: register once. Every call made through this client is recorded.
const client = new Client(transport, agentCard, { plugins: [plugin] });
// Or through the factory:
const factory = new ClientFactory(
  ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
    clientConfig: { plugins: [plugin] },
  }),
);

// Server: pass the same plugin in the request handler options. The handler
// constructs the plugins argument as the last argument in this SDK version.
const handler = new DefaultRequestHandler(
  agentCard,
  taskStore,
  agentExecutor,
  undefined, undefined, undefined, undefined, undefined,
  { plugins: [plugin] },
);
```

`createA2APlugin(observe, options)` returns an `A2APlugin`;
`new OpenanA2APlugin(observe, options)` is the same class. Both the client and
the server should receive a plugin instance bound to the same `observe` facade.
The plugin keeps per-call state in `WeakMap`s keyed by the official
`RequestOptions` (client) and `ServerCallContext` (server) objects, so it does
not use global state and several clients/handlers can share or separate
instances freely.

### What is recorded

| Operation | Where | Spans | Metrics (client only) |
| --- | --- | --- | --- |
| Every supported operation | client | `<operation>` (CLIENT) | `gen_ai.client.operation.duration` |
| `SendStreamingMessage`, `SubscribeToTask` | client | plus `<operation>-event` CLIENT child per event and `<operation>-end` CLIENT child at the end | plus `gen_ai.agent.a2a.streaming.duration` |
| Every supported operation except `GetExtendedAgentCard` | server | `<operation>` (SERVER) | none |
| `SendStreamingMessage`, `SubscribeToTask` | server | plus `<operation>-event` and `<operation>-end` SERVER children | none |

Properties:

- `gen_ai.client.operation.duration` is recorded for unary and streaming client
  calls; `gen_ai.agent.a2a.streaming.duration` only for streaming calls.
  Dimensions are `operation.name` and, on failure, `error.type`; the core adds
  `gen_ai.system=a2a`. The server records spans only, as the Java adapter does.
- Event and end spans have the main span as their explicit parent and the same
  kind (CLIENT or SERVER) as the main span. End spans carry `operation.name`
  and, on failure, `error.type`; on success both the end span and the main span
  are marked OK, on failure both are marked ERROR. `Error` instances are passed
  to `ObservationSpan.error(error)` (which adds an `exception` event); other
  thrown values only set the ERROR status. A SERVER stream that is stopped
  before its consumer pulls the final done result is treated as cancellation
  even though the official `after` hook reports no error; see below.
- Request attributes are protocol identity fields only: `task_id`,
  `context_id`, `message_id`, `role`, `parts.number`, `extensions`,
  `config_id`, and `operation.name`. Message text, metadata and tenant values
  are never read or recorded.
- Stream events map `streaming-event` (`TaskStatusUpdateEvent`,
  `TaskArtifactUpdateEvent`, `Message`, `Task`, `TaskMessageUpdateEvent`,
  `StreamError`), task/context/message identifiers, `role`,
  `parts.number`, `task.status.state` (for example `working`,
  `input_required`), `artifact.name`, `artifact.append`,
  `artifact.last_chunk`. Only attributes present on the event are added.
- CLIENT event children inherit no main-span attributes. SERVER event children
  inherit the recorded main-span attributes in the portable subset of the Java adapter's common set
  (`operation.name`, task/context/message identity, `role`, `extensions`,
  `parts.number`, `config_id`, `request`, `response`, `error.type`, token
  usage, `transport`, `protocol.version`, and allowed provider/agent
  identifiers), then apply the event's own mapped attributes, which win.
  `gen_ai.agent.name` and `gen_ai.response.model` are omitted because this
  core catalog has no attribute definitions for them. Extension-specific
  fields other than `extension.name` are not inherited. Additional provider
  attributes on an event still follow the event whitelist; provider attributes
  already recorded on the main span are inherited through the common set.
- The core catalog's A2A whitelists are mirrored in
  `src/mapping.ts` (core version 1.0.0). Unknown provider attributes are never
  passed to the core; update those sets together with
  `src/config/a2at.yaml` when upgrading the core.

### W3C trace context

- **Client** (`beforeClientRequest`): copies `request.options.serviceParameters`,
  injects `traceparent`/`tracestate` from the new client span into the copy and
  assigns the copy back. Existing headers are preserved and the original
  service-parameters object is not mutated. Injected headers reach every
  official transport and every stream pull. No headers are injected when the
  SDK is disabled or the span is invalid.
- **Server** (`beforeHandlerRun`): reads only `traceparent` and `tracestate`
  from `ServerCallContext.state.get("headers")` (the key used by the official
  default context builder), normalises the names and extracts a remote context
  with `TraceContextPropagation.extract`. The SERVER span is created inside
  that extracted context, so the client span becomes its parent. Without valid
  trace headers the extraction yields `ROOT_CONTEXT`: the SERVER span is a root
  span and never inherits an unrelated active context. Authorization headers
  and other header values are ignored and never recorded.
- `aroundClientRequest` / `aroundHandlerRun` run `next()` inside
  `span.makeCurrent(...)`; the spans are created and finished in `before` /
  `after`, never inside `around`. The caller's active context is restored when
  the callback returns.
- Early stopping a **client** stream (consumer stops calling `next()` or calls
  `return()`) reaches the official `after` hook with no error: the event,
  end and main spans are still ended and marked OK, with no `error.type` on
  the duration metrics. Early stopping a **server** stream before the
  consumer pulls the final done result is a cancellation: event spans already
  closed remain OK, while the end and main spans are marked ERROR with
  `error.type=CancellationException` and no `exception` event. A thrown error
  or transport-level stream failure marks the end and main spans ERROR using
  the normal error rules. A server stream that reaches its done result is OK.

### `attributeProvider`

```ts
attributeProvider?: (
  operation: string,
  request: unknown,
  side: "client" | "server",
) => Readonly<Record<string, unknown>> | undefined;
```

Called once per call, before the main span is created, with the operation name
(`SendMessage`, ...), the request payload and the side. The returned attributes
are merged into the request span and, where the core catalog allows, into the
`-event` child spans (`SendStreamingMessage-event` accepts only the additional
`extension.name`). Base protocol attributes win on conflicts. `-end` spans do
not receive provider attributes. SERVER event children additionally inherit
the main span's recorded protocol/core attributes described above.

Extension attributes are accepted only where the core accepts them:
`SendMessage` and `SendStreamingMessage` request spans accept one of
`task-t`, `negotiation-t`, `notification-t`, `authorization-t` together with
that extension's whitelisted fields and required fields (for example `task-t`
requires `task.type`); `SendStreamingMessage-event` accepts `extension.name`
only. If the provider returns an unknown name, an unsupported extension field,
a missing required field, a wrong value type that the core rejects, a
non-object value, or throws, a warning is logged and the whole provider result
is dropped: the span keeps the protocol attributes and the A2A call is not
affected.

### `responseObserver`

```ts
responseObserver?: (
  operation: string,
  request: unknown,
  response: unknown,
  span: ObservationSpan,
) => void;
```

Called while the span is still open, on both sides:

- per stream event with `operation = "<operation>-event"`, `response` = the
  event and the event's child span;
- at the end of a stream with `operation = "<operation>-end"` and then
  `operation = "<operation>"`, `response` = the last event, using the end span
  and the main span;
- for a successful unary call with the main operation, `request` = the
  original request payload, `response` = the result and the main span. Failed
  unary calls do not invoke the observer.

The observer runs with the supplied span current, so logs and metrics emitted
inside it without an explicit span or context correlate with that span. It may
add attributes to the span, but it must **not** close it: the plugin owns the
span lifecycle (the handle is an owned `ObservationSpan`). Any exception thrown
by the observer is caught, logged as a warning and ignored; it never changes
the A2A result, stream or error propagation.

### Pass-through and unsupported operations

- All eleven official operations are mapped:
  `SendMessage`, `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask`,
  `CreateTaskPushNotificationConfig`, `GetTaskPushNotificationConfig`,
  `ListTaskPushNotificationConfigs`, `DeleteTaskPushNotificationConfig`,
  `GetExtendedAgentCard`, `SubscribeToTask`.
- An unknown method name is passed through to the next hook/handler without
  creating a span or state.
- `GetExtendedAgentCard` is client-only in the core catalog. On the server it
  passes through without a span; `SendPushNotification` push hooks are not
  instrumented by this package.
- When the SDK is disabled (`observe.isEnabled() === false`) or the created
  span is invalid, no span, metric, header injection or observer call is
  produced and the protocol call proceeds unchanged.

## Development

```sh
cd a2a
npm install --no-package-lock
npm run build        # downloads/builds the pinned official SDK if needed, then tsc
npm run typecheck
npm test             # builds, then node --test test/*.test.mjs
```

No `package-lock.json`, `node_modules`, `dist` or `.cache` content is committed.
The tests use the real official `Client` (with a fake `Transport`) and the real
`DefaultRequestHandler`/`ServerCallContext` with in-memory OTel exporters.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
