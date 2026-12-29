# Philia-App-AI

Philia 官方多模型智能体与跨插件能力编排应用端插件。基于 Node.js 24 原生 `node:sqlite` 与零原生编译依赖架构构建，支持跨插件结构化能力发现调用、存量插件零侵入沙箱回环捕获、四级作用域隔离记忆与 WebUI 可视化工作台联动。

## 核心特性

- **多协议模型网关与 KV-Cache 前缀稳定**：内置 OpenAI Chat Completions、OpenAI Responses、Google Gemini 与 Anthropic Messages 原生适配器，透传多轮工具调用推理签名（`thoughtSignature`、`thinking.signature`、`encrypted_content`、`reasoning_content`），内置 `finish_reason === "length"` 残缺工具参数拦截与双通道并发隔离。
- **跨插件能力编排与存量沙箱捕获**：基于 Philia 核心 `capability.*` 与 `sandbox.capture` 协议，既支持调用兄弟插件通过 `.tool()` 暴露的结构化能力，也支持对未改造存量插件执行零侵入回环面板捕获。
- **MCP 双传输网关与渐进式技能**：内置单例 `stdio` 子进程池（环境变量最小白名单净化与跨平台进程树回收）与 `Streamable HTTP` 客户端（支持 `HTTP 404` 会话过期单飞重连），配合 `SKILL.md` 渐进加载与 6 个冻结元工具避免上下文膨胀。
- **四级作用域隔离记忆与混合 RAG**：采用 `node:sqlite` WAL + `Intl.Segmenter("zh")` 中文预分词 FTS5 + 浮点向量余弦相似度 RRF 混合检索，严格隔离 `global_public`、`group:<id>`、`user_in_group:<g>:<u>` 与 `private:<u>` 四类作用域，内置提示词投毒隔离与群聊词汇多作者共识晋升。
- **双门控 RBAC 与人工确认（HITL）**：提供模型可见性预过滤与运行期确定性鉴权，高危或未授信外部上下文触发的副作用操作自动生成 SHA-256 参数锁定审批单，联动 Philia `Notice v2` 确认卡片与 `/approve` 命令。
- **无浏览器结构化卡片渲染与产物卸载**：大体积工具输出自动卸载至 `ArtifactStore`（`art_*` 分页读取），内置零外部浏览器依赖的 CJK 全角字宽对齐 Markdown SVG 卡片渲染器。

## 构建与校验

在 Philia 宿主工作区 `plugin/Philia-App-AI` 目录下执行：

```bash
pnpm install
pnpm --dir plugin/Philia-App-AI run build
pnpm --dir plugin/Philia-App-AI run export-schema
pnpm --dir plugin/Philia-App-AI test
```

## 开源许可

本项目采用 [LGPL-3.0](./LICENSE) 许可证发布。
