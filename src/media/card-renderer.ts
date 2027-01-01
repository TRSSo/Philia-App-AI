import { escapeXmlText } from "../util.js"

export function visualCharWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp <= 0x7f) return 1
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    cp >= 0x1f000
  ) {
    return 2
  }
  return 1
}

export function visualStringWidth(str: string): number {
  let w = 0
  for (const ch of str) w += visualCharWidth(ch)
  return w
}

export function wrapVisualLines(line: string, maxCols: number): string[] {
  if (!line) return [""]
  const out: string[] = []
  let cur = ""
  let curCols = 0
  for (const ch of line) {
    const w = visualCharWidth(ch)
    if (curCols + w > maxCols && cur.length > 0) {
      out.push(cur)
      cur = ch
      curCols = w
    } else {
      cur += ch
      curCols += w
    }
  }
  if (cur.length > 0 || out.length === 0) out.push(cur)
  return out
}

interface RenderOp {
  y: number
  svg: string
}

export interface RenderedCardResult {
  svg: string
  width: number
  height: number
  dataUri: string
}

export function renderMarkdownCardSvg(
  markdown: string,
  opts: { title?: string; footer?: string; width?: number } = {},
): RenderedCardResult {
  const width = opts.width ?? 760
  const padX = 32
  const innerWidth = width - padX * 2
  const maxCols = Math.max(36, Math.floor(innerWidth / 9.2))
  const ops: RenderOp[] = []

  let cursorY = 36

  if (opts.title) {
    ops.push({
      y: cursorY,
      svg: `<text x="${padX}" y="${cursorY + 20}" font-size="20" font-weight="700" fill="#0f172a">${escapeXmlText(opts.title)}</text>`,
    })
    cursorY += 36
    ops.push({
      y: cursorY,
      svg: `<line x1="${padX}" y1="${cursorY}" x2="${width - padX}" y2="${cursorY}" stroke="#e2e8f0" stroke-width="1.5"/>`,
    })
    cursorY += 18
  }

  const rawLines = markdown.replace(/\r\n/g, "\n").split("\n")
  let i = 0
  while (i < rawLines.length) {
    const line = rawLines[i]

    if (line.trim().startsWith("```")) {
      const lang = line.trim().slice(3).trim()
      const codeLines: string[] = []
      i++
      while (i < rawLines.length && !rawLines[i].trim().startsWith("```")) {
        for (const wrapped of wrapVisualLines(rawLines[i], maxCols - 4)) {
          codeLines.push(wrapped)
        }
        i++
      }
      if (i < rawLines.length) i++
      const headerH = lang ? 24 : 10
      const lineH = 21
      const boxH = headerH + Math.max(1, codeLines.length) * lineH + 14
      const boxSvg: string[] = [
        `<rect x="${padX}" y="${cursorY}" width="${innerWidth}" height="${boxH}" rx="10" fill="#0f172a"/>`,
      ]
      if (lang) {
        boxSvg.push(
          `<text x="${padX + 14}" y="${cursorY + 17}" font-size="11" fill="#94a3b8" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(lang)}</text>`,
        )
      }
      codeLines.forEach((cl, idx) => {
        boxSvg.push(
          `<text x="${padX + 14}" y="${cursorY + headerH + 15 + idx * lineH}" font-size="13.5" fill="#f8fafc" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">${escapeXmlText(cl)}</text>`,
        )
      })
      ops.push({ y: cursorY, svg: boxSvg.join("\n") })
      cursorY += boxH + 14
      continue
    }

    if (
      line.includes("|") &&
      i + 1 < rawLines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(rawLines[i + 1])
    ) {
      const parseCells = (r: string) =>
        r
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map(c => c.trim())
      const headers = parseCells(line)
      const colCount = Math.max(1, headers.length)
      i += 2
      const rows: string[][] = []
      while (i < rawLines.length && rawLines[i].includes("|") && rawLines[i].trim() !== "") {
        rows.push(parseCells(rawLines[i]))
        i++
      }

      const colW = Math.floor(innerWidth / colCount)
      const rowH = 34
      const tableH = (rows.length + 1) * rowH
      const tbl: string[] = [
        `<rect x="${padX}" y="${cursorY}" width="${innerWidth}" height="${tableH}" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
        `<rect x="${padX}" y="${cursorY}" width="${innerWidth}" height="${rowH}" rx="8" fill="#f1f5f9"/>`,
      ]
      headers.forEach((h, cIdx) => {
        const maxCellCols = Math.max(6, Math.floor((colW - 18) / 9))
        const clipped = wrapVisualLines(h, maxCellCols)[0] ?? ""
        tbl.push(
          `<text x="${padX + cIdx * colW + 10}" y="${cursorY + 22}" font-size="13.5" font-weight="700" fill="#1e293b">${escapeXmlText(clipped)}</text>`,
        )
      })
      rows.forEach((r, rIdx) => {
        const ry = cursorY + (rIdx + 1) * rowH
        tbl.push(
          `<line x1="${padX}" y1="${ry}" x2="${padX + innerWidth}" y2="${ry}" stroke="#e2e8f0" stroke-width="1"/>`,
        )
        for (let cIdx = 0; cIdx < colCount; cIdx++) {
          const cell = r[cIdx] ?? ""
          const maxCellCols = Math.max(6, Math.floor((colW - 18) / 9))
          const clipped = wrapVisualLines(cell, maxCellCols)[0] ?? ""
          tbl.push(
            `<text x="${padX + cIdx * colW + 10}" y="${ry + 22}" font-size="13.5" fill="#334155">${escapeXmlText(clipped)}</text>`,
          )
        }
      })
      ops.push({ y: cursorY, svg: tbl.join("\n") })
      cursorY += tableH + 14
      continue
    }

    const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line.trim())
    if (headingMatch) {
      const level = headingMatch[1].length
      const fontSize = level === 1 ? 19 : level === 2 ? 17 : 15.5
      const wrapped = wrapVisualLines(headingMatch[2], Math.floor(maxCols * 0.88))
      for (const wl of wrapped) {
        ops.push({
          y: cursorY,
          svg: `<text x="${padX}" y="${cursorY + fontSize}" font-size="${fontSize}" font-weight="700" fill="#0f172a">${escapeXmlText(wl)}</text>`,
        })
        cursorY += fontSize + 10
      }
      cursorY += 4
      i++
      continue
    }

    if (line.trim() === "") {
      cursorY += 10
      i++
      continue
    }

    const cleanLine = line.replace(/\*\*([^*]+)\*\*/g, "$1")
    const wrapped = wrapVisualLines(cleanLine, maxCols)
    for (const wl of wrapped) {
      ops.push({
        y: cursorY,
        svg: `<text x="${padX}" y="${cursorY + 16}" font-size="14.5" fill="#1e293b">${escapeXmlText(wl)}</text>`,
      })
      cursorY += 23
    }
    i++
  }

  if (opts.footer) {
    cursorY += 8
    ops.push({
      y: cursorY,
      svg: `<text x="${padX}" y="${cursorY + 14}" font-size="11.5" fill="#64748b">${escapeXmlText(opts.footer)}</text>`,
    })
    cursorY += 22
  }

  const height = Math.max(120, cursorY + 24)
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `  <rect x="0" y="0" width="${width}" height="${height}" rx="18" fill="#f8fafc"/>`,
    `  <rect x="10" y="10" width="${width - 20}" height="${height - 20}" rx="14" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.5"/>`,
    `  <g font-family="Noto Sans CJK SC, PingFang SC, Microsoft YaHei, system-ui, -apple-system, sans-serif">`,
    ...ops.map(o => `    ${o.svg}`),
    `  </g>`,
    `</svg>`,
  ].join("\n")

  const dataUri = `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`
  return { svg, width, height, dataUri }
}
