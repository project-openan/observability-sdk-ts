# openan-observability-sdk-a2a

OpenAN 可观测性 SDK 的可选 A2A 适配包：基于官方 `@a2a-js/sdk` 的
`A2APlugin` 钩子，通过 OpenAN `Observability` 门面记录 A2A 调用。适配包只做
观测，不重新实现客户端、服务端或传输层；核心 `openan-observability-sdk`
保持不改动。

## 兼容性

- Node.js >= 22.15.0
- `openan-observability-sdk` ^1.0.0（属性白名单对应核心 1.0.0 的信号目录）
- 包含 `@a2a-js/sdk/plugins` 入口的 `@a2a-js/sdk`

> **npm 当前发布的 `@a2a-js/sdk` 1.3.0 尚未包含 `A2APlugin`。** 插件 API 目前
> 只在官方仓库 main 分支（提交
> `e324a1c57ebedc0eda1d66871883cb9959ed1dc4`，其 `package.json` 版本仍为
> 1.3.0）中。本适配包面向该 API，要求官方发布（或构建）出带
> `@a2a-js/sdk/plugins` 的版本。peerDependencies 写 `>=1.3.0 <2` 表示目标
> A2A SDK 代际，但单独安装 1.3.0 不能直接使用。

### 内部 tarball 安装（正式发布前）

本包**不发布到 npm**。在官方发布带插件 API 的 A2A SDK 前，需要内部试用时，
可使用仓库固定提交构建出的本地 tarball。在仓库根目录安装依赖
（根目录 `npm install`，以及 `npm --prefix a2a install --no-package-lock`）后，
执行一次：

```sh
npm --prefix a2a run test:consumer
```

该命令会构建固定提交的官方 SDK、核心与适配包，在全新的临时项目中安装这三个
tarball，并执行运行时与 TypeScript 冒烟检查。生成的 tarball 位于
`a2a/.cache/`：

- `a2a-js-sdk-e324a1c57ebe.tgz`
- `consumer-pack/openan-observability-sdk-1.0.0.tgz`
- `consumer-pack/openan-observability-sdk-a2a-1.0.0.tgz`

在业务项目中一次安装这三个本地 tarball：

```sh
npm install \
  /path/to/observability-sdk-ts/a2a/.cache/a2a-js-sdk-e324a1c57ebe.tgz \
  /path/to/observability-sdk-ts/a2a/.cache/consumer-pack/openan-observability-sdk-1.0.0.tgz \
  /path/to/observability-sdk-ts/a2a/.cache/consumer-pack/openan-observability-sdk-a2a-1.0.0.tgz
```

应用代码与下文正式发布后的用法相同（`createA2APlugin` 加官方
`Client`/`DefaultRequestHandler` 的 `plugins` 选项）。业务项目必须只保留一份
`@a2a-js/sdk`：npm 上已发布的 1.3.0 没有 `./plugins` 导出，混装可能让插件类型
和运行时钩子引用不同副本。workspace 中各包应通过 overrides/resolutions 把
`@a2a-js/sdk` 指向该 tarball，再用 `npm ls @a2a-js/sdk`（或所用包管理器的等价
命令）确认已去重。不要把 `prepare:a2a-sdk` 加入业务项目的安装脚本；它只是仓库
开发辅助脚本。

### 发布策略

在官方尚未发布所需的 `@a2a-js/sdk/plugins` API 前，不要发布本适配包。官方
发布后：将 peer 与 dev 依赖更新为该版本，让构建/测试不再需要固定提交的准备
脚本，针对已发布包验证后再发布核心与适配包，并把上文内部安装说明替换为从
npm 注册表安装的说明。

### 本地开发准备

devDependency `openan-observability-sdk: file:..` 指向仓库根目录，因此请先构建
核心：`cd .. && npm install && npm run build`（生成
`openan-observability-sdk/dist`）。

