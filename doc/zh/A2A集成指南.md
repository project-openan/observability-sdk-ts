# A2A 集成指南

[English](../en/a2a-integration.md) · [信号目录](信号目录.md) · [API 参考](API参考.md) · [OTel 映射说明](OTel映射说明.md)

本指南介绍仓库内的可选包 `openan-observability-sdk-a2a`（`a2a/` 目录）。它实现官方 `@a2a-js/sdk` 的 `A2APlugin` 钩子，通过 OpenAN `Observability` 门面记录 A2A 调用。适配包只负责观测：官方 SDK 的 `Client`、`DefaultRequestHandler`、Transport、Handler 与流生命周期完成实际工作。它不重复实现客户端、传输层或请求处理器，核心包 `openan-observability-sdk` 也不依赖 A2A。

适配包是仓库内的可选包，尚未单独发布到 npm，也不属于核心包 `openan-observability-sdk` 的发布内容。

> **依赖现状。** npm 当前发布的 `@a2a-js/sdk` 1.3.0 **尚未包含** `@a2a-js/sdk/plugins` 入口或 `A2APlugin`。官方仓库 `main` 分支的提交 `e324a1c57ebedc0eda1d66871883cb9959ed1dc4` 已包含该 API（该提交的 `package.json` 版本仍为 1.3.0）。适配包以这一 API 为目标，因此需要官方后续发布包含 plugins 入口的版本，或使用下文介绍的内部 tarball 安装方式。peer 依赖 `>=1.3.0 <2` 只表示目标 A2A SDK 代际；仅安装 npm 1.3.0 不能运行本适配包。

## 兼容性

| 组件 | 要求 |
| --- | --- |
| Node.js | 22.15.0 或更高版本 |
| OpenAN 核心 | `openan-observability-sdk` ^1.0.0 |
| 官方 A2A SDK | 包含 `@a2a-js/sdk/plugins` 的 `@a2a-js/sdk`；适配包以官方提交 `e324a1c57ebedc0eda1d66871883cb9959ed1dc4` 为目标 |

## 内部试用安装（正式发布前）

适配包**不发布到 npm**。在官方发布包含 `plugins` 入口的 `@a2a-js/sdk` 前，内部使用方应安装固定提交构建出的本地 tarball，而不是把 `a2a/` 作为 workspace 包依赖。

在仓库根目录安装依赖（根目录 `npm install`，以及 `npm --prefix a2a install --no-package-lock`）后，执行一次：

```sh
npm --prefix a2a run test:consumer
```

该命令会构建固定提交的官方 SDK、核心与适配包，在全新的临时项目中安装这三个 tarball，并验证运行时 trace 传播与 TypeScript 类型。生成的 tarball 位于 `a2a/.cache/`：

- `a2a-js-sdk-e324a1c57ebe.tgz`
- `consumer-pack/openan-observability-sdk-1.0.0.tgz`
- `consumer-pack/openan-observability-sdk-a2a-1.0.0.tgz`

在业务应用中一次安装这三个 tarball：

```sh
npm install \
  /path/to/observability-sdk-ts/a2a/.cache/a2a-js-sdk-e324a1c57ebe.tgz \
  /path/to/observability-sdk-ts/a2a/.cache/consumer-pack/openan-observability-sdk-1.0.0.tgz \
  /path/to/observability-sdk-ts/a2a/.cache/consumer-pack/openan-observability-sdk-a2a-1.0.0.tgz
```

