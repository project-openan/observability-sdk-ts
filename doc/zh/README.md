# TypeScript SDK 文档

[English](../en/README.md)

这些页面介绍 OpenAN 可观测性信号的 TypeScript SDK。安装与快速开始见 [英文 README](../../README.md) 或 [中文 README](../../README.zh-CN.md)。

首次接入建议按以下顺序阅读：

1. [开发指南](开发指南.md)：构建、测试、模块边界与维护方式。
2. [配置指南](配置指南.md)：显式选项、环境变量、优先级、默认值、Header、TLS、批处理/超时、直方图、实例标识、Exporter 更新与诊断。
3. [信号目录](信号目录.md)：覆盖范围、Trace/Metric/Log 名称、单位、`SignalNames`、扩展规则与 YAML 权威来源。
4. [API 参考](API参考.md)：公共 API、生命周期、上下文传播，以及 Java 到 TypeScript 的 API 映射。
5. [OTel 映射说明](OTel映射说明.md)：导出的 Span Kind 与名称、Metric 类型与单位、Log EventName、Resource、Instrumentation Scope `a2at.observability` 与 exemplar 限制。
6. [长周期任务与 Webhook](长周期任务与Webhook.md)：`TaskTraceContext` 的捕获/恢复与宿主职责。
7. [运维排障](运维排障.md)：flush/close/updateExporters、失败计数、诊断、超时与故障排查。
8. [业务指标视图](业务指标视图.md)：Workflow、A2A-T 与 Agent 执行维度的查询/看板口径示例；使用前核对数据来源与后端能力，文中标注 JavaScript Exemplar 限制。
9. [A2A 集成指南](A2A集成指南.md)：面向官方 A2A JavaScript SDK 的仓库内可选插件包；依赖现状、本地准备、注册方式、Span/Metric 映射、上下文传播与限制。

当前 OpenTelemetry JS Metrics SDK 不导出 exemplars。Java 的 Log4j2 Appender 不移植；仓库内面向官方 JavaScript SDK 的可选插件包见 [A2A 集成指南](A2A集成指南.md)。完整已知限制见 [API 参考](API参考.md#known-limitations)。
