import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import {
  AiSqliteDb,
  ArtifactStore,
  MediaCache,
  planOutboundDelivery,
  renderMarkdownCardSvg,
} from "../lib/index.js"

test("MediaCache SHA-256 deduplicates attachments, ArtifactStore offloads & scope-checks slices, and CJK SVG card renderer prevents mass-mention leaks", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-media-"))
  const sqlite = new AiSqliteDb(dir)
  try {
    const cache = new MediaCache(sqlite, dir, { maxItemBytes: 1024 * 1024 })
    const rawPng = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")
    const entry1 = await cache.ingestSource(`data:image/png;base64,${rawPng.toString("base64")}`)
    const entry2 = cache.ingestBuffer(rawPng, "image/png")
    assert.equal(entry1.sha256, entry2.sha256)
    const att = cache.toAttachment(entry1.sha256)
    assert.equal(att?.mimeType, "image/png")
    assert.equal(Buffer.from(att.base64Data, "base64").equals(rawPng), true)

    const artifacts = new ArtifactStore(sqlite, dir)
    const hugeOutput = Array.from({ length: 120 }, (_, i) => `Line ${i}: container healthy`).join(
      "\n",
    )
    const offloaded = artifacts.offloadIfLarge({
      scope: "group:g_100",
      toolName: "ops.logs",
      output: hugeOutput,
      thresholdChars: 400,
    })
    assert.equal(offloaded.offloaded, true)
    assert.ok(offloaded.artifact)

    const deniedSlice = artifacts.readSlice({
      id: offloaded.artifact.id,
      allowedScopes: ["global_public", "group:g_other"],
    })
    assert.equal(deniedSlice.ok, false)
    assert.equal(deniedSlice.error, "ARTIFACT_SCOPE_DENIED")

    const allowedSlice = artifacts.readSlice({
      id: offloaded.artifact.id,
      allowedScopes: ["global_public", "group:g_100"],
      offset: 0,
      limit: 200,
    })
    assert.equal(allowedSlice.ok, true)
    assert.equal(allowedSlice.slice?.length, 200)
    assert.equal(allowedSlice.hasMore, true)

    const mdTable = [
      "## 节点状态对比",
      "",
      "| 节点 | 延迟 | 状态 |",
      "| --- | --- | --- |",
      "| 长沙边缘-01 | 12ms | 正常 |",
      "| 武汉核心-02 | 19ms | 正常 |",
    ].join("\n")
    const svgCard = renderMarkdownCardSvg(mdTable, { title: "集群巡检报告" })
    assert.match(svgCard.svg, /^<svg /)
    assert.match(svgCard.svg, /长沙边缘-01/)
    assert.ok(svgCard.height > 120)

    const cardPlan = planOutboundDelivery({ text: mdTable })
    assert.equal(cardPlan.mode, "rendered_card")
    assert.match(cardPlan.card?.svg ?? "", /^<svg /)

    const plainPlan = planOutboundDelivery({
      text: "收到通知 @everyone 请 @全体成员 查收 @here",
      replyToMessageId: "msg_42",
    })
    assert.equal(plainPlan.mode, "plain_segments")
    const joined = plainPlan.segments.map(s => s.text).join(" ")
    assert.equal(joined.includes("@everyone"), false)
    assert.equal(joined.includes("@全体成员"), false)
    assert.equal(plainPlan.segments[0].replyToMessageId, "msg_42")
  } finally {
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  }
})
