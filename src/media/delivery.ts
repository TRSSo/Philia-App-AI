import crypto from "node:crypto"
import { sanitizeOutboundText } from "../util.js"
import { type RenderedCardResult, renderMarkdownCardSvg } from "./card-renderer.js"

export type DeliveryMode = "plain_segments" | "rendered_card" | "forward_nodes" | "attachment"

export interface OutboundRasterAttachment {
  name: string
  mimeType: string
  base64Data: string
  summary?: string
  isReactionSticker?: boolean
}

export interface OutboundVoiceBubble {
  name: string
  base64Data: string
}

export interface PlannedDelivery {
  mode: DeliveryMode
  segments?: Array<{
    text: string
    markdown?: string
    replyToMessageId?: string
    delayBeforeMs?: number
  }>
  card?: RenderedCardResult & {
    summaryText: string
    fallbackBoxText: string
    rawMarkdown: string
    artifactId?: string
  }
  forwardNodes?: Array<{ title: string; content: string }>
  attachment?: { filename: string; mimeType: string; dataBase64: string }
  outboundImages?: OutboundRasterAttachment[]
  stickerTiming?: "before" | "after"
  voice?: OutboundVoiceBubble
}

const CODE_SPAN_OR_FENCE_RE = /```[\s\S]*?```|`[^`\n]+`/g
const INLINE_STICKER_RE =
  /\[(?:表情|表情包|sticker)\s*[:：]\s*([^\][\n]{1,24})\]|<sticker\s+tag=["']([^"'\n]{1,24})["']\s*\/?>/gi

export function extractInlineStickerTags(rawText: string): {
  cleanText: string
  stickerTags: string[]
} {
  if (!rawText) return { cleanText: "", stickerTags: [] }
  const nonce = crypto.randomBytes(6).toString("hex")
  const protectedBlocks: string[] = []
  const masked = rawText.replace(CODE_SPAN_OR_FENCE_RE, match => {
    const idx = protectedBlocks.length
    protectedBlocks.push(match)
    return `@@CODE_${nonce}_${idx}@@`
  })

  const stickerTags: string[] = []
  const stripped = masked.replace(INLINE_STICKER_RE, (_full, g1, g2) => {
    const tag = String(g1 ?? g2 ?? "").trim()
    if (tag && !stickerTags.includes(tag)) {
      stickerTags.push(tag)
    }
    return ""
  })

  const restoreRe = new RegExp(`@@CODE_${nonce}_(\\d+)@@`, "g")
  const restored = stripped.replace(restoreRe, (_m, idxStr) => {
    return protectedBlocks[Number(idxStr)] ?? ""
  })

  return {
    cleanText: restored.replace(/[ \t]+\n/g, "\n").trim(),
    stickerTags,
  }
}

export function cleanCasualImMarkdown(rawText: string): string {
  if (!rawText || rawText.length > 360) return rawText
  if (/```/.test(rawText) || hasMarkdownTable(rawText)) return rawText
  return rawText
    .replace(/^#{1,4}\s+/gm, "")
    .replace(/\*\*([^*\n]{1,48})\*\*/g, "$1")
    .trim()
}

export function computeBubblePacingMs(segmentText: string, index: number): number {
  if (index <= 0) return 0
  const base = 180 + Math.min(720, Math.round(segmentText.length * 9))
  return Math.max(180, Math.min(900, base))
}

function hasMarkdownTable(text: string): boolean {
  const lines = text.split("\n")
  for (let i = 0; i + 1 < lines.length; i++) {
    if (lines[i].includes("|") && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      return true
    }
  }
  return false
}

function hasMultilineCodeBlock(text: string, minLines = 6): boolean {
  const matches = text.match(/```[\s\S]*?```/g)
  if (!matches) return false
  return matches.some(block => block.split("\n").length >= minLines + 2)
}

function visualWidth(str: string): number {
  let w = 0
  for (const ch of str) {
    const code = ch.codePointAt(0) ?? 0
    w += code >= 0x2e80 ? 2 : 1
  }
  return w
}

function padVisual(str: string, targetWidth: number): string {
  const diff = Math.max(0, targetWidth - visualWidth(str))
  return str + " ".repeat(diff)
}

