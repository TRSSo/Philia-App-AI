import { sanitizeOutboundText } from "../util.js"
import { type RenderedCardResult, renderMarkdownCardSvg } from "./card-renderer.js"

export type DeliveryMode = "plain_segments" | "rendered_card" | "forward_nodes" | "attachment"

export interface PlannedDelivery {
  mode: DeliveryMode
  segments?: Array<{ text: string; replyToMessageId?: string }>
  card?: RenderedCardResult & { summaryText: string }
  forwardNodes?: Array<{ title: string; content: string }>
  attachment?: { filename: string; mimeType: string; dataBase64: string }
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
  attachment?: { filename: string; mimeType: string; dataBase64: string }
}): PlannedDelivery {
  if (opts.attachment) {
    return {
      mode: "attachment",
      attachment: opts.attachment,
    }
  }

  const sanitized = sanitizeOutboundText(opts.text.trim())

  if (opts.preferCard || hasMarkdownTable(sanitized) || hasMultilineCodeBlock(sanitized, 6)) {
    const card = renderMarkdownCardSvg(sanitized, {
      title: opts.cardTitle || "结构化结果",
    })
    return {
      mode: "rendered_card",
      card: {
        ...card,
        summaryText: sanitized.slice(0, 160),
      },
    }
  }

  if (sanitized.length > 1200) {
    const chunks = splitNaturalSegments(sanitized, 8, 600)
    return {
      mode: "forward_nodes",
      forwardNodes: chunks.map((c, idx) => ({
        title: `消息分段 ${idx + 1}/${chunks.length}`,
        content: c,
      })),
    }
  }

  const segments = splitNaturalSegments(sanitized, 3, 320)
  return {
    mode: "plain_segments",
    segments: segments.map((seg, idx) => ({
      text: seg,
      ...(idx === 0 && opts.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
    })),
  }
}