`npm run prepare:a2a-sdk` 会检查
`node_modules/@a2a-js/sdk/dist/plugins`。如果不存在（例如刚执行
`npm install` 装到了已发布的 1.3.0），脚本会：

1. 把固定提交的官方仓库 fetch 到 `a2a/.cache/a2a-js`；
2. 在其中执行 `npm ci --ignore-scripts` 与 `npm run build`；
3. 打成 `a2a/.cache/a2a-js-sdk-e324a1c57ebe.tgz`；
4. 用 `npm install --no-save --no-package-lock` 把 tarball 安装到本包的
   `node_modules`。

`build`、`typecheck`、`test` 都会自动先运行该脚本；重复运行会复用已安装的
构建或缓存的 tarball。首次运行需要 `git` 和网络。脚本不会改写
`package.json` 或生成 lockfile，`.cache/` 已被 git 忽略。再次执行
`npm install --no-package-lock` 会用已发布的 1.3.0 覆盖本地构建，下一次
build/test 会自动恢复插件 API。

```sh
npm install --no-package-lock
npm run build
npm run typecheck
npm test
```

脚本根据自身位置解析路径，可在 `a2a/` 目录或仓库根目录（`npm --prefix a2a ...`）
执行。

## 用法

```ts
import { ObservabilitySdk } from "openan-observability-sdk";
import { createA2APlugin } from "openan-observability-sdk-a2a";
import { Client, ClientFactory, ClientFactoryOptions } from "@a2a-js/sdk/client";
import { DefaultRequestHandler } from "@a2a-js/sdk/server";

const sdk = ObservabilitySdk.start({ serviceName: "diagnosis-agent" });
const observe = sdk.observe();

// 只返回应用已知的业务属性；不要返回消息正文、凭据或无法低成本取得的值。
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

// 客户端：注册一次，之后通过该客户端的所有调用都会被记录。
const client = new Client(transport, agentCard, { plugins: [plugin] });
// 或通过工厂：
const factory = new ClientFactory(
  ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
    clientConfig: { plugins: [plugin] },
  }),
);

// 服务端：把同一个插件放进请求处理器选项（该版本 SDK 中 options 是构造函数
// 的最后一个参数）。
const handler = new DefaultRequestHandler(
  agentCard,
  taskStore,
  agentExecutor,
  undefined, undefined, undefined, undefined, undefined,
  { plugins: [plugin] },
);
```

`createA2APlugin(observe, options)` 返回 `A2APlugin`；
`new OpenanA2APlugin(observe, options)` 是同一个类。客户端与服务端使用绑定到
同一个 `observe` 的插件实例即可。每次调用的状态保存在以官方
`RequestOptions`（客户端）和 `ServerCallContext`（服务端）对象为 key 的
`WeakMap` 中，不使用全局状态，多个 client/handler 可共享或分别使用实例。

### 记录内容

| 操作 | 侧 | Span | Metric（仅客户端） |
| --- | --- | --- | --- |
| 所有支持的操作 | 客户端 | `<operation>`（CLIENT） | `gen_ai.client.operation.duration` |
| `SendStreamingMessage`、`SubscribeToTask` | 客户端 | 外加每个事件的 `<operation>-event` CLIENT 子 Span 与结束时的 `<operation>-end` CLIENT 子 Span | 外加 `gen_ai.agent.a2a.streaming.duration` |
| 除 `GetExtendedAgentCard` 外所有支持的操作 | 服务端 | `<operation>`（SERVER） | 无 |
| `SendStreamingMessage`、`SubscribeToTask` | 服务端 | 外加 `<operation>-event`、`<operation>-end` SERVER 子 Span | 无 |

- 客户端所有调用记录 `gen_ai.client.operation.duration`，流式调用额外记录
  `gen_ai.agent.a2a.streaming.duration`；维度只用 `operation.name` 和失败时的
  `error.type`，核心自动补充 `gen_ai.system=a2a`。服务端只记录 Span，与 Java
  适配器一致。
