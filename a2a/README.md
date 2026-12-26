# openan-observability-sdk-a2a

Optional OpenAN observability adapter for the official A2A JavaScript SDK
`@a2a-js/sdk` 1.3.x. It wraps the public `Transport` and
`A2ARequestHandler` interfaces, so the official `Client`, `ClientFactory`,
request handlers, transports, and stream lifecycle keep performing the work.
The core `openan-observability-sdk` package stays independent of A2A.

## Compatibility

- Node.js >= 22.15.0
- `@a2a-js/sdk` >= 1.3.0 < 2 (validated with the published npm 1.3.0 release)
- `openan-observability-sdk` ^1.0.0

The adapter uses only public interfaces shipped by `@a2a-js/sdk` 1.3.0. It does
not require a plugin entry point, an unreleased SDK build, or install-time
scripts.

## Build from this repository

Build the core package first, then the adapter:

```sh
# repository root
npm install
npm run build

cd a2a
npm install
npm run build
```

Use the built packages as workspace or file dependencies in your application.
`npm run test:consumer` packs the core and adapter, installs them together with
the published `@a2a-js/sdk@1.3.0` in a temporary project, and verifies both
runtime and TypeScript consumption.

## Observe a client

Wrap an official transport before passing it to `Client`. Pass the same
`Observability` facade (or an `ObservabilitySdk` instance) to the adapter:

```ts
import { Client } from "@a2a-js/sdk/client";
import { observeA2ATransport } from "openan-observability-sdk-a2a";

const client = new Client(observeA2ATransport(transport, observe), agentCard);
await client.getTask({ id: "task-1", tenant: "" });
```

To observe transports created by `ClientFactory`, wrap the transport factory:

```ts
import { ClientFactory } from "@a2a-js/sdk/client";
import { observeA2ATransportFactory } from "openan-observability-sdk-a2a";

const factory = new ClientFactory({
  transports: [observeA2ATransportFactory(baseFactory, observe)],
});
const client = await factory.createFromAgentCard(agentCard);
```

`new OpenanA2ATransport(transport, observe, options)` is available when a class
instance is preferred. The wrapper preserves `protocolName`,
`protocolVersion`, every transport method, and the original request and
response payloads. `Client` injects the adapter's span context into
`RequestOptions.serviceParameters` as W3C `traceparent` / `tracestate` headers;
caller-supplied parameters are copied and preserved.

## Observe a server

Wrap the official request handler before passing it to the HTTP, Express, or
gRPC server transport:

```ts
import { DefaultRequestHandler } from "@a2a-js/sdk/server";
import { observeA2ARequestHandler } from "openan-observability-sdk-a2a";

const handler = new DefaultRequestHandler(agentCard, taskStore, executor);
const observedHandler = observeA2ARequestHandler(handler, observe);
```

`new OpenanA2ARequestHandler(handler, observe, options)` is also exported. The
wrapper extracts W3C trace context from `ServerCallContext.state.get("headers")`
(Node's request headers or gRPC metadata converted by the official server
transport). Without valid trace headers, the server span starts from a root
context instead of inheriting an unrelated worker span.

`getAgentCard()` and `getAuthenticatedExtendedAgentCard()` pass through
without a span: the bundled signal catalog observes `GetExtendedAgentCard` on
the client side only.

## Recorded telemetry

- Every supported client transport operation creates a `CLIENT` span named
  after the protocol operation. Every supported server handler operation
  creates a `SERVER` span.
- Successful calls end with status `OK`; failures end with status `ERROR` and
  `error.type` (the error class name, or the non-object kind). Error instances
  also record an exception event. The original error is re-thrown unchanged.
- Client unary calls record `gen_ai.client.operation.duration` (seconds).
  Client streams record both `gen_ai.client.operation.duration` and
  `gen_ai.agent.a2a.streaming.duration`, dimensioned by `operation.name` and,
  on failure, `error.type`. Server calls record spans only.
- Streaming calls create one `<operation>-event` child span per yielded event
  and one `<operation>-end` child span. Closing the returned iterator early
  still closes the event, end, and main spans and closes the source iterator.
- `SendStreamingMessage` and `SubscribeToTask` are the streaming operations;
  the remaining client operations are unary. Protocol attributes include task,
  context, message, push-notification, and extension identities, not message
  bodies or prompt content.
- Attribute and response hooks are optional; see below.

## Options

`observeA2ATransport`, `observeA2ATransportFactory`,
`observeA2ARequestHandler`, and both exported classes accept an optional third
argument `A2AObservabilityOptions`:

```ts
import type { A2AObservabilityOptions } from "openan-observability-sdk-a2a";

const options: A2AObservabilityOptions = {
  attributeProvider(operation, request, side) {
    // Return application-known A2A-T attributes, or undefined.
    return undefined;
  },
  responseObserver(operation, request, response, span) {
    // Add attributes while the adapter-owned span is open; never close it.
  },
};
```

- `attributeProvider(operation, request, side)` is called once per observed call
  before the main span starts. Returned attributes are validated against the
  core catalog and extension definitions. Unknown, unavailable, or rejected
  fields are logged and ignored, and the call falls back to protocol-only
  attributes. Protocol-derived fields cannot be overridden.
- `responseObserver(operation, request, response, span)` is called for each
  stream event span, at the end of a stream (end span and main span), and for
  a successful unary result. Its exception is logged and never changes the A2A
  result. It runs with the observed span current, but must not close the span.
- Wrapper warnings are emitted through the `@opentelemetry/api` diag logger
  with an `OpenAN A2A observability:` prefix.

## Development

```sh
npm install
npm run typecheck
npm run build
npm test
npm run test:consumer
```

`npm test` runs 33 `node:test` cases against the published
`@a2a-js/sdk@1.3.0` package. The consumer smoke test builds and packs both local
packages and verifies that an application can install them with the official
1.3.0 SDK and run an observed client and server without duplicate packages.

## Limitations

- Supported A2A operations are the public `Transport` and
  `A2ARequestHandler` methods shipped by `@a2a-js/sdk` 1.3.x.
- Server-side metrics and metrics for `getAgentCard` /
  `getAuthenticatedExtendedAgentCard` are not produced.
- The adapter observes protocol calls and attributes; it does not capture
  message bodies, prompts, or artifacts.
- Current OpenTelemetry JS metrics exporters do not support exemplars.
- See the repository [A2A integration guide](../doc/en/a2a-integration.md) for
  the full operation table, propagation details, and Java parity notes.
