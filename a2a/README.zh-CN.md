# openan-observability-sdk-a2a

OpenAN 可观测性 SDK 的可选 A2A 适配包，面向官方 `@a2a-js/sdk` 1.3.x。它包装公开的
`Transport` 与 `A2ARequestHandler` 接口，官方 `Client`、`ClientFactory`、请求处理器、
传输层与流生命周期继续完成实际工作；核心 `openan-observability-sdk` 不依赖 A2A。

## 兼容性

- Node.js >= 22.15.0
- `@a2a-js/sdk` >= 1.3.0 < 2（已用 npm 已发布的 1.3.0 验证）
- `openan-observability-sdk` ^1.0.0

适配包只使用 `@a2a-js/sdk` 1.3.0 已发布的公开接口，不依赖 plugins 入口、未发布的官方
构建或安装期脚本。

## 从本仓库构建

先构建核心包，再构建适配包：

```sh
# 仓库根目录
npm install
npm run build

cd a2a
npm install
npm run build
```

在业务应用中通过 workspace 或 file 依赖引用构建后的包。`npm run test:consumer` 会将
核心包与适配包打包，与 npm 上已发布的 `@a2a-js/sdk@1.3.0` 一起安装到临时项目，验证
运行时与 TypeScript 消费方式。

## 观测客户端

在把官方 Transport 传给 `Client` 前先包装它；适配器与 SDK 共用同一个 `Observability`
门面（也可以传 `ObservabilitySdk` 实例）：

```ts
import { Client } from "@a2a-js/sdk/client";
import { observeA2ATransport } from "openan-observability-sdk-a2a";

const client = new Client(observeA2ATransport(transport, observe), agentCard);
await client.getTask({ id: "task-1", tenant: "" });
```

需要由 `ClientFactory` 创建 Transport 时，包装 TransportFactory：

```ts
import { ClientFactory } from "@a2a-js/sdk/client";
import { observeA2ATransportFactory } from "openan-observability-sdk-a2a";

const factory = new ClientFactory({
  transports: [observeA2ATransportFactory(baseFactory, observe)],
});
const client = await factory.createFromAgentCard(agentCard);
```

如需类实例，可使用 `new OpenanA2ATransport(transport, observe, options)`。包装器保留
`protocolName`、`protocolVersion`、所有 Transport 方法以及原始请求/响应载荷。适配器把
当前 Span 上下文以 W3C `traceparent` / `tracestate` 注入
`RequestOptions.serviceParameters`，并复制、保留调用方已有参数。

## 观测服务端

把官方请求处理器交给 HTTP、Express 或 gRPC 服务端 Transport 前先包装它：

```ts
import { DefaultRequestHandler } from "@a2a-js/sdk/server";
import { observeA2ARequestHandler } from "openan-observability-sdk-a2a";

const handler = new DefaultRequestHandler(agentCard, taskStore, executor);
const observedHandler = observeA2ARequestHandler(handler, observe);
```

同时导出 `new OpenanA2ARequestHandler(handler, observe, options)`。包装器从
`ServerCallContext.state.get("headers")` 提取 W3C Trace 上下文（Node 的请求头，或官方
gRPC Transport 转换后的 metadata）。没有有效 Trace Header 时，服务端 Span 从 root
上下文开始，不继承无关的工作线程 Span。

`getAgentCard()` 与 `getAuthenticatedExtendedAgentCard()` 原样透传且不创建 Span：
内置信号目录只在客户端侧观测 `GetExtendedAgentCard`。

## 记录内容

- 每个受支持的客户端 Transport 操作创建一个 `CLIENT` Span，名称为协议操作名；每个受
  支持的服务端 Handler 操作创建一个 `SERVER` Span。
- 成功调用以 `OK` 结束；失败以 `ERROR` 结束并记录 `error.type`（异常类名或非对象错误
  的类型），异常实例还会记录 exception 事件；原错误原样抛出。客户端流提前停止仍为
  `OK`，服务端流完整拉取到 done 结果也为 `OK`。服务端流在源迭代器到达 done 结果前
  关闭时按取消处理：已产出的事件 Span 保持 `OK`，结束与主 Span 标记 `ERROR` 并记录
  `error.type=CancellationException`，不记录 exception 事件。抛错或传输层流失败按
  普通错误规则处理。
- 客户端一元调用记录 `gen_ai.client.operation.duration`（秒）。客户端流式调用同时记录
  `gen_ai.client.operation.duration` 与 `gen_ai.agent.a2a.streaming.duration`，维度为
  `operation.name`，失败时另含 `error.type`。服务端调用只记录 Span。
- 流式调用为每个产出的事件创建一个 `<operation>-event` 子 Span，并创建一个
  `<operation>-end` 子 Span。提前关闭返回的迭代器仍会结束 event、end 与主 Span，并关闭
  源迭代器。