应用代码与下文[注册插件](#注册插件)相同。业务应用必须只保留一份 `@a2a-js/sdk`：npm 上已发布的 1.3.0 没有 `./plugins` 导出，混装可能让插件类型和运行时钩子引用不同副本。在 workspace/monorepo 中，为所有包配置 overrides/resolutions 将 `@a2a-js/sdk` 指向该 tarball，再用 `npm ls @a2a-js/sdk`（或所用包管理器的等价命令）确认已去重。不要把 `prepare:a2a-sdk` 接入业务应用的安装脚本；它只用于仓库开发。

### 发布策略

在官方尚未发布所需的 `@a2a-js/sdk/plugins` API 前，不要发布本适配包。官方发布后：将 peer 与 dev 依赖更新为该版本，让构建/测试不再需要固定提交的准备脚本，针对已发布包验证后再发布核心与适配包，并把上述内部安装说明替换为从 npm 注册表安装：`npm install @a2a-js/sdk@<版本> openan-observability-sdk openan-observability-sdk-a2a`。

## 本地构建与测试

适配包的 devDependency `openan-observability-sdk: file:..` 指向仓库根目录。请先构建核心，使 `openan-observability-sdk/dist` 存在：

```sh
# 在仓库根目录执行
npm install
npm run build
```

然后安装并构建适配包。`npm install --no-package-lock` 会先安装 npm 发布的 `@a2a-js/sdk` 1.3.0（没有 plugins 入口）；下面的准备步骤会用固定官方提交的本地构建替换 `a2a/node_modules` 中的该副本。

```sh
cd a2a
npm install --no-package-lock
npm run prepare:a2a-sdk   # 可选：构建并安装固定提交的官方 SDK
npm run build
npm run typecheck
npm test
```

- `npm run build` 先运行准备脚本，再用 TypeScript 编译到 `a2a/dist`。
- `npm run typecheck` 先运行准备脚本，再执行 `tsc --noEmit`。
- `npm test` 先构建，再运行 `a2a/test` 下的适配包测试。
- 可以单独执行 `npm run prepare:a2a-sdk`；`build`、`typecheck` 与 `test` 都会自动调用同一脚本。
- 准备脚本自行解析路径，因此也可在仓库根目录通过 `npm --prefix a2a ...` 执行这些脚本。

### 本地 SDK 的准备流程

`a2a/scripts/prepare-a2a-sdk.mjs` 会检查 `node_modules/@a2a-js/sdk/dist/plugins`。如果不存在，脚本会：

1. 把固定提交的官方仓库 fetch 到 `a2a/.cache/a2a-js`；
2. 在该目录执行 `npm ci --ignore-scripts` 与 `npm run build`；
3. 把 SDK 打包为 `a2a/.cache/a2a-js-sdk-e324a1c57ebe.tgz`；
4. 通过 `npm install --no-save --no-package-lock` 把 tarball 安装到适配包的 `node_modules`。

首次运行需要 `git` 与网络访问。后续运行会复用已安装的构建或缓存的 tarball。脚本不会改写 `package.json` 或生成 lockfile，`a2a/.cache` 已被 git 忽略，不会入库。再次执行 `npm install --no-package-lock` 可能把已发布的 1.3.0 覆盖回来；下一次 `build`、`typecheck` 或 `test` 会自动重新安装准备好的 SDK。

`prepare:a2a-sdk` 脚本只用于本仓库的开发与测试，不是业务应用的安装方式。官方发布包含 plugins API 的版本前，业务应用应使用上文“内部试用安装（正式发布前）”中的三个本地 tarball；官方发布后，再从 npm 安装 `@a2a-js/sdk@<版本>`、`openan-observability-sdk` 与 `openan-observability-sdk-a2a`。

## 注册插件

`createA2APlugin(observe, options)` 返回一个 `A2APlugin`；`new OpenanA2APlugin(observe, options)` 是同一个类。插件绑定到传入的 `Observability` 门面。在官方客户端或处理器上注册一次后，通过该对象进行的每次调用都会被观测。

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

// 应用对象：替换为真实的 transport、agent card、TaskStore 与 AgentExecutor。
declare const transport: Transport;
declare const agentCard: AgentCard;
declare const taskStore: TaskStore;
declare const agentExecutor: AgentExecutor;

const sdk = ObservabilitySdk.start({ serviceName: "diagnosis-agent" });
const observe = sdk.observe();
const knownTaskTypes = new Map<unknown, string>();

const plugin = createA2APlugin(observe, {
  attributeProvider(operation, request) {
    // 只返回应用已知的属性；不要返回消息正文、凭据或无法低成本获取的载荷字段。
    if (operation !== "SendMessage" && operation !== "SendStreamingMessage") {
      return undefined;
    }
    const taskType = knownTaskTypes.get(request);
    return taskType === undefined
      ? undefined
      : { "extension.name": "task-t", "task.type": taskType };
  },
  responseObserver(operation, _request, _response, span) {
    // 调用时 span 仍处于打开状态且为当前 Span。可按需补充被接受的属性，
    // 但绝不能调用 span.end() 或 span.close()：Span 生命周期由插件管理。
    if (operation === "GetTask") {
      span.attributes({ "gen_ai.agent.id": "diagnosis-agent" });
    }
  },
});

// 客户端：通过该 Client 进行的每次调用都会被观测。
const client = new Client(transport, agentCard, { plugins: [plugin] });

// 也可以通过工厂注册。
const factory = new ClientFactory(
  ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
    clientConfig: { plugins: [plugin] },
  }),
);

