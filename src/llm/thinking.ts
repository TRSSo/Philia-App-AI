import crypto from "node:crypto"

const CODE_FENCE_OR_SPAN_RE = /```[\s\S]*?```|`[^`\n]+`/g
const COMPLETE_THINK_BLOCK_RE = /<(think|thinking)\b[^>]*>([\s\S]*?)<\/\1>/gi
const UNCLOSED_THINK_BLOCK_RE = /<(think|thinking)\b[^>]*>([\s\S]*)$/i

export function extractInlineThinking(rawText: string): {
  cleanText: string
  extractedThinking?: string
  hadUnclosedThink: boolean
} {
  if (!rawText) {
    return { cleanText: "", hadUnclosedThink: false }
  }

  const nonce = crypto.randomBytes(6).toString("hex")
  const protectedSpans: string[] = []
  const masked = rawText.replace(CODE_FENCE_OR_SPAN_RE, m => {
    const idx = protectedSpans.length
    protectedSpans.push(m)
    return `@@FENCE_${nonce}_${idx}@@`
  })

  const restoreRe = new RegExp(`@@FENCE_${nonce}_(\\d+)@@`, "g")
  const restore = (s: string): string =>
    s.replace(restoreRe, (_m, idxStr) => protectedSpans[Number(idxStr)] ?? "")

  const thoughts: string[] = []
  let working = masked.replace(COMPLETE_THINK_BLOCK_RE, (_full, _tag, inner) => {
    const restoredInner = restore(String(inner ?? "")).trim()
    if (restoredInner) thoughts.push(restoredInner)
    return ""
  })

  let hadUnclosedThink = false
  const unclosed = UNCLOSED_THINK_BLOCK_RE.exec(working)
  if (unclosed) {
    hadUnclosedThink = true
    const tailThought = restore(String(unclosed[2] ?? "")).trim()
    if (tailThought) thoughts.push(tailThought)
    working = working.slice(0, unclosed.index)
  }

  const cleanText = restore(working).trim()
  return {
    cleanText,
    ...(thoughts.length > 0 ? { extractedThinking: thoughts.join("\n\n") } : {}),
    hadUnclosedThink,
  }
}