- 流式操作为 `SendStreamingMessage` 与 `SubscribeToTask`，其余客户端操作为一元调用。
  协议属性包含任务、上下文、消息、推送通知与扩展标识，不包含消息正文或提示内容。
- CLIENT 事件子 Span 不继承主 Span 属性。SERVER 事件子 Span 先继承主 Span 在 Java
  适配器 COMMON 集合内、已被记录且核心目录允许的属性（`operation.name`、task/context/
  message 标识、`role`、`extensions`、`parts.number`、`config_id`、`request`、
  `response`、`error.type`、token 用量、`transport`、`protocol.version` 以及允许的
  provider/agent 标识），再合并事件自身映射的属性，事件属性优先。`gen_ai.agent.name`
  与 `gen_ai.response.model` 因核心目录中没有对应属性定义而省略。除 `extension.name`
  外的扩展字段不会继承。事件上的 provider 属性仍遵循事件白名单；已记录在主 Span 上的
  provider 属性随上述继承集合带入。
- 包装器在 `span.makeCurrent(...)` 内执行底层调用及每次流拉取；调用或拉取返回后恢复
  调用方原有的 active context。没有有效传入 Trace Header 时，服务端 Span 为 root Span。
- 属性与响应扩展钩子可选，见下文。

## 选项

`observeA2ATransport`、`observeA2ATransportFactory`、`observeA2ARequestHandler` 与两个
导出类均接受可选的第三个参数 `A2AObservabilityOptions`：

```ts
import type { A2AObservabilityOptions } from "openan-observability-sdk-a2a";

const options: A2AObservabilityOptions = {
  attributeProvider(operation, request, side) {
    // 返回应用已知的 A2A-T 属性，或 undefined。
    return undefined;
  },
  responseObserver(operation, request, response, span) {
    // 在适配器管理的 Span 仍打开时补充属性；不要关闭 Span。
  },
};
```

- `attributeProvider(operation, request, side)` 在每次观测调用创建主 Span 前调用一次。
  返回的属性按核心目录与扩展定义校验；未知、不可用或被拒绝的字段会记录警告并忽略，
  调用回退到仅协议属性。协议派生字段不可被覆盖，`-end` Span 永远不接收 provider
  属性。扩展属性只在核心允许处生效：`SendMessage` 与 `SendStreamingMessage` 请求
  Span 接受任一扩展的白名单字段与必填字段（如 `task-t` 需要 `task.type`），
  `<operation>-event` 只接受 `extension.name`。provider 返回未知名称、不支持的字段、
  缺少必填字段、被核心拒绝的值类型、非对象值或抛错时，记录警告并丢弃整个 provider
  结果，不影响 A2A 调用。SERVER 事件子 Span 还会继承主 Span 已记录的协议/核心属性。
- `responseObserver(operation, request, response, span)` 在每个流事件 Span、流结束时的
  end Span 与主 Span，以及成功的一元结果上调用。其异常会记录警告且不影响 A2A 结果。
  回调运行时该 Span 为当前 Span，但回调不得关闭它。
- 包装器警告通过 `@opentelemetry/api` diag logger 输出，前缀为
  `OpenAN A2A observability:`。

## 开发

```sh
npm install
npm run typecheck
npm run build
npm test
npm run test:consumer
npm run test:transport
```

`npm test` 针对 npm 已发布的 `@a2a-js/sdk@1.3.0` 运行 33 个 `node:test` 用例。消费者
冒烟测试会构建并打包两个本地包，验证业务应用可以把它们与官方 1.3.0 SDK 一起安装，
在没有重复包的情况下运行被观测的客户端与服务端。
`npm run test:transport` 用官方 agent-card、JSON-RPC 与 REST handler 启动真实
Express 服务端，再由官方 `ClientFactory` 经回环 HTTP 驱动。它验证 JSON-RPC 一元与
流式响应、HTTP+JSON 一元调用、W3C 链路传播、服务端 Span 父关系、流事件/结束 Span
与客户端 Metric。根目录的 `npm run test:a2a` 运行同一个冒烟测试；无需 Docker、
外部网络或凭据。

## 限制

- 仅支持 `@a2a-js/sdk` 1.3.x 已发布公开 `Transport` 与 `A2ARequestHandler` 方法中的
  A2A 操作。
- 不产生服务端 Metric，也不为 `getAgentCard` /
  `getAuthenticatedExtendedAgentCard` 产生 Metric。
- 适配器只观测协议调用与属性，不采集消息正文、提示或产物。
- 当前 OpenTelemetry JS Metrics Exporter 不支持 exemplars。
- 完整操作表、传播细节与 Java 对齐说明见仓库的
  [A2A 集成指南](../doc/zh/A2A集成指南.md)。
