# A2A integration guide

This guide covers `openan-observability-sdk-a2a`, the optional adapter in the
repository's `a2a/` directory. It observes calls made through the official
`@a2a-js/sdk` 1.3.x `Transport` and `A2ARequestHandler` public interfaces. The
official `Client`, `ClientFactory`, request handlers, HTTP/Express/gRPC server
transports, and stream lifecycle continue to perform the actual work. The core
`openan-observability-sdk` package does not depend on A2A.

## Compatibility and installation

| Component | Requirement |
|---|---|
| Node.js | >= 22.15.0 |
| Official A2A SDK | `@a2a-js/sdk` >= 1.3.0 < 2 (validated with npm 1.3.0) |
| OpenAN core | `openan-observability-sdk` ^1.0.0 |
| Adapter | `openan-observability-sdk-a2a` 1.0.0 in this repository |

The adapter uses only public APIs that ship in the published
`@a2a-js/sdk@1.3.0` package. It needs no plugin entry point, unreleased SDK
build, or install-time preparation script.

Build the core package, then the adapter:

```sh
npm install
npm run build

cd a2a
npm install
npm run build
```

Reference the built packages as workspace or file dependencies in your
application. `npm run test:consumer` in `a2a/` packs both local packages and
installs them with the published `@a2a-js/sdk@1.3.0` in a temporary project; it
checks runtime behavior, TypeScript consumption, and that only one copy of each
package is installed.

## Observe a client

Wrap the official transport, then pass it to the official `Client`:

```ts
import { Client } from "@a2a-js/sdk/client";
import { observeA2ATransport } from "openan-observability-sdk-a2a";

const transport = observeA2ATransport(baseTransport, observe, options);
const client = new Client(transport, agentCard);
```

`new OpenanA2ATransport(baseTransport, observe, options)` is the equivalent
class form. The wrapper preserves `protocolName`, `protocolVersion`, all
transport methods, and the original payloads.

When transports come from `ClientFactory`, wrap the factory:

```ts
import { ClientFactory } from "@a2a-js/sdk/client";
import { observeA2ATransportFactory } from "openan-observability-sdk-a2a";

const factory = new ClientFactory({
  transports: [observeA2ATransportFactory(baseFactory, observe, options)],
});
const client = await factory.createFromAgentCard(agentCard);
```

The factory wrapper delegates `create(url, agentCard)` and wraps each returned
transport. An already-created `Client` is not wrapped retroactively.

## Observe a server

Wrap the official request handler before passing it to the server transport:

```ts
import { DefaultRequestHandler } from "@a2a-js/sdk/server";
import { observeA2ARequestHandler } from "openan-observability-sdk-a2a";

const baseHandler = new DefaultRequestHandler(agentCard, taskStore, executor);
const handler = observeA2ARequestHandler(baseHandler, observe, options);
```

`new OpenanA2ARequestHandler(baseHandler, observe, options)` is the class form.
Pass the returned handler to the official Express, HTTP, or gRPC server
transport. The wrapper implements `A2ARequestHandler` and delegates all
operations, so the official server continues to route and execute requests.

`getAgentCard()` and `getAuthenticatedExtendedAgentCard()` pass through without
observation: the core signal catalog records `GetExtendedAgentCard` on the
client side only.

## Operations and telemetry

| Official operation | Side | Span name | Streaming |
|---|---|---|---|
| `sendMessage` | client + server | `SendMessage` | no |
| `sendMessageStream` | client + server | `SendStreamingMessage` | yes |
| `getTask` | client + server | `GetTask` | no |
| `listTasks` | client + server | `ListTasks` | no |
| `cancelTask` | client + server | `CancelTask` | no |
| `createTaskPushNotificationConfig` | client + server | `CreateTaskPushNotificationConfig` | no |
| `getTaskPushNotificationConfig` | client + server | `GetTaskPushNotificationConfig` | no |
| `listTaskPushNotificationConfig` (server: `listTaskPushNotificationConfigs`) | client + server | `ListTaskPushNotificationConfigs` | no |
| `deleteTaskPushNotificationConfig` | client + server | `DeleteTaskPushNotificationConfig` | no |
| `getExtendedAgentCard` | client only | `GetExtendedAgentCard` | no |
| `resubscribeTask` (server: `resubscribe`) | client + server | `SubscribeToTask` | yes |

- Each operation creates a `CLIENT` or `SERVER` span named after the operation.
  Successful calls end with `OK`; failures end with `ERROR` and `error.type`.
  An `Error` instance also records an exception event. The original error and
  payload are re-thrown/returned unchanged.
- Client unary calls record `gen_ai.client.operation.duration` in seconds.
  Client streams record that metric and `gen_ai.agent.a2a.streaming.duration`,
  dimensioned by `operation.name` and, on failure, `error.type`. Server calls
  record spans only.
- Streams create one `<operation>-event` child span per yielded event and one
  `<operation>-end` child span. Early iterator closure still ends the event,
  end, and main spans and closes the source iterator. A stream creation failure
  records the main and end spans without event spans. A client stream stopped
  early remains `OK`. A server stream that reaches its source iterator's done
  result is `OK`; a server stream closed before that is recorded as a
  cancellation: already-closed event spans remain `OK`, while the end and main
  spans are `ERROR` with `error.type=CancellationException` and no `exception`
  event. A thrown error or transport-level stream failure follows the normal
  error rules.
- When an SDK is disabled, wrapped calls execute untouched and record no spans,
  metrics, or trace headers.

## Trace context propagation

On the client, the adapter starts the `CLIENT` span and copies
`RequestOptions.serviceParameters`, adding W3C `traceparent` and `tracestate`
headers from the span. Caller-supplied parameters are not mutated.

