# A2A 集成指南

本指南介绍仓库内可选适配包 `openan-observability-sdk-a2a`（`a2a/` 目录）。它通过官方
`@a2a-js/sdk` 1.3.x 已发布的 `Transport` 与 `A2ARequestHandler` 公开接口观测 A2A 调用。
官方 `Client`、`ClientFactory`、请求处理器、HTTP/Express/gRPC 服务端 Transport 与流
生命周期继续完成实际工作；核心 `openan-observability-sdk` 不依赖 A2A。

## 兼容性与安装

| 组件 | 要求 |
|---|---|
| Node.js | >= 22.15.0 |
| 官方 A2A SDK | `@a2a-js/sdk` >= 1.3.0 < 2（已用 npm 1.3.0 验证） |
| OpenAN 核心 | `openan-observability-sdk` ^1.0.0 |
| 适配包 | 本仓库 `openan-observability-sdk-a2a` 1.0.0 |

适配包只使用 npm 已发布的 `@a2a-js/sdk@1.3.0` 中的公开 API，不需要 plugins 入口、
未发布的官方构建或安装期准备脚本。

先构建核心包，再构建适配包：

```sh
npm install
npm run build

cd a2a
npm install
npm run build
```

在业务应用中通过 workspace 或 file 依赖引用构建后的包。`a2a/` 下的
`npm run test:consumer` 会打包两个本地包，与已发布的 `@a2a-js/sdk@1.3.0` 一起安装到
临时项目，验证运行时行为、TypeScript 消费方式以及每个包只有一个副本。

## 观测客户端

包装官方 Transport，再传给官方 `Client`：

```ts
import { Client } from "@a2a-js/sdk/client";
import { observeA2ATransport } from "openan-observability-sdk-a2a";

const transport = observeA2ATransport(baseTransport, observe, options);
const client = new Client(transport, agentCard);
```

`new OpenanA2ATransport(baseTransport, observe, options)` 是对应的类形式。包装器保留
`protocolName`、`protocolVersion`、所有 Transport 方法与原始载荷。

Transport 由 `ClientFactory` 创建时，包装 TransportFactory：

```ts
import { ClientFactory } from "@a2a-js/sdk/client";
import { observeA2ATransportFactory } from "openan-observability-sdk-a2a";

const factory = new ClientFactory({
  transports: [observeA2ATransportFactory(baseFactory, observe, options)],
});
const client = await factory.createFromAgentCard(agentCard);
```

工厂包装器委托 `create(url, agentCard)`，并包装每次返回的 Transport。已经构造完成的
`Client` 不会被追溯包装。

## 观测服务端

在把官方请求处理器交给服务端 Transport 前先包装它：

```ts
import { DefaultRequestHandler } from "@a2a-js/sdk/server";
import { observeA2ARequestHandler } from "openan-observability-sdk-a2a";

const baseHandler = new DefaultRequestHandler(agentCard, taskStore, executor);
const handler = observeA2ARequestHandler(baseHandler, observe, options);
```

`new OpenanA2ARequestHandler(baseHandler, observe, options)` 是对应的类形式。把返回的
handler 交给官方 Express、HTTP 或 gRPC 服务端 Transport。包装器实现
`A2ARequestHandler` 并委托全部操作，官方服务端继续负责路由与执行。

`getAgentCard()` 与 `getAuthenticatedExtendedAgentCard()` 原样透传且不观测：核心信号
目录只在客户端侧记录 `GetExtendedAgentCard`。

## 操作与遥测

| 官方操作 | 侧 | Span 名称 | 流式 |
|---|---|---|---|
| `sendMessage` | 客户端 + 服务端 | `SendMessage` | 否 |
| `sendMessageStream` | 客户端 + 服务端 | `SendStreamingMessage` | 是 |
| `getTask` | 客户端 + 服务端 | `GetTask` | 否 |
| `listTasks` | 客户端 + 服务端 | `ListTasks` | 否 |
| `cancelTask` | 客户端 + 服务端 | `CancelTask` | 否 |
| `createTaskPushNotificationConfig` | 客户端 + 服务端 | `CreateTaskPushNotificationConfig` | 否 |
| `getTaskPushNotificationConfig` | 客户端 + 服务端 | `GetTaskPushNotificationConfig` | 否 |
| `listTaskPushNotificationConfig`（服务端为 `listTaskPushNotificationConfigs`） | 客户端 + 服务端 | `ListTaskPushNotificationConfigs` | 否 |
| `deleteTaskPushNotificationConfig` | 客户端 + 服务端 | `DeleteTaskPushNotificationConfig` | 否 |
| `getExtendedAgentCard` | 仅客户端 | `GetExtendedAgentCard` | 否 |
| `resubscribeTask`（服务端为 `resubscribe`） | 客户端 + 服务端 | `SubscribeToTask` | 是 |

