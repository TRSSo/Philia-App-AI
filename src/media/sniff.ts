export type RasterImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp"

export interface RasterImageInfo {
  mimeType: RasterImageMime
  width?: number
  height?: number
}

export function sniffRasterImageMime(buf: Uint8Array | Buffer): RasterImageMime | undefined {
  if (!buf || buf.byteLength < 12) return undefined
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png"
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg"
  }
  if (
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif"
  }
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp"
  }
  return undefined
}

export function inspectRasterImage(
  buf: Uint8Array | Buffer,
  opts: { maxDimension?: number; maxPixels?: number } = {},
): RasterImageInfo | undefined {
  const mimeType = sniffRasterImageMime(buf)
  if (!mimeType) return undefined
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)

  let width: number | undefined
  let height: number | undefined

  if (mimeType === "image/png" && b.byteLength >= 24) {
    width = b.readUInt32BE(16)
    height = b.readUInt32BE(20)
  } else if (mimeType === "image/gif" && b.byteLength >= 10) {
    width = b.readUInt16LE(6)
    height = b.readUInt16LE(8)
  } else if (mimeType === "image/jpeg") {
    let offset = 2
    while (offset + 9 < b.byteLength) {
      if (b[offset] !== 0xff) {
        offset++
        continue
      }
      const marker = b[offset + 1]
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2
        continue
      }
      const segLen = b.readUInt16BE(offset + 2)
      if (segLen < 2 || offset + 2 + segLen > b.byteLength) break
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        height = b.readUInt16BE(offset + 5)
        width = b.readUInt16BE(offset + 7)
        break
      }
      offset += 2 + segLen
    }
  }

  const maxDim = opts.maxDimension ?? 8000
  const maxPx = opts.maxPixels ?? 32_000_000
  if (width !== undefined && height !== undefined) {
    if (width <= 0 || height <= 0 || width > maxDim || height > maxDim || width * height > maxPx) {
      return undefined
    }
  }

  return { mimeType, width, height }
}

export function decodeWireBinary(raw: unknown, maxBytes = 8 * 1024 * 1024): Buffer | undefined {
  if (!raw) return undefined
  if (Buffer.isBuffer(raw)) {
    return raw.byteLength > 0 && raw.byteLength <= maxBytes ? raw : undefined
  }
  if (raw instanceof Uint8Array) {
    return raw.byteLength > 0 && raw.byteLength <= maxBytes
      ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
      : undefined
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (trimmed.startsWith("base64://")) {
      const b64 = trimmed.slice("base64://".length)
      if (b64.length === 0 || b64.length > Math.ceil(maxBytes * 1.4)) return undefined
      const out = Buffer.from(b64, "base64")
      return out.byteLength > 0 && out.byteLength <= maxBytes ? out : undefined
    }
    if (trimmed.startsWith("data:")) {
      const commaIdx = trimmed.indexOf(",")
      if (commaIdx < 5) return undefined
      const payload = trimmed.slice(commaIdx + 1)
      if (!payload || payload.length > Math.ceil(maxBytes * 1.4)) return undefined
      const out = Buffer.from(payload, "base64")
      return out.byteLength > 0 && out.byteLength <= maxBytes ? out : undefined
    }
    if (trimmed.length > 0 && trimmed.length <= Math.ceil(maxBytes * 1.4)) {
      const out = Buffer.from(trimmed, "base64")
      return out.byteLength > 0 && out.byteLength <= maxBytes ? out : undefined
    }
    return undefined
  }
  if (typeof raw === "object") {
    const obj = raw as { type?: unknown; data?: unknown }
    if (obj.type === "Buffer" && Array.isArray(obj.data)) {
      if (obj.data.length === 0 || obj.data.length > maxBytes) return undefined
      const bytes = new Uint8Array(obj.data.length)
      for (let i = 0; i < obj.data.length; i++) {
        const v = obj.data[i]
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 255) return undefined
        bytes[i] = v
      }
      return Buffer.from(bytes.buffer)
    }
  }
  return undefined
}
