# Philia-App-AI

Philia 官方多模型智能体与跨插件能力编排应用端插件。基于 Node.js 24 原生 `node:sqlite` 与零原生编译依赖架构构建，开箱内置联网检索、网页深读、持久化定时提醒、时间与安全算术、表情包投递、生图与语音气泡合成能力，并支持跨插件结构化能力调用与存量游戏插件多模态面板捕获。

## 核心特性

- **多协议模型网关与多模态工具回流**：内置 OpenAI Chat Completions、OpenAI Responses、Google Gemini 与 Anthropic Messages 原生适配器，透传多轮工具调用推理签名（`thoughtSignature`、`thinking.signature`、`encrypted_content`、`reasoning_content`），支持工具返回图片自动按各家协议线格式回流视觉模型（非视觉模型 HTTP 400 自动无损降级纯文本重试，不触发冷却惩罚）。
- **开箱即用内置能力集（保持 6 元工具冻结前缀）**：默认在 `discover_capabilities` / `invoke_capability` 下内建 `builtin.web_search`（支持零密钥直连与 SearXNG / Tavily / Brave / Jina / Exa 多源切换）、`builtin.web_fetch`（512 KiB 流式硬限与零依赖 HTML 转 Markdown）、`builtin.time_and_calc`（零 `eval` 递归下降算术求值、时区与大整数进制转换）、`builtin.schedule_reminder`（SQLite 持久化与 32 位超大延迟防溢出调度）、`builtin.send_sticker` 与 `builtin.generate_image`。
- **存量插件多模态沙箱捕获与原图直发**：基于 Philia 核心 `capability.*` 与 `sandbox.capture` 协议，既支持调用兄弟插件通过 `.tool()` 暴露的结构化能力，也支持对 `Philia-App-Yunzai`、`philia-rs-app-gscore` 等未改造插件执行零侵入回环捕获——自动拦截不可信本地路径（防 LFI）、校验光栅魔数与尺寸上限，将面板原图同时送入视觉模型点评并随回复直发给用户。
- **跨协议 IM 安全卡片与原生语音气泡**：结构化表格自动输出为带全角对齐框线表回退与原生 Markdown 字段的消息段（同时将高清 SVG 卡片归档至 `ArtifactStore` 供 WebUI 查看，避免向 IM 媒体服务器误传裸 SVG），支持人格级 `/v1/audio/speech` TTS `{ type: "voice" }` 原生语音气泡合成与失败自动文本降级。
- **MCP 双传输网关与一键业务预设**：内置单例 `stdio` 子进程池（环境变量最小白名单净化与跨平台进程树回收）与 `Streamable HTTP` 客户端（支持 `HTTP 404` 会话过期单飞重连），内置一键预设快速启用游戏面板看图诊断、联网深读与定时提醒技能。
- **四级作用域隔离记忆与双门控 HITL 安全**：采用 `node:sqlite` WAL + `Intl.Segmenter("zh")` 中文预分词 FTS5 + 浮点向量余弦相似度 RRF 混合检索，严格隔离四类作用域并联动 SHA-256 参数锁定审批单与 Philia `Notice v2` 确认卡片。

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