- 每个操作创建一个以操作名命名的 `CLIENT` 或 `SERVER` Span。成功以 `OK` 结束；失败以
  `ERROR` 结束并记录 `error.type`，异常实例还记录 exception 事件。原错误与载荷原样
  抛出/返回。
- 客户端一元调用记录以秒为单位的 `gen_ai.client.operation.duration`。客户端流式调用
  同时记录该 Metric 与 `gen_ai.agent.a2a.streaming.duration`，维度为
  `operation.name`，失败时另含 `error.type`。服务端调用只记录 Span。
- 流式调用为每个产出事件创建一个 `<operation>-event` 子 Span，并创建一个
  `<operation>-end` 子 Span。提前关闭迭代器仍会结束 event、end 与主 Span，并关闭源
  迭代器。流创建失败会记录主 Span 与 end Span，不产生 event Span。客户端流提前
  停止仍为 `OK`。服务端流完整拉取到源迭代器的 done 结果时为 `OK`；在此之前关闭
  则按取消处理：已关闭的事件 Span 保持 `OK`，结束与主 Span 为 `ERROR` 并记录
  `error.type=CancellationException`，不记录 exception 事件。抛错或传输层流失败
  遵循普通错误规则。
- SDK 被禁用时，包装后的调用原样执行，不记录 Span、Metric 或 Trace Header。

## Trace 上下文传播

客户端适配器创建 `CLIENT` Span，复制 `RequestOptions.serviceParameters`，并加入当前
Span 的 W3C `traceparent` 与 `tracestate` Header；不修改调用方传入的原始对象。

服务端从 `ServerCallContext.state.get("headers")` 读取 Header，兼容 Express/HTTP
Transport 传入的 Node 请求头对象与 gRPC Transport 传入的 metadata Map，Header 名称
按大小写不敏感匹配。没有有效 W3C Header 时，`SERVER` Span 从 `ROOT_CONTEXT` 开始，
不继承无关的工作线程 Span。

若调用方已有 active Span，`CLIENT` Span 是其子 Span；每次调用结束后恢复原 active
上下文，出错时同样恢复。

## 属性与扩展钩子

协议属性按可用性包含任务、上下文、消息、角色、推送通知、产物、扩展、传输、协议与
用量标识。不记录消息正文、提示文本或产物。扩展属性只在核心信号目录允许的位置生效，
流事件 Span 只继承受支持的子集。

CLIENT 事件子 Span 不继承主 Span 属性。SERVER 事件子 Span 先继承主 Span 在 Java
适配器 COMMON 集合的可移植子集内已记录的属性：`operation.name`、`task_id`、
`context_id`、`message_id`、`role`、`extensions`、`parts.number`、`config_id`、
`request`、`response`、`error.type`、`gen_ai.provider.name`、
`gen_ai.operation.name`、`gen_ai.agent.id`、`gen_ai.agent.version`、`transport`、
`protocol.version`、`usage.input_tokens`、`usage.output_tokens`，再应用事件映射的
属性，因此事件值优先。只继承核心已接受并记录在主 Span 上的属性；
`gen_ai.agent.name` 与 `gen_ai.response.model` 因核心目录中没有对应属性定义而省略，
除 `extension.name` 外的扩展专属字段不继承。额外提供给事件的 provider 属性仍遵循
事件白名单；已记录在主 Span 上的 provider 属性随上述继承集合带入。

通过包装工厂或构造器的可选第三个参数传入 `A2AObservabilityOptions`：