- 事件子 Span 与结束子 Span 以主 Span 为显式父级，kind 与主 Span 相同。
  结束子 Span 带 `operation.name` 与可选的 `error.type`。成功时主 Span 与结束
  子 Span 均为 OK；失败时均为 ERROR，`error.type` 取错误类名（非 Error 取
  `typeof`）。`Error` 实例会传给 `ObservationSpan.error(error)`（附带
  `exception` 事件），非 Error 只设置 ERROR 状态。服务端流在消费者拉取到
  最终 done 结果前停止时，即使官方 `after` 钩子不带错误，也按取消处理；
  见下文。
- 请求属性只包含协议标识：`task_id`、`context_id`、`message_id`、`role`、
  `parts.number`、`extensions`、`config_id`、`operation.name`。不读取、不记录
  消息正文、metadata、tenant。
- 流事件属性映射 `streaming-event`（`TaskStatusUpdateEvent`、
  `TaskArtifactUpdateEvent`、`Message`、`Task`、`TaskMessageUpdateEvent`、
  `StreamError`）、task/context/message 标识、`role`、`parts.number`、
  `task.status.state`（如 `working`、`input_required`）、`artifact.name`、
  `artifact.append`、`artifact.last_chunk`，只写入事件中实际存在的字段。
- CLIENT 事件子 Span 不继承主 Span 属性。SERVER 事件子 Span 先继承主 Span
  在 Java 适配器 COMMON 集合内、已被记录且核心目录允许的属性（`operation.name`、task/context/
  message 标识、`role`、`extensions`、`parts.number`、`config_id`、`request`、
  `response`、`error.type`、token 用量、`transport`、`protocol.version` 以及
  允许的 provider/agent 标识），再合并事件自身映射的属性，事件属性优先。
  `gen_ai.agent.name` 与 `gen_ai.response.model` 因核心目录中没有对应属性
  定义而省略。除 `extension.name` 外的扩展字段不会继承；额外提供给事件的
  provider 属性仍遵循事件白名单；已记录在主 Span 上的 provider 属性随上述
  继承集合带入。
- `src/mapping.ts` 镜像了核心 1.0.0 目录中 A2A 属性的允许集合；升级核心时需
  同步更新 `src/config/a2at.yaml` 与这些集合。

### W3C 与上下文

- **客户端**：复制 `request.options.serviceParameters`，用
  `TraceContextPropagation.inject(span.context, headers)` 把
  `traceparent`/`tracestate` 注入副本后写回；保留已有 header，不修改原
  serviceParameters 对象。注入的 header 会到达官方传输层以及每次 stream
  拉取。SDK 禁用或 Span 无效时不注入。
- **服务端**：仅从 `ServerCallContext.state.get("headers")`（官方默认 builder
  使用的 key）读取 `traceparent`、`tracestate`，标准化为小写 string map 后用
  `TraceContextPropagation.extract` 提取远端上下文，并在该上下文中通过
  `context.with` 创建 SERVER Span，使客户端 Span 成为父级。没有有效 trace
  header 时 extract 返回 `ROOT_CONTEXT`，SERVER Span 为根 Span，不继承无关的
  活跃上下文。认证头及其它 header 不读取、不记录。
- `aroundClientRequest` / `aroundHandlerRun` 在 `span.makeCurrent(...)` 内执行
  `next()`；主 Span 只在 `before`/`after` 创建和结束，不在 `around` 中创建。
  回调返回后调用方的 active context 恢复。
- 提前停止**客户端**流（消费者不再 `next()` 或调用 `return()`）时官方
  `after` 收到的是无错误结束：事件、结束与主 Span 仍会关闭并标记 OK，
  时长 Metric 也不带 `error.type`。提前停止**服务端**流、且消费者在拉取到
  最终 done 结果前停止时，按取消处理：已关闭的事件 Span 保持 OK，结束与
  主 Span 标记 ERROR，`error.type=CancellationException`，不附带 `exception`
  事件。抛错或传输层流失败按正常错误规则将结束与主 Span 标记 ERROR；
  服务端流完整拉取到 done 结果时为 OK。

