# Philia-App-AI

Philia 官方多模型智能体、结构化人格灵魂、记忆生命周期与跨插件能力编排应用端插件。基于 **Node.js >= 24** 原生 `node:sqlite` 与零原生编译依赖架构构建，无需外部向量库或 C++ 扩展即可开箱提供真实群友级社交存在感与多步工具编排能力。

## 核心架构与特性

- **结构化人格灵魂与 100% KV-Cache 前缀锁定 (`src/persona/*`)**
  - 结构化拆解身份设定、声线节奏、去客服腔禁用词表、语气标尺示例、免 `@` 唤醒别名与兴趣标签，遵循“**骨在神先**”准则（遇到报错排查、代码与严肃专业提问时自动收敛口癖，确保技术事实零折损）与群聊/私聊双语域分寸。
  - 内置 4 套官方人格模板（`builtin_default` Philia、`builtin_nightowl` 阿岚、`builtin_sarcasm_pal` 小陈、`builtin_librarian` 知微），支持 `group` / `user` / `global` 三级优先级绑定，确定性编译为恒定系统前缀以最大化多轮 KV-Cache 命中率。

- **自治记忆生命周期与滚动用户画像 (`src/storage/scoped-memory.ts`, `src/memory/*`)**
  - 基于 `node:sqlite` WAL + `Intl.Segmenter("zh")` 中文预分词 FTS5 + 向量余弦相似度 RRF 混合检索，融合时间衰减、重要度、可信度与作用域权重排序；零相关性命中时严格返回空集，杜绝无关记忆硬塞。
  - 支持 `slot_key` 单值事实覆盖（旧值自动转为 `superseded`）、TTL 自动过期、回合后 `auxiliary` 层异步静默提炼（含 `finishReason === "length"` 自动对半分批防截断重试）、服务端 `subjectUserId` 与 `sourceMessageId` 双重防伪造校验，以及增量合成 `<user_profile>` 用户画像。

- **好感度关系账本与机器人状态机 (`src/storage/relationship-store.ts`, `src/group/mood-engine.ts`)**
  - 维护 `0–100` 好感度（初始基线 `15.0`）、五阶段关系（`guarded` / `stranger` / `familiar` / `banter` / `close`，含 `±3` 迟滞防抖）、每日 `+15.0` / `-25.0` 涨跌上限、超 7 天闲置惰性回归基线，以及防提示词注入清洗的专属称呼与印象标签。
  - 内置社交电量（`socialBattery`）、昼夜作息节律与情绪状态机，通过动态回合 `<interaction_state>` 驱动语气分寸而绝不污染系统前缀缓存。

- **群聊五层社交触发与戳一戳引擎 (`src/group/trigger-engine.ts`, `src/app/poke.ts`)**
  - 基于 `OutboundMessageIdLru` 记录机器人出站消息 ID 并自观测回写群聊环形缓冲区，按 **P0 `@提及`** → **P1 引用回复机器人消息** → **P2 词边界安全的人格名/别名/前缀唤醒** → **P3 `(groupId, userId)` 45s/60s 活跃追问窗口** → **P4 上下文感知的潜伏旁听意愿门控**（支持 `strict_helper` / `natural_peer` / `lively_companion` 三档风格、`[NO_REPLY]` 静默逃生舱与实际投递后延迟扣减配额）分级调度。
  - 原生监听 `group_poke` / `user_poke` 通知事件，内置限流防刷，熟稔（`banter` / `close`）阶段支持自然反戳互动。

- **多人持久会话、IM 原生表达与主动服务 (`src/storage/session-store.ts`, `src/media/delivery.ts`, `src/group/recap-digest.ts`)**
  - SQLite 持久化多人会话历史（群聊自动标注 `[昵称 (ID) · HH:mm]` 与紧凑工具轨迹面包屑），按 Token 预算装窗并在后台执行基于版本号 CAS 的异步滚动摘要压缩。
  - 支持 `getMsg` + 环形缓冲区的引用文本与引用图片多模态回溯、合并转发（`forward`）与表情（`extend`）解析、自适应气泡分段延迟、日常短句去 Markdown 清洗、代码块安全的零往返 `[表情:标签]` 内联表情投递，以及无 PNG 头部哈希碰撞的高频群表情有机观察学习。
  - 内置有界群消息日志与 `#爬楼` / `/ai总结` 分片归并摘要（`builtin.group_recap`）、基于真实 `message_id` 原文子串与多人类作者核验的群黑话挖掘器（`GroupSlangMiner`），以及支持周期规则（`daily@HH:MM`、`weekly@1..7,HH:MM`、`interval:<sec>`）、数字保真校验人格化提醒与 `23:00–08:00` 免打扰时段的持久化提醒调度器。

- **推理模型防截断韧性、并行只读工具循环与多模态沙箱捕获 (`src/llm/*`, `src/runtime.ts`)**
  - 回合第 0 步前执行 `selectTurnTier` 智能锁定 `chat` / `agent` 分层路由，排除 HTTP `400` 误触发提供商冷却；支持多协议推理签名透传、代码块安全的 `<think>` 剥离与思考预算耗尽自动扩容重试（`4096` → `8192`）；连续只读工具调用通过 `Promise.allSettled` 并行批处理，写操作与高敏能力保持串行双门控 SHA-256 参数锁定审批。
  - 同时兼容兄弟插件 `capability.*` 结构化能力调用、存量游戏插件 `sandbox.capture` 多模态面板捕获（防 LFI + 视觉看图 + 原图直发）以及 MCP `stdio` / `Streamable HTTP` 双传输网关。

## 聊天内自助与管理指令

所有 `/ai*` 与 `#爬楼` 指令均实行零泄露路由拦截，绝不会误透传至大模型产生无关扣费；群聊场景下严格剔除 `private:*` 私聊记忆，默认折叠个人画像细节保护隐私：

| 指令 | 权限要求 | 功能说明 |
| :--- | :--- | :--- |
| `/ai帮助` | 全体成员 | 查看当前可用 AI 自助与管理指令速览 |
| `/ai状态` | 全体成员 | 查看当前会话绑定人格、模型分层路由、情绪电量与活跃记忆统计 |
| `/ai人格 [列表\|模板ID]` | 查看：全体；切换：群管/主人（私聊允许本人） | 查看生效人格详情，或切换本群/当前私聊绑定的人格预设 |
| `/ai画像` | 本人 | 查看当前作用域用户画像（群聊自动过滤私聊专属记忆，默认折叠隐私摘要） |
| `/ai忘掉 <关键词\|全部>` | 本人 | 按关键词精准删除或一键清空属于本人的记忆与画像档案 |
| `/ai好感 [称呼 <新称呼>]` | 本人 | 查看与机器人的关系阶段、好感度及印象标签，或自定义专属称呼 |
| `/ai总结 [条数]` / `#爬楼 [条数]` | 全体成员（仅群聊） | 对本群近期聊天记录执行分片归并话题与结论总结（支持 `20–300` 条） |
| `/ai重置` | 私聊：本人；群聊：群管/主人 | 清空当前会话上下文窗口与滚动摘要历史 |

## 构建与测试

在 Philia 宿主工作区 `plugin/Philia-App-AI` 目录下执行：

```bash
pnpm install
pnpm --dir plugin/Philia-App-AI run build
pnpm --dir plugin/Philia-App-AI run export-schema
pnpm --dir plugin/Philia-App-AI test
```

## 开源许可

本项目采用 [LGPL-3.0](./LICENSE) 许可证发布。