```ts
import type { A2AObservabilityOptions } from "openan-observability-sdk-a2a";

const options: A2AObservabilityOptions = {
  attributeProvider(operation, request, side) {
    // 返回应用已知的属性；返回 undefined 表示只用协议属性。
    return undefined;
  },
  responseObserver(operation, request, response, span) {
    // 在 Span 打开期间调用；可补充属性，但不要关闭 Span。
  },
};
```

- `attributeProvider` 在每次观测调用创建主 Span 前调用一次。返回值按核心目录与扩展
  定义校验；未知字段、不可用字段、被整体拒绝的属性集或抛出异常都会记录警告，并回退
  到仅协议属性。协议派生字段优先于 Provider 返回值，`-end` Span 永远不接收 provider
  属性。SERVER 事件子 Span 还会继承上述主 Span 已接受的协议/核心属性。
- `responseObserver` 在每个流事件 Span、流结束时的 end Span 与主 Span，以及成功的一元
  结果上调用。回调运行时观测 Span 为当前 Span。抛出的异常会记录警告并被吞掉，不影响
  A2A 结果。Span 由适配器管理，在回调结束后关闭。
- 包装器警告通过 `@opentelemetry/api` diag logger 输出，前缀为
  `OpenAN A2A observability:`。

## 与 Java 的对应关系

Java 的 `observability-sdk-a2a-java` 模块包装官方 Java 对象，也可与官方 OpenTelemetry
装饰器组合。TypeScript 适配包通过已发布 JavaScript SDK 的公开扩展点承担相同职责：

| Java 适配器 | TypeScript 对应能力 |
|---|---|
| `ObservedClientTransport` | `observeA2ATransport` / `OpenanA2ATransport`，以及用于 `ClientFactory` 的 `observeA2ATransportFactory` |
| `ObservedRequestHandler` | `observeA2ARequestHandler` / `OpenanA2ARequestHandler` |
| `ObservedServerPublisher` 流生命周期 | 包装后的客户端/服务端流生成器管理的 event 与 end 子 Span |
| `A2AClientSpanEnricher` / `A2AServerSpanEnricher` | 核心 `enrichA2ASpan` / `borrowA2ASpan` 供其他埋点使用；本适配包还提供可选 `responseObserver` |
| `ObservedHttpHandler` | 在把官方请求处理器交给任意服务端 Transport 前包装它 |

TypeScript SDK 1.3.0 没有官方插件钩子，因此适配器包装公开的 `Transport` 与
`A2ARequestHandler` 接口，而不是注册回调。这样也能观测发生在拦截器回调之外的
Transport 失败与流提前关闭。

## 开发与验证

```sh
cd a2a
npm run typecheck
npm run build
npm test
npm run test:consumer
npm run test:transport
```

`npm test` 针对 npm 已发布的 `@a2a-js/sdk@1.3.0` 运行 33 个 `node:test` 用例。
`npm run test:consumer` 构建并打包核心包与适配包，把它们与 `@a2a-js/sdk@1.3.0` 安装到
临时项目，运行客户端/服务端冒烟测试并检查 TypeScript 消费者类型。
`npm run test:transport`（或在仓库根目录运行 `npm run test:a2a`）用官方
agent-card、JSON-RPC 与 REST handler 启动真实 Express 服务端，再由官方
`ClientFactory` 经回环 HTTP 驱动，验证 JSON-RPC 一元与流式响应、HTTP+JSON 一元调用、
W3C 链路传播、服务端 Span 父关系、流事件/结束 Span 与客户端 Metric；无需 Docker、
外部网络或凭据。

## 限制

- 只观测上表所列的已发布 `@a2a-js/sdk` 1.3.x `Transport` 与 `A2ARequestHandler` 操作。
- 服务端调用不产生 Metric；`getAgentCard` 与 `getAuthenticatedExtendedAgentCard` 不产生
  遥测。
- 不采集消息正文、提示或产物。
- 当前 OpenTelemetry JS Metrics Exporter 不支持 exemplars。
- 适配器不追溯包装已构造的 `Client`，也不安装全局埋点；每个客户端/服务端对象都必须用
  包装后的 Transport 或 Handler 创建。

导出的类型见 [A2A 适配包 README](../../a2a/README.zh-CN.md) 与 [API 参考](API参考.md)。