export function formatMarkdownForPlainIm(markdownText: string): string {
  const lines = markdownText.split("\n")
  const out: string[] = []
  let i = 0
  while (i < lines.length) {
    if (
      i + 1 < lines.length &&
      lines[i].includes("|") &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
    ) {
      const parseCells = (row: string) =>
        row
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map(c => c.replace(/\*\*/g, "").trim())
      const rows: string[][] = [parseCells(lines[i])]
      i += 2
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(parseCells(lines[i]))
        i++
      }
      const colCount = Math.max(...rows.map(r => r.length))
      const widths = Array.from({ length: colCount }, (_, colIdx) =>
        Math.min(28, Math.max(4, ...rows.map(r => visualWidth(r[colIdx] ?? "")))),
      )
      const topBorder = `┌${widths.map(w => "─".repeat(w + 2)).join("┬")}┐`
      const midBorder = `├${widths.map(w => "─".repeat(w + 2)).join("┼")}┤`
      const botBorder = `└${widths.map(w => "─".repeat(w + 2)).join("┴")}┘`
      out.push(topBorder)
      rows.forEach((r, rIdx) => {
        const formattedCells = widths.map((w, cIdx) => ` ${padVisual(r[cIdx] ?? "", w)} `)
        out.push(`│${formattedCells.join("│")}│`)
        if (rIdx === 0 && rows.length > 1) out.push(midBorder)
      })
      out.push(botBorder)
      continue
    }
    out.push(lines[i].replace(/^#{1,4}\s+/, "▍"))
    i++
  }
  return out.join("\n")
}

export function splitNaturalSegments(
  rawText: string,
  maxSegments = 3,
  maxSegmentChars = 260,
): string[] {
  const sanitized = sanitizeOutboundText(rawText.trim())
  if (!sanitized) return []
  if (sanitized.length <= maxSegmentChars) return [sanitized]

  const paragraphs = sanitized
    .split(/\n{2,}/)
    .map(p => p.trim())
    .filter(Boolean)

  const segments: string[] = []
  let current = ""
  for (const para of paragraphs) {
    if (!current) {
      current = para
      continue
    }
    if (current.length + 2 + para.length <= maxSegmentChars || segments.length >= maxSegments - 1) {
      current += `\n\n${para}`
    } else {
      segments.push(current)
      current = para
    }
  }
  if (current) segments.push(current)
  return segments
}

export function planOutboundDelivery(opts: {
  text: string
  replyToMessageId?: string
  cardTitle?: string
  preferCard?: boolean
  casualCleanMarkdown?: boolean
  stickerTiming?: "before" | "after"
  attachment?: { filename: string; mimeType: string; dataBase64: string }
  outboundImages?: OutboundRasterAttachment[]
  voice?: OutboundVoiceBubble
}): PlannedDelivery {
  const extraImages = opts.outboundImages?.length ? opts.outboundImages : undefined

  if (opts.attachment) {
    return {
      mode: "attachment",
      attachment: opts.attachment,
      ...(extraImages ? { outboundImages: extraImages } : {}),
    }
  }

  const rawSanitized = sanitizeOutboundText(opts.text.trim())

  if (opts.preferCard || hasMarkdownTable(rawSanitized) || hasMultilineCodeBlock(rawSanitized, 6)) {
    const card = renderMarkdownCardSvg(rawSanitized, {
      title: opts.cardTitle || "结构化结果",
    })
    return {
      mode: "rendered_card",
      card: {
        ...card,
        summaryText: rawSanitized.slice(0, 160),
        fallbackBoxText: formatMarkdownForPlainIm(rawSanitized),
        rawMarkdown: rawSanitized,
      },
      ...(extraImages ? { outboundImages: extraImages } : {}),
      ...(opts.stickerTiming ? { stickerTiming: opts.stickerTiming } : {}),
    }
  }

  if (rawSanitized.length > 1200) {
    const chunks = splitNaturalSegments(rawSanitized, 8, 600)
    return {
      mode: "forward_nodes",
      forwardNodes: chunks.map((c, idx) => ({
        title: `消息分段 ${idx + 1}/${chunks.length}`,
        content: c,
      })),
      ...(extraImages ? { outboundImages: extraImages } : {}),
      ...(opts.stickerTiming ? { stickerTiming: opts.stickerTiming } : {}),
    }
  }

  const normalized =
    opts.casualCleanMarkdown !== false ? cleanCasualImMarkdown(rawSanitized) : rawSanitized
  const segments = splitNaturalSegments(normalized, 3, 320)
  return {
    mode: "plain_segments",
    segments: segments.map((seg, idx) => ({
      text: seg,
      delayBeforeMs: computeBubblePacingMs(seg, idx),
      ...(idx === 0 && opts.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
    })),
    ...(extraImages ? { outboundImages: extraImages } : {}),
    ...(opts.stickerTiming ? { stickerTiming: opts.stickerTiming } : {}),
    ...(opts.voice ? { voice: opts.voice } : {}),
  }
}
