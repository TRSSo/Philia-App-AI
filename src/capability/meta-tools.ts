import { canonicalizeTools } from "../llm/prompt-assembler.js"
import type { ToolDefinition } from "../llm/types.js"

const RAW_META_TOOLS: ToolDefinition[] = [
  {
    name: "discover_capabilities",
    description:
      "按关键词或领域检索当前会话有权调用的跨插件能力（capability.*）、业务代理（delegate:*）与外部 MCP 工具（mcp:*）。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "可选检索关键词（留空列出所有当前角色可见能力）",
        },
        domain: {
          type: "string",
          description: "可选业务域过滤条件",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "invoke_capability",
    description:
      "执行已授权的能力工具、业务委派或 MCP 工具。高危或污染会话下的副作用调用将触发人工审批。",
    inputSchema: {
      type: "object",
      required: ["capability_id"],
      properties: {
        capability_id: {
          type: "string",
          description:
            "目标能力 ID（例如 peer capability id、delegate:<id> 或 mcp:<server>:<tool>）",
        },
        args: {
          type: "object",
          description: "传给目标能力的结构化参数对象",
        },
        approval_id: {
          type: "string",
          description: "可选已批准的审批单号（apr_*）",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "load_skill",
    description: "按需渐进加载指定技能（SKILL.md）的完整执行规程与允许工具列表。",
    inputSchema: {
      type: "object",
      required: ["skill_id"],
      properties: {
        skill_id: {
          type: "string",
          description: "技能 ID 或名称",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_artifact",
    description: "分页读取已落盘的工具大输出内容（art_*），仅允许读取当前会话所属作用域内的产物。",
    inputSchema: {
      type: "object",
      required: ["artifact_id"],
      properties: {
        artifact_id: {
          type: "string",
          description: "产物句柄 ID（art_*）",
        },
        offset: {
          type: "integer",
          description: "字符起始偏移量（默认 0）",
        },
        limit: {
          type: "integer",
          description: "单次读取字符数（64..4000，默认 1200）",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "save_scoped_memory",
    description: "将经过核实的用户偏好、事实或群组高频表达写入当前会话授权的隔离记忆作用域。",
    inputSchema: {
      type: "object",
      required: ["content"],
      properties: {
        content: {
          type: "string",
          description: "简明、可核实的记忆条目文本",
        },
        kind: {
          type: "string",
          enum: ["episodic", "preference", "fact", "slang"],
          description: "记忆类别",
        },
        target_scope: {
          type: "string",
          enum: ["self", "group", "global_public"],
          description: "目标范围（self 为用户级隔离，group 为当前群，global_public 仅限管理员）",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_knowledge",
    description: "混合检索知识库文档（FTS5 + 向量 RRF）以及当前会话可见作用域内的活跃记忆。",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "检索查询词",
        },
        limit: {
          type: "integer",
          description: "返回结果上限（1..15，默认 5）",
        },
      },
      additionalProperties: false,
    },
  },
]

export const FROZEN_META_TOOLS: ReadonlyArray<ToolDefinition> = Object.freeze(
  canonicalizeTools(RAW_META_TOOLS),
)
