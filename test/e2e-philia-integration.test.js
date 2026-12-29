import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import * as Socket from "philia/connect/socket"
import { makeLogger } from "philia/logger"
import { App, createPlugin } from "philia/plugin"
import TTYImpl from "philia/protocol/tty/impl.js"
import AIProject from "../lib/index.js"

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test("End-to-end Philia-App-AI over real TTYImpl orchestrates sibling capability.invoke + legacy sandbox.capture + Manager Socket v1 ai.* RPCs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-e2e-"))
  const ttySock = path.join(dir, "tty.sock")
  const mgrSock = path.join(dir, "ai-mgr.sock")

  let llmStep = 0
  const mockLlmServer = http.createServer((req, res) => {
    const chunks = []
    req.on("data", c => chunks.push(c))
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
      llmStep++
      res.writeHead(200, { "content-type": "application/json" })

      if (llmStep === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: { name: "discover_capabilities", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
          }),
        )
        return
      }

      if (llmStep === 2) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_2",
                      type: "function",
                      function: {
                        name: "invoke_capability",
                        arguments: JSON.stringify({
                          capability_id: "ops.cluster_status",
                          args: { region: "hn-changsha" },
                        }),
                      },
                    },
                    {
                      id: "call_3",
                      type: "function",
                      function: {
                        name: "invoke_capability",
                        arguments: JSON.stringify({
                          capability_id: "delegate:dlg_panel",
                          args: { command: "#面板 纳西妲" },
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        )
        return
      }

      const toolOutputs = (body.messages ?? [])
        .filter(m => m.role === "tool")
        .map(m => m.content)
        .join(" | ")
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: `综合回报：${toolOutputs.includes("hn-changsha") ? "集群在线" : "未知"}；${toolOutputs.includes("精通 980") ? "纳西妲精通 980" : "无面板"}`,
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 32, total_tokens: 152 },
        }),
      )
    })
  })
  await new Promise(resolve => mockLlmServer.listen(0, "127.0.0.1", resolve))
  const llmPort = mockLlmServer.address().port

  const impl = new TTYImpl(makeLogger("E2ETTY", "error"), {
    name: "Philia",
    type: "Socket",
    role: "Server",
    path: `unix://${ttySock}`,
  })
  impl.path = dir

  const opsPlugin = new createPlugin("ops-suite", "运维能力").tool(
    "ops.cluster_status",
    {
      title: "集群状态",
      description: "查询区域集群负载",
      parameters: {
        type: "object",
        properties: { region: { type: "string" } },
        required: ["region"],
      },
      sideEffects: "read_only",
    },
    async (_ctx, args) => ({ region: args.region, nodesOnline: 6 }),
  )
  const opsApp = new App.Project(
    {
      id: "01J00000000000000000000101",
      name: "Philia-App-Ops",
      logger: { level: "error" },
      command: { prefix: "/", split: " " },
      philia: {
        name: "Philia-App-Ops",
        type: "Socket",
        role: "Client",
        path: [`unix://${ttySock}`],
      },
      dataDir: path.join(dir, "ops-data"),
    },
    [],
  )
  opsApp.plugin.loaded = true
  opsApp.plugin.registry.set("ops-suite", {
    id: "ops-suite",
    key: "<mem>::ops-suite",
    plugin: { ...opsPlugin.plugin, logger: makeLogger("ops-suite", "error") },
    enabled: true,
    policy: { enabled: true },
  })
  opsApp.plugin.rebuildDispatchTables()

  const legacyGamePlugin = new createPlugin("game-panel", "游戏面板").command(
    /^#面板\s+(\S+)$/,
    async (ctx, match) => {
      await ctx.reply([{ type: "text", data: "正在拉取面板，请稍候..." }])
      await sleep(30)
      await ctx.reply([{ type: "text", data: `${match[1]} 精通 980 / 元素伤害 46.6%` }])
    },
  )
  const gameApp = new App.Project(
    {
      id: "01J00000000000000000000102",
      name: "Philia-App-Game",
      logger: { level: "error" },
      command: { prefix: "", split: " " },
      philia: {
        name: "Philia-App-Game",
        type: "Socket",
        role: "Client",
        path: [`unix://${ttySock}`],
      },
      dataDir: path.join(dir, "game-data"),
    },
    [],
  )
  gameApp.plugin.loaded = true
  gameApp.plugin.registry.set("game-panel", {
    id: "game-panel",
    key: "<mem>::game-panel",
    plugin: { ...legacyGamePlugin.plugin, logger: makeLogger("game-panel", "error") },
    enabled: true,
    policy: { enabled: true },
  })
  gameApp.plugin.rebuildDispatchTables()

  const aiProject = new AIProject({
    id: "01J00000000000000000000103",
    name: "Philia-App-AI",
    logger: { level: "error" },
    command: { prefix: "/", split: " " },
    philia: {
      name: "Philia-App-AI",
      type: "Socket",
      role: "Client",
      path: [`unix://${ttySock}`],
    },
    manager: {
      logger: { level: "error", max_lines: 100 },
      philia: {
        name: "Philia",
        type: "Socket",
        role: "Server",
        path: `unix://${mgrSock}`,
      },
    },
    dataDir: path.join(dir, "ai-data"),
    ai: {
      defaultPersonaName: "星枢",
      systemPrompt: "你是星枢智能协调助手。",
      groupTrigger: {
        defaultMode: "mention",
        debounceIdleMs: 0,
        debounceMaxWaitMs: 0,
        ambientMinGapSeconds: 60,
        ambientHourlyCap: 6,
        botLoopMaxExchangesPerMin: 3,
        artifactOffloadThresholdChars: 1600,
        allowLocalhostEndpoints: true,
      },
    },
  })

  const receivedTraces = []
  const mgrClient = new Socket.Client(
    makeLogger("E2EMgr", "error"),
    {
      receiveAiTrace: trace => {
        receivedTraces.push(trace)
        return { ok: true }
      },
    },
    { reconnect: false },
  )

  try {
    await impl.start()
    await opsApp.philia.start()
    await gameApp.philia.start()
    await aiProject.manager.start()
    await sleep(50)
    await opsApp.syncCapabilities()

    await mgrClient.connect(`unix://${mgrSock}`, 0)
    await mgrClient.request("ai.followTrace", { handle: "receiveAiTrace" })

    await mgrClient.request("ai.upsertProvider", {
      id: "local_mock",
      name: "LocalMock",
      protocol: "openai",
      baseUrl: `http://127.0.0.1:${llmPort}/v1`,
      apiKey: "sk-local",
      defaultModel: "mock-gpt",
      allowLocalhost: true,
    })
    await mgrClient.request("ai.saveRouting", {
      routing: {
        defaultProviderId: "local_mock",
        defaultModel: "mock-gpt",
      },
    })
    await mgrClient.request("ai.upsertDelegate", {
      id: "dlg_panel",
      domain: "game_panel",
      appKey: "Philia-App-Game",
      mode: "sandbox_capture",
      commandPrefix: "#面板",
      description: "查询角色练度面板",
      requiredRole: "member",
      enabled: true,
    })

    const peerCaps = await mgrClient.request("ai.discoverPeerCapabilities")
    const capIds = peerCaps.capabilities.map(c => c.id)
    assert.equal(capIds.includes("ops.cluster_status"), true)
    assert.equal(capIds.includes("ai.summarize_text"), true)

    const turnResult = await aiProject.runtime.executeChatTurn({
      scene: "group",
      groupId: "tty_group",
      userId: "u_player_1",
      userName: "旅行者",
      userRole: "member",
      userText: "帮我查一下长沙集群状态，顺便看下纳西妲面板",
    })

    assert.equal(turnResult.aborted, false)
    assert.match(turnResult.replyText, /集群在线/)
    assert.match(turnResult.replyText, /纳西妲精通 980/)

    await sleep(30)
    assert.ok(receivedTraces.length >= 4, "live trace events pushed over Manager Socket v1")
    assert.equal(
      receivedTraces.some(t => t.stage === "delegate"),
      true,
    )
  } finally {
    await mgrClient.close().catch(() => {})
    await aiProject.manager.stop().catch(() => {})
    await gameApp.stop().catch(() => {})
    await opsApp.stop().catch(() => {})
    await impl.philia.stop().catch(() => {})
    await new Promise(resolve => mockLlmServer.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