On the server, the adapter reads `ServerCallContext.state.get("headers")`.
This works with Node's request header object (as supplied by the Express/HTTP
transports) and with the metadata map supplied by the gRPC transport. Header
names are matched case-insensitively. Without valid W3C headers, the `SERVER`
span starts from `ROOT_CONTEXT` and does not inherit an unrelated worker span.

The `CLIENT` span is a child of the caller's active span when one exists; the
previous active context is restored after each call, including on errors.

## Attributes and extension hooks

Protocol attributes include task, context, message, role, push-notification,
artifact, extension, transport, protocol, and usage identities where available.
Message bodies, prompt text, and artifacts are not recorded. Extension
attributes are accepted only where the core signal catalog allows them, and
stream-event spans inherit only the supported subset.

CLIENT event children inherit no main-span attributes. SERVER event children
first inherit the recorded main-span attributes in the portable subset of the
Java adapter's common set: `operation.name`, `task_id`, `context_id`,
`message_id`, `role`, `extensions`, `parts.number`, `config_id`, `request`,
`response`, `error.type`, `gen_ai.provider.name`, `gen_ai.operation.name`,
`gen_ai.agent.id`, `gen_ai.agent.version`, `transport`, `protocol.version`,
`usage.input_tokens`, and `usage.output_tokens`. They then apply the event's
mapped attributes, so event values win. Only attributes the core accepted and
recorded on the main span are inherited; `gen_ai.agent.name` and
`gen_ai.response.model` are omitted because this core catalog has no attribute
definitions for them, and extension-specific fields other than `extension.name`
are excluded. Additional provider attributes on an event still follow the event
whitelist; provider attributes already recorded on the main span are inherited
through the common set.

Pass an `A2AObservabilityOptions` object as the optional third argument to a
wrapper factory or constructor:

```ts
import type { A2AObservabilityOptions } from "openan-observability-sdk-a2a";

const options: A2AObservabilityOptions = {
  attributeProvider(operation, request, side) {
    // Return application-known attributes; undefined means protocol-only.
    return undefined;
  },
  responseObserver(operation, request, response, span) {
    // Called while span is open; add attributes but do not close it.
  },
};
```

- `attributeProvider` runs once per observed call before the main span starts.
  Its result is validated against the core catalog and extension definitions.
  Unknown names, unavailable fields, rejected sets, or a thrown exception log a
  warning and fall back to protocol-only attributes. Protocol-derived fields
  take precedence over provider values, and `-end` spans never receive provider
  attributes. SERVER event children also inherit the accepted main-span
  protocol/core attributes described above.
- `responseObserver` runs for each stream event span, at stream end (end and
  main span), and for successful unary results. It runs with the observed span
  current. A thrown exception is logged and swallowed; it never changes the
  A2A result. The adapter owns span lifetime and closes it after the callback.
- Wrapper warnings go through the `@opentelemetry/api` diag logger with the
  prefix `OpenAN A2A observability:`.

## Java comparison

Java's `observability-sdk-a2a-java` module wraps official Java objects and can
compose with official OpenTelemetry decorators. The TypeScript adapter has the
same role using the published JavaScript SDK's public extension points:

| Java adapter | TypeScript equivalent |
|---|---|
| `ObservedClientTransport` | `observeA2ATransport` / `OpenanA2ATransport`, plus `observeA2ATransportFactory` for `ClientFactory` |
| `ObservedRequestHandler` | `observeA2ARequestHandler` / `OpenanA2ARequestHandler` |
| `ObservedServerPublisher` stream lifecycle | Event and end child spans managed by the wrapped client/server stream generators |
| `A2AClientSpanEnricher` / `A2AServerSpanEnricher` | Core `enrichA2ASpan` / `borrowA2ASpan` for other instrumentation; optional `responseObserver` in this adapter |
| `ObservedHttpHandler` | Wrap the official request handler before handing it to any server transport |

The TypeScript SDK has no official plugin hooks in 1.3.0, so the adapter wraps
the public `Transport` and `A2ARequestHandler` interfaces instead of registering
callbacks. This also lets it observe transport failures and early stream
closure that happen outside an interceptor callback.

## Development and verification

```sh
cd a2a
npm run typecheck
npm run build
npm test
npm run test:consumer
npm run test:transport
```

`npm test` runs 33 `node:test` cases against published `@a2a-js/sdk@1.3.0`.
`npm run test:consumer` builds and packs the core and adapter, installs them
with `@a2a-js/sdk@1.3.0` in a temporary project, runs a smoke client/server,
and type-checks the TypeScript consumer.
`npm run test:transport` (or `npm run test:a2a` at the repository root) starts a
real Express server with the official agent-card, JSON-RPC, and REST handlers
and drives it through the official `ClientFactory` over loopback HTTP. It
checks JSON-RPC unary and streaming responses plus HTTP+JSON unary, W3C trace
propagation, server span parenting, stream event/end spans, and client metrics
without Docker, external network access, or credentials.

## Limitations

- Only the published `@a2a-js/sdk` 1.3.x `Transport` and `A2ARequestHandler`
  operations listed above are observed.
- Server calls do not produce metrics; `getAgentCard` and
  `getAuthenticatedExtendedAgentCard` produce no telemetry.
- No message bodies, prompts, or artifacts are captured.
- Current OpenTelemetry JS metrics exporters do not support exemplars.
- The adapter does not wrap an existing `Client` after construction and does
  not install global instrumentation; each client/server object must be created
  with a wrapped transport or handler.

See the [A2A adapter README](../../a2a/README.md) and [API reference](api-reference.md)
for the exported types.
