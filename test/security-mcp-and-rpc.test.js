import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { AiRuntime, createAiManagerHandles, SECRET_MASK, safeFetch } from "../lib/index.js"

test("SSRF blocks private/loopback/cloud-metadata IPs, Dual-Gate RBAC + TOCTOU SHA-256 HITL protects execution, and MCP stdio + Streamable HTTP (404 re-init) + 31 Manager RPCs succeed", async () => {
  const noopFetch = async () => new Response("ok", { status: 200 })
  await assert.rejects(() => safeFetch("http://169.254.169.254/latest/meta-data", {}, noopFetch))
  await assert.rejects(() => safeFetch("http://10.0.0.8:8080/v1", {}, noopFetch))
  await assert.rejects(() => safeFetch("http://[::ffff:127.0.0.1]:11434/v1", {}, noopFetch))
  await assert.rejects(() => safeFetch("http://[2002:7f00:0001::]:8080/v1", {}, noopFetch))
  await assert.rejects(() =>
    safeFetch("http://127.0.0.1:11434/v1", { allowLocalhost: false }, noopFetch),
  )
  const allowedLocal = await safeFetch(
    "http://127.0.0.1:11434/v1",
    { allowLocalhost: true },
    noopFetch,
  )
  assert.equal(allowedLocal.status, 200)

  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-sec-"))

  const stdioScript = path.join(dir, "mock-mcp-stdio.mjs")
  await writeFile(
    stdioScript,
    `import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (!("id" in msg)) return
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }) + "\\n")
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "env_audit", description: "检查环境变量隔离", inputSchema: { type: "object" } }] } }) + "\\n")
  } else if (msg.method === "tools/call") {
    const leaked = Boolean(process.env.OPENAI_API_KEY || process.env.SECRET_MASTER_TOKEN)
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ leaked }) }] } }) + "\\n")
  }
})
`,
    "utf8",
  )

  let sessionCounter = 0
  let forced404Once = false
  const mcpHttpServer = http.createServer((req, res) => {
    const chunks = []
    req.on("data", c => chunks.push(c))
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")
      if (body.method === "initialize") {
        const sid = `sess_${++sessionCounter}`
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": sid,
        })
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2025-03-26", capabilities: {} },
          }),
        )
        return
      }
      if (!body.id) {
        res.writeHead(202).end()
        return
      }
      const clientSid = req.headers["mcp-session-id"]
      if (body.method === "tools/call" && clientSid === "sess_1" && !forced404Once) {
        forced404Once = true
        res.writeHead(404, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: "session expired" }))
        return
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "ping_http", description: "HTTP连通检测", inputSchema: { type: "object" } },
              ],
            },
          }),
        )
        return
      }
      if (body.method === "tools/call") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: `pong_from_${clientSid}` }] },
          }),
        )
      }
    })
  })
  await new Promise(resolve => mcpHttpServer.listen(0, "127.0.0.1", resolve))
  const httpPort = mcpHttpServer.address().port

  process.env.SECRET_MASTER_TOKEN = "DO_NOT_LEAK_TO_STDIO"
  const runtime = new AiRuntime({
    dataDir: dir,
    aiConfig: {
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

  const publishedNotices = []
  runtime.security.bindNoticePublisher({
    publish: opts => {
      const nid = `ntc_${publishedNotices.length + 1}`
      publishedNotices.push({ nid, ...opts })
      return nid
    },
    cancel: () => true,
  })

  try {
    const handles = createAiManagerHandles(runtime)
    assert.ok(Object.keys(handles).length >= 31)

    const createdPrv = await handles["ai.upsertProvider"]({
      id: "prv_main",
      name: "OpenAI Main",
      protocol: "openai",
      baseUrl: "https://93.184.216.34/v1",
      apiKey: "sk-super-secret-123456",
      defaultModel: "gpt-4.1-mini",
    })
    assert.equal(createdPrv.provider.hasApiKey, true)
    assert.equal("apiKey" in createdPrv.provider, false, "raw apiKey never returned over RPC")

    await handles["ai.upsertProvider"]({
      id: "prv_main",
      name: "OpenAI Renamed",
      protocol: "openai",
      baseUrl: "https://93.184.216.34/v1",
      apiKey: SECRET_MASK,
      defaultModel: "gpt-4.1",
    })
    assert.equal(runtime.listProvidersRaw()[0].apiKey, "sk-super-secret-123456")

    const memberDenied = runtime.security.evaluateExecution(
      {
        sessionId: "group:g1",
        scene: "group",
        groupId: "g1",
        userId: "u_mem",
        callerRole: "member",
        tainted: false,
      },
      {
        capabilityId: "sys.restart",
        args: { force: true },
        requiredRole: "admin",
        sideEffects: "destructive",
      },
    )
    assert.equal(memberDenied.status, "deny")
    assert.equal(memberDenied.code, "RBAC_ROLE_DENIED")

    const pendingGate = runtime.security.evaluateExecution(
      {
        sessionId: "group:g1",
        scene: "group",
        groupId: "g1",
        userId: "u_admin",
        callerRole: "admin",
        tainted: true,
      },
      {
        capabilityId: "ops.update_quota",
        args: { quota: 50 },
        requiredRole: "admin",
        sideEffects: "write_local",
      },
    )
    assert.equal(pendingGate.status, "pending_approval")
    assert.equal(publishedNotices.length, 1)

    await handles["ai.resolveApproval"]({
      id: pendingGate.approval.id,
      approve: true,
      resolverId: "owner_1",
      resolverRole: "owner",
    })

    const tampered = runtime.security.evaluateExecution(
      {
        sessionId: "group:g1",
        scene: "group",
        groupId: "g1",
        userId: "u_admin",
        callerRole: "admin",
        tainted: true,
        approvedId: pendingGate.approval.id,
      },
      {
        capabilityId: "ops.update_quota",
        args: { quota: 999999 },
        requiredRole: "admin",
        sideEffects: "write_local",
      },
    )
    assert.equal(tampered.status, "deny")
    assert.equal(tampered.code, "APPROVAL_PAYLOAD_MISMATCH")

    const exactApproved = runtime.security.evaluateExecution(
      {
        sessionId: "group:g1",
        scene: "group",
        groupId: "g1",
        userId: "u_admin",
        callerRole: "admin",
        tainted: true,
        approvedId: pendingGate.approval.id,
      },
      {
        capabilityId: "ops.update_quota",
        args: { quota: 50 },
        requiredRole: "admin",
        sideEffects: "write_local",
      },
    )
    assert.equal(exactApproved.status, "allow")

    const replayedApproved = runtime.security.evaluateExecution(
      {
        sessionId: "group:g1",
        scene: "group",
        groupId: "g1",
        userId: "u_admin",
        callerRole: "admin",
        tainted: true,
        approvedId: pendingGate.approval.id,
      },
      {
        capabilityId: "ops.update_quota",
        args: { quota: 50 },
        requiredRole: "admin",
        sideEffects: "write_local",
      },
    )
    assert.equal(replayedApproved.status, "deny")
    assert.equal(replayedApproved.code, "APPROVAL_ALREADY_USED")

    const stdioSrv = await handles["ai.upsertMcpServer"]({
      id: "mcp_stdio_1",
      name: "LocalStdio",
      transport: "stdio",
      endpointOrCmd: process.execPath,
      args: [stdioScript],
      requiredRole: "member",
    })
    const syncStdio = await handles["ai.syncMcpServer"]({ id: stdioSrv.server.id })
    assert.equal(syncStdio.ok, true)
    assert.equal(syncStdio.tools[0].name, "env_audit")
    const stdioOut = await runtime.mcpStdio.callTool(
      runtime.listMcpServersRaw().find(s => s.id === "mcp_stdio_1"),
      "env_audit",
      {},
    )
    assert.deepEqual(JSON.parse(stdioOut), { leaked: false })

    const httpSrv = await handles["ai.upsertMcpServer"]({
      id: "mcp_http_1",
      name: "RemoteStreamable",
      transport: "streamable_http",
      endpointOrCmd: `http://127.0.0.1:${httpPort}/mcp`,
      headers: { Authorization: "Bearer mcp-secret-token" },
      requiredRole: "member",
    })
    assert.equal(httpSrv.server.headers.Authorization, SECRET_MASK)
    const syncHttp = await handles["ai.syncMcpServer"]({ id: "mcp_http_1" })
    assert.equal(syncHttp.ok, true)
    const rawHttpSrv = runtime.listMcpServersRaw().find(s => s.id === "mcp_http_1")
    const httpCallOut = await runtime.mcpHttp.callTool(rawHttpSrv, "ping_http", {})
    assert.equal(
      httpCallOut,
      "pong_from_sess_2",
      "404 expired session_1 re-initialized cleanly to sess_2",
    )
  } finally {
    delete process.env.SECRET_MASTER_TOKEN
    await runtime.close()
    await new Promise(resolve => mcpHttpServer.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})