// 服务端：在目标 SDK 提交中，options 是构造函数的最后一个参数；
// 前面的可选依赖可以按实际需要传入。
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

// 在应用中使用 `client` / `factory.createFromAgentCard(agentCard)` 与
// `handler`。应用退出时按生命周期调用 sdk.flush() 与 sdk.close()。
```

说明：

- 通过官方 `Client` 配置的 `{ plugins: [plugin] }`、`ClientFactoryOptions.clientConfig.plugins` 或 `DefaultRequestHandlerOptions.plugins` 注册插件。工厂的 `createFrom` 会合并插件数组。
- 目标提交中的官方 `DefaultRequestHandler` 构造函数把 options 对象放在第九个（最后一个）参数：依次为 `agentCard`、`taskStore`、`agentExecutor`、`eventBusManager`、`pushNotificationStore`、`pushNotificationSender`、`extendedAgentCardProvider`、`agentCardSignatureGenerator`、`options`。实际使用的可选依赖请传入对应位置。plugins API 尚未正式发布，正式发布前可能调整；请针对所准备的 SDK 版本核对构造函数与选项字段。
- 绑定到同一个 `observe` 门面的插件实例可以同时交给客户端和服务端。每次调用的状态保存在以官方 `RequestOptions`（客户端）与 `ServerCallContext`（服务端）对象为 key 的 `WeakMap` 中，插件不使用全局状态；多个客户端或处理器可以共享实例，也可以分别使用不同实例。
- 插件只读取和记录。传给官方 SDK 的请求、响应、流事件与错误不会被替换。

## 记录内容

| 操作 | 侧 | Span | Metric |
| --- | --- | --- | --- |
| 所有支持的操作 | 客户端 | 主 Span `<operation>`（CLIENT） | `gen_ai.client.operation.duration` |
| `SendStreamingMessage`、`SubscribeToTask` | 客户端 | 外加每个事件的 `<operation>-event` CLIENT 子 Span 与结束时的 `<operation>-end` CLIENT 子 Span | 外加 `gen_ai.agent.a2a.streaming.duration` |
| 除 `GetExtendedAgentCard` 外所有支持的操作 | 服务端 | 主 Span `<operation>`（SERVER） | 无 |
| `SendStreamingMessage`、`SubscribeToTask` | 服务端 | 外加 `<operation>-event` 与 `<operation>-end` SERVER 子 Span | 无 |

支持的 11 个操作为 `SendMessage`、`SendStreamingMessage`、`GetTask`、`ListTasks`、`CancelTask`、`CreateTaskPushNotificationConfig`、`GetTaskPushNotificationConfig`、`ListTaskPushNotificationConfigs`、`DeleteTaskPushNotificationConfig`、`GetExtendedAgentCard` 与 `SubscribeToTask`。

Span 与 Metric 行为：

- 主 Span 在调用前启动，在一元结果返回或流结束时结束。事件与结束子 Span 以主 Span 为显式父级，kind 与主 Span 相同（CLIENT 或 SERVER）。
- 每个事件子 Span 携带 `operation.name`、下表映射的事件属性，以及事件允许的 provider 属性；事件被观测到时立即关闭并标记为 OK。之后发生的流失败或取消不会修改已经关闭的事件 Span。CLIENT 事件子 Span 不继承主 Span 属性；SERVER 事件子 Span 先继承主 Span 在 Java 适配器 COMMON 集合内已记录的属性（见[服务端事件属性继承](#服务端事件属性继承)）。
- `-end` 子 Span 只用于流式操作，携带 `operation.name` 及失败时的 `error.type`，不继承也不接收 provider 属性。成功时主 Span 与结束 Span 均为 OK；失败或 SERVER 提前停止导致的取消时两者均为 ERROR。`Error` 实例会传给 `ObservationSpan.error(error)` 并附带 `exception` 事件；其他抛出的值只设置 ERROR 状态。
- 失败的主 Span、结束 Span 与客户端 Metric 维度上的 `error.type`：`Error` 取错误类名（回退到 `name` 或 `Error`），非 `Error` 值取 `typeof error`。
- 客户端 Metric 单位为秒。每次客户端调用（一元与流式）记录 `gen_ai.client.operation.duration`；流式调用额外记录 `gen_ai.agent.a2a.streaming.duration`。两者都在调用结束时记录一次。维度为 `operation.name`，失败时增加 `error.type`；核心会自动补充 `gen_ai.system=a2a`。服务端只记录 Span，不记录时长 Metric，与 Java 适配器一致。

状态、取消与流提前结束：

- 调用成功时主 Span 为 OK（流式调用还包括结束 Span）。失败时主 Span 为 ERROR，流式调用的结束 Span 同样为 ERROR；两者以及客户端 Metric 维度都会添加 `error.type`。因此，在产生若干事件后发生的传输层流失败会在主 Span 与结束 Span 上报告 ERROR，而先前的事件 Span 保持 OK。
- `CancelTask` 是普通一元操作，按其他支持方法一样记录。流事件中的已取消任务状态映射为 `task.status.state=canceled`。插件不会设置核心的 `a2a.stream.cancelled` 属性，也不会打开 `A2AStreamCancellation` 作用域。
- 如果**客户端**消费者提前停止拉取流（例如调用 `iterator.return()`），官方 SDK 会让 `after` 钩子在不带错误的情况下到达。插件仍会结束事件、结束与主 Span，将结束和主 Span 标记为 OK，并记录不带 `error.type` 的客户端时长 Metric。如果取消或中止通过官方钩子以错误形式传出，则按失败处理。
- 如果**服务端**流在消费者拉取到最终 done 结果前被停止，官方 `after` 钩子同样不带错误。插件检测到流未到达 done 结果，按 Java 适配器的取消语义记录：已经关闭的事件 Span 保持 OK，结束与主 Span 为 ERROR，`error.type=CancellationException`，不附带 `exception` 事件，也不记录 Metric（服务端只记录 Span）。服务端流完整拉取到 done 结果时为 OK；如果到达钩子的是错误，则按正常错误路径处理。
- SDK 被禁用（`observe.isEnabled()` 为 false）或创建的 Span 无效时，不产生 Span、Metric、Trace Header 注入或 observer 调用，协议调用保持不变。重新启用 SDK 后会恢复记录。

## W3C 上下文传播

客户端（`beforeClientRequest`）：

- 复制 `request.options.serviceParameters`（不存在时从空对象开始），从新建的客户端 Span 向副本注入 `traceparent` 与 `tracestate`，再把副本赋回 `request.options.serviceParameters`。调用方原始的 service-parameters 对象不会被修改。
- 副本中已有的非 Trace 条目（例如 authorization 或自定义 Header）会保留；其中的 W3C Trace Header 描述客户端 Span。SDK 被禁用或 Span 无效时不会注入 Header。
- Header 属于官方请求选项的一部分，因此会到达通过所注册 `Client` 的每个官方 Transport 与每次流拉取。

服务端（`beforeHandlerRun`）：

- 只读取 `ServerCallContext.state.get("headers")` 中保存的值（官方默认上下文构建器使用的 key）里的 `traceparent` 与 `tracestate` 条目，Header 名称按大小写不敏感匹配。随后用 `TraceContextPropagation.extract` 从 `ROOT_CONTEXT` 开始提取远端上下文。
- SERVER Span 在该提取出的上下文中创建，因此有效的客户端 Trace 会成为其父级。没有 Header 或没有有效 Trace Header 时，SERVER Span 是根 Span，绝不会继承无关的工作线程当前上下文。
- authorization Header、Cookie、消息正文、metadata 与 tenant 值不会传给提取器，也不会被记录；只有 `traceparent`/`tracestate` 传给提取器。

两个钩子中，`aroundClientRequest` 与 `aroundHandlerRun` 都在 `span.makeCurrent(...)` 内执行 `next()`；Span 的启动与结束发生在 `before`/`after` 钩子中，回调返回后恢复调用方的当前上下文。

## 属性映射

适配包只自动映射协议标识与结构字段。下表的属性名是核心使用的 YAML 键；导出的 OpenTelemetry 名称见[信号目录](信号目录.md)。缺失、空白或类型不符的字段会被省略。

| 操作 | 客户端主 Span | 服务端主 Span | 除 `operation.name` 外的请求属性 |
| --- | --- | --- | --- |
| `SendMessage` | 是 | 是 | 从 `message` 映射 `task_id`、`context_id`、`message_id`、`role`、`parts.number`、`extensions` |
| `SendStreamingMessage` | 是 | 是 | 同 `SendMessage` |
| `GetTask` | 是 | 是 | 从 `id` 映射 `task_id` |
| `ListTasks` | 是 | 是 | 从 `contextId` 映射 `context_id` |
| `CancelTask` | 是 | 是 | 从 `id` 映射 `task_id` |
| `CreateTaskPushNotificationConfig` | 是 | 是 | 从 `taskId` 映射 `task_id`，从 `id` 映射 `config_id` |
| `GetTaskPushNotificationConfig` | 是 | 是 | 从 `taskId` 映射 `task_id`，从 `id` 映射 `config_id` |
| `ListTaskPushNotificationConfigs` | 是 | 是 | 从 `taskId` 映射 `task_id` |
| `DeleteTaskPushNotificationConfig` | 是 | 是 | 从 `taskId` 映射 `task_id`，从 `id` 映射 `config_id` |
| `GetExtendedAgentCard` | 是 | 否；直接透传，不创建 Span | 无 |
| `SubscribeToTask` | 是 | 是 | 从 `id` 映射 `task_id` |

- `role` 由协议角色枚举映射为 `user` 或 `agent`。`parts.number` 是消息 part 数量。`extensions` 是非空字符串扩展条目的逗号拼接值。消息 part 内容、消息正文、metadata、tenant 值与原始请求/响应正文都不会映射为属性。
- `GetExtendedAgentCard` 在核心 Trace 定义中仅支持 CLIENT。服务端会直接透传，不创建 Span，也不调用 observer。未知方法名同样直接透传，不创建 Span 或保存状态。本包不观测 `SendPushNotification` 推送通知钩子。

流事件 Span 按下表映射官方 `StreamResponse` 包装结构。每个事件 Span 还带有 `operation.name=SubscribeToTask` 或 `SendStreamingMessage`，并且只添加事件实际存在的属性。

| `streaming-event` | 除 `operation.name` 外的事件属性 |
| --- | --- |
| `Task` | `task_id`、`context_id`、`task.status.state` |
| `TaskStatusUpdateEvent` | `task_id`、`context_id`、`task.status.state` |
| `TaskArtifactUpdateEvent` | `task_id`、`context_id`、`artifact.name`、`parts.number`（Artifact 的 part 数量）、`artifact.append`、`artifact.last_chunk` |
| `Message` | `task_id`、`context_id`、`message_id`、`role`、`parts.number`、`extensions` |
| `TaskMessageUpdateEvent` | `task_id`、`context_id`，以及消息的 `message_id`、`role`、`parts.number`、`extensions`（消息自身存在标识时同样适用） |
| `StreamError` | 只有 `task_id`；不记录错误码与错误消息 |

`task.status.state` 是去掉协议枚举前缀并转为小写的任务状态名，例如 `submitted`、`working`、`completed`、`failed`、`canceled`、`input_required`、`rejected`、`auth_required`；未知或未指定的状态会被省略。只有布尔值才会记录为 `artifact.append` 与 `artifact.last_chunk`。未知或格式错误的事件包装会创建一个不带事件专属属性的 Span。流事件载荷文本与错误消息从不记录。

### 服务端事件属性继承

SERVER 流事件子 Span 继承主 Span 在 Java 适配器 COMMON 集合的可移植子集内已记录的属性，再应用事件映射的属性，因此事件值优先。继承集合为：`operation.name`、`task_id`、`context_id`、`message_id`、`role`、`extensions`、`parts.number`、`config_id`、`request`、`response`、`error.type`、`gen_ai.provider.name`、`gen_ai.operation.name`、`gen_ai.agent.id`、`gen_ai.agent.version`、`transport`、`protocol.version`、`usage.input_tokens`、`usage.output_tokens`。`gen_ai.agent.name` 与 `gen_ai.response.model` 因核心目录中没有对应属性定义而省略。只继承核心已接受并记录在主 Span 上的属性；除 `extension.name` 外的扩展专属字段不继承。额外提供给事件的 provider 属性仍遵循事件白名单；已记录在主 Span 上的 provider 属性随上述继承集合带入。CLIENT 事件子 Span 不继承主 Span 属性。

### attributeProvider

```ts
attributeProvider?: (
  operation: string,
  request: unknown,
  side: "client" | "server",
) => Readonly<Record<string, unknown>> | undefined;
```

- 每个被记录的调用在创建主 Span 前调用一次，参数为操作名（`SendMessage` 等）、请求载荷与侧（`client`/`server`）。透传或不记录的调用不会调用它。
- 返回值经校验后合并到请求/主 Span，并在核心目录允许时合并到其 `-event` 子 Span。冲突时以基础协议属性为准。`-end` Span 不接收 provider 属性。SERVER 事件子 Span 还会按[服务端事件属性继承](#服务端事件属性继承)继承主 Span 已记录的协议/核心属性。
- 只有核心接受扩展属性的位置才能提供扩展属性。在 `SendMessage` 与 `SendStreamingMessage` 之外的操作上，只允许基础 A2A Span 白名单中的名称。在这两个操作上，`extension.name` 选择下表中的扩展；会校验该扩展允许的字段与必填字段，同时仍可提供基础 A2A Span 属性。各扩展的附加字段为：

| `extension.name` | 允许的附加字段 | 必填字段 |
| --- | --- | --- |
| `task-t` | `extension.name`、`task.type`、`task.object`、`task.status` | `extension.name`、`task.type` |
| `negotiation-t` | `extension.name`、`negotiation.id`、`negotiation.round`、`negotiation.total_rounds`、`negotiation.result`、`negotiation.performative` | `extension.name` |
| `notification-t` | `extension.name`、`notification.topic`、`push.notification.url`、`notification.result` | `extension.name` |
| `authorization-t` | `extension.name`、`authorization.stage`、`authorization.policy.operation.type`、`authorization.result` | `extension.name` |

- 事件子 Span 复用该调用已经校验过的 provider 属性，并按事件白名单过滤。`SendStreamingMessage-event` 只接受 `extension.name` 这一个扩展字段，同时接受 `transport`、`protocol.version` 等基础事件属性；`SubscribeToTask-event` 不接受扩展字段。结束 Span 不接收任何 provider 属性。
- 如果 provider 返回未知名称、不支持的扩展字段或缺少必填字段、被核心拒绝的错误值类型、非对象值，或者抛出异常，会记录 warning 并在受影响的 Span 上丢弃 provider 结果；该 Span 保留协议属性，A2A 调用不受影响。值为 `undefined` 的属性会被忽略，因此可选字段可以返回 `undefined`。
- `a2a/src/mapping.ts` 中的基础白名单镜像信号目录 1.0.0 的核心 A2A Span 白名单。只返回应用已知的低基数属性，不要返回消息正文、凭据或 metadata。provider 抛出的异常会被捕获，不会改变 A2A 结果。

### responseObserver

```ts
responseObserver?: (
  operation: string,
  request: unknown,
  response: unknown,
  span: ObservationSpan,
) => void;
```

observer 在客户端与服务端都会调用，调用时传入的 Span 仍处于打开状态：

- 每收到一个流事件：`operation = "<operation>-event"`，`request` 为原始请求载荷，`response` 为该事件，`span` 为事件子 Span。
- 流结束时：先以 `operation = "<operation>-end"` 调用，`response` 为最后收到的事件，`span` 为结束 Span；再以 `operation = "<operation>"` 调用，`response` 为同一最后事件，`span` 为主 Span。如果流没有产生任何事件，`response` 为 `undefined`。成功的流与失败的流都会进行这些调用。
- 一元调用成功时：以 `operation = "<operation>"` 调用一次，`response` 为调用结果，`span` 为主 Span。失败的一元调用不会调用 observer。

observer 执行时传入的 Span 是当前 Span，因此在其中发出且未显式指定 Span 或上下文的日志与 Metric 会与该 Span 关联。它可以添加该 Span 接受的属性，但**不得**关闭或结束该 Span：Span 生命周期由插件管理，传入的句柄是自有 `ObservationSpan`。observer 抛出的任何异常都会被捕获、记录为 warning 并忽略，绝不会改变 A2A 结果、流或错误传播。`response` 参数是官方 SDK 对象或事件，因此不要记录消息正文、凭据或其他敏感载荷字段。

## 与 Java 适配器的对照

Java `observability-sdk-a2a-java` 模块包装官方对象，或与官方 OpenTelemetry 装饰器组合。TypeScript 适配包则使用官方 JavaScript SDK 的 `A2APlugin` 钩子点：

| Java 适配器概念 | TypeScript 可选 A2A 适配包 | 说明 |
| --- | --- | --- |
| `ObservedClientTransport` | 注册到官方 `Client` 或 `ClientFactory` 配置上的客户端 `A2APlugin` | 插件钩子由官方 `Client` 调用；不需要也不提供 Transport 包装器。 |
| `ObservedRequestHandler` / `ObservedServerPublisher` | 注册到 `DefaultRequestHandler` options 中的服务端 `A2APlugin` | 插件钩子在官方 `DefaultRequestHandler` 处理的请求周围运行。 |
| `A2AClientSpanEnricher` / `A2AServerSpanEnricher`（enricher） | 可选的 `attributeProvider` 与 `responseObserver` 回调 | 只增强插件已经拥有的 Span，不额外创建 Span。 |
| `ObservedHttpHandler` | 不提供单独的 HTTP Handler 包装器 | 官方 `DefaultRequestHandler` 插件路径统一覆盖由该处理器处理的请求；在此注册服务端插件，不要再加一层包装。 |

## 限制与使用注意

- 只观测官方 `Client` 与 `DefaultRequestHandler` 插件路径。自定义的请求处理器实现，或绕过官方 `Client` 直接调用 Transport 的代码，不会被自动观测。
- 官方 plugins API 不在已发布的 1.3.0 中，正式发布前可能演进。适配包与准备脚本以文中固定的官方提交为目标；升级 `@a2a-js/sdk` 时请核对兼容性。peer 范围 `>=1.3.0 <2` 并不保证该范围内的每个已发布 SDK 都有 plugins API。
- `a2a/src/mapping.ts` 中的静态属性白名单镜像核心信号目录 1.0.0（核心的 `src/config/a2at.yaml`）。升级核心时，请对照新目录检查并同步这些白名单；核心不接受的属性不会传给核心。
- 不提供 Java 风格的 HTTP Handler 专用包装器（`ObservedHttpHandler`），也没有 Log4j2 对应的日志桥。本适配包只记录上文列出的协议 Span 与客户端时长 Metric；A2A-T 业务指标/日志、Workflow/Agent 信号与消息日志应在真实事件处通过核心 `observe` 门面记录。
- 每个协议入口只选择一个 Trace 创建者。不要同时注册本插件与其他 A2A 协议埋点，也不要为同一次调用再手动创建 `observe.trace("SendMessage", ...)` 入口 Span，否则同一调用会被重复记录。适配包的 Span 由插件拥有，不要在 observer 回调中结束或关闭它们。
