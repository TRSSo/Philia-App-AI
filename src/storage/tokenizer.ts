const zhSegmenter = new Intl.Segmenter("zh", { granularity: "word" })

const CJK_COMPOUND_RE = /^[\u3400-\u9fff]{3,}$/

export function tokenizeForFts(text: string): string {
  if (!text?.trim()) return ""
  const tokens: string[] = []
  for (const seg of zhSegmenter.segment(text.normalize("NFKC").toLowerCase())) {
    if (!seg.isWordLike) continue
    const clean = seg.segment.trim()
    if (!clean) continue
    tokens.push(clean)
    if (CJK_COMPOUND_RE.test(clean)) {
      const chars = [...clean]
      for (let i = 0; i + 1 < chars.length; i++) {
        tokens.push(chars[i] + chars[i + 1])
      }
    }
  }
  return tokens.join(" ")
}

export function buildSafeFtsMatchQuery(rawQuery: string): string {
  const tokenized = tokenizeForFts(rawQuery)
  if (!tokenized) return ""
  const parts = [...new Set(tokenized.split(/\s+/).filter(Boolean))].slice(0, 16)
  if (parts.length === 0) return ""
  return parts.map(p => `"${p.replace(/"/g, '""')}"`).join(" OR ")
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  return denom > 1e-9 ? dot / denom : 0
}

export function encodeFloat32Vector(vec: number[] | Float32Array): Uint8Array {
  const f32 = vec instanceof Float32Array ? vec : new Float32Array(vec)
  return new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)
}

export function decodeFloat32Vector(
  blob: Uint8Array | Buffer | null | undefined,
): Float32Array | null {
  if (!blob || blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}

export function fuseRankedResults(
  lists: Array<{ weight?: number; ids: string[] }>,
  k = 60,
): Array<{ id: string; score: number }> {
  const scores = new Map<string, number>()
  for (const list of lists) {
    const w = list.weight ?? 1.0
    for (let idx = 0; idx < list.ids.length; idx++) {
      const id = list.ids[idx]
      scores.set(id, (scores.get(id) ?? 0) + w / (k + idx + 1))
    }
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score)
}