### `attributeProvider`

```ts
attributeProvider?: (
  operation: string,
  request: unknown,
  side: "client" | "server",
) => Readonly<Record<string, unknown>> | undefined;
```

每次调用在主 Span 创建前调用一次，参数为操作名（`SendMessage` 等）、请求负载
与侧别。返回值合并进主 Span，并在核心目录允许时合并进 `-event` 子 Span
（`SendStreamingMessage-event` 只额外接受 `extension.name`）。冲突时协议基础
属性优先。`-end` 子 Span 不接收 provider 属性。SERVER 事件子 Span 还会继承
上述主 Span 已记录的协议/核心属性。

扩展属性只在核心允许处生效：`SendMessage`/`SendStreamingMessage` 主 Span 可带
`task-t`、`negotiation-t`、`notification-t`、`authorization-t` 之一及其白名单
字段，并须满足必填字段（如 `task-t` 必须带 `task.type`）；
`SendStreamingMessage-event` 只接受 `extension.name`。若返回值含未知属性、
该扩展不允许的字段、缺少必填字段、核心拒绝的值类型、非对象，或 provider 抛出
异常：记录 warning，丢弃整份 provider 结果，Span 保留协议基础属性，A2A 调用
不受影响。

### `responseObserver`

```ts
responseObserver?: (
  operation: string,
  request: unknown,
  response: unknown,
  span: ObservationSpan,
) => void;
```

在 Span 仍打开时调用，客户端与服务端都适用：

- 每个流事件：`operation = "<operation>-event"`，`response` 为事件，`span`
  为事件子 Span；
- 流结束：依次以 `<operation>-end`（结束子 Span）和 `<operation>`（主 Span）
  调用，`response` 为最后一个事件；
- 成功的 unary 调用：以主操作名调用，`request` 为原始请求负载，`response`
  为结果，`span` 为主 Span。失败的 unary 调用不会调用。

observer 运行时会将该 Span 设为 current，因此其中未显式指定 Span/上下文而记录的
日志和 Metric 会关联到该 Span。observer 可以往 Span 加属性，但**不得关闭**传入
的 Span（句柄由插件持有并负责关闭）。observer 抛出的异常会被捕获、记录 warning
并忽略，不影响 A2A 结果、流或错误传播。

### 透传与不支持的方法

- 官方全部 11 个方法均已映射：`SendMessage`、`SendStreamingMessage`、
  `GetTask`、`ListTasks`、`CancelTask`、`CreateTaskPushNotificationConfig`、
  `GetTaskPushNotificationConfig`、`ListTaskPushNotificationConfigs`、
  `DeleteTaskPushNotificationConfig`、`GetExtendedAgentCard`、
  `SubscribeToTask`。
- 未知方法透传给下一个钩子/处理器，不创建 Span 或状态。
- `GetExtendedAgentCard` 在核心目录中仅客户端可用；服务端直接透传、不产生
  Span。本包不观测 `SendPushNotification` 推送钩子。
- SDK 禁用（`observe.isEnabled() === false`）或创建出的 Span 无效时，不记录
  Span/Metric、不注入 header、不调用 observer，协议调用照常执行。

## 开发

```sh
cd a2a
npm install --no-package-lock
npm run build        # 按需下载/构建固定提交的官方 SDK，然后执行 tsc
npm run typecheck
npm test             # 构建后执行 node --test test/*.test.mjs
```

不提交 `package-lock.json`、`node_modules`、`dist`、`.cache`。测试使用真实的
官方 `Client`（自定义 fake `Transport`）与真实的
`DefaultRequestHandler`/`ServerCallContext`，配内存 OTel exporter。

## 许可证

Apache-2.0，见 `LICENSE` 与 `NOTICE`。
