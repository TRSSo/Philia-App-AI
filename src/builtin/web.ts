import { pinnedHttpFetch, stripTrailingSlashes, validateOutboundUrl } from "../util.js"

export type WebSearchProviderKind = "auto" | "searxng" | "tavily" | "brave" | "jina" | "exa"

export interface BuiltinWebSearchConfig {
  provider: WebSearchProviderKind
  endpointUrl?: string
  apiKey?: string
  maxResults: number
}

export interface WebSearchResultItem {
  title: string
  url: string
  snippet: string
  source: string
  publishedAt?: string
}

const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "spm",
])

const ALLOWED_TEXT_MIMES = [
  /^text\//i,
  /^application\/json\b/i,
  /^application\/xml\b/i,
  /^application\/xhtml\+xml\b/i,
  /^application\/rss\+xml\b/i,
  /^application\/atom\+xml\b/i,
]

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
}

export function decodeHtmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z0-9]+);/g, (full, ent: string) => {
    if (ent in NAMED_ENTITIES) return NAMED_ENTITIES[ent]
    if (ent.startsWith("#x") || ent.startsWith("#X")) {
      const code = Number.parseInt(ent.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    if (ent.startsWith("#")) {
      const code = Number.parseInt(ent.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full
    }
    return full
  })
}

export function canonicalizeSearchUrl(rawUrl: string): string | undefined {
  try {
    const u = new URL(rawUrl)
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined
    u.hash = ""
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || key.toLowerCase().startsWith("utm_")) {
        u.searchParams.delete(key)
      }
    }
    return u.toString()
  } catch {
    return undefined
  }
}

export function extractReadableMarkdown(
  rawHtml: string,
  baseUrl?: string,
): {
  title: string
  markdown: string
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml)
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ""))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200)
    : ""

  let working = rawHtml
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|svg|noscript|template|iframe|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, "")

  const codePlaceholders: string[] = []
  working = working.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const cleaned = decodeHtmlEntities(
      inner.replace(/<\/?code\b[^>]*>/gi, "").replace(/<[^>]+>/g, ""),
    )
    const idx = codePlaceholders.length
    codePlaceholders.push(`\n\`\`\`\n${cleaned.trim()}\n\`\`\`\n`)
    return `@@CODE_BLOCK_${idx}@@`
  })

  working = working
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
      const hashes = "#".repeat(Number(lvl))
      const txt = inner
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim()
      return txt ? `\n\n${hashes} ${txt}\n\n` : ""
    })
    .replace(
      /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_m, href: string, inner: string) => {
        const label = inner
          .replace(/<[^>]+>/g, "")
          .replace(/\s+/g, " ")
          .trim()
        if (!label) return ""
        try {
          const resolved = baseUrl ? new URL(href, baseUrl) : new URL(href)
          if (resolved.protocol === "http:" || resolved.protocol === "https:") {
            return `[${label}](${resolved.toString()})`
          }
        } catch {}
        return label
      },
    )
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const txt = inner.replace(/<[^>]+>/g, "").trim()
      return txt ? `\`${txt}\`` : ""
    })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, inner: string) => {
      const txt = inner.replace(/<[^>]+>/g, "").trim()
      return txt ? `**${txt}**` : ""
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi, (_m, inner: string) => {
      const cell = inner
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim()
      return `| ${cell} `
    })
    .replace(/<\/(p|div|section|article|blockquote|ul|ol|table)>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")

  working = decodeHtmlEntities(working)
  working = working
    .split("\n")
    .map(line => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")

  for (let i = 0; i < codePlaceholders.length; i++) {
    working = working.replace(`@@CODE_BLOCK_${i}@@`, codePlaceholders[i])
  }

  return {
    title,
    markdown: working.trim(),
  }
}

export async function fetchTextWithCap(
  rawUrl: string,
  opts: {
    maxBytes?: number
    timeoutMs?: number
    maxRedirects?: number
    allowLocalhost?: boolean
    resolveDns?: boolean
    headers?: Record<string, string>
    fetchImpl?: typeof fetch
  } = {},
): Promise<{
  finalUrl: string
  contentType: string
  text: string
  truncated: boolean
  byteLength: number
}> {
  const maxBytes = Math.max(4096, Math.min(2 * 1024 * 1024, opts.maxBytes ?? 524_288))
  const timeoutMs = Math.max(2000, Math.min(30_000, opts.timeoutMs ?? 12_000))
  const maxRedirects = Math.max(0, Math.min(5, opts.maxRedirects ?? 3))
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const usePinned =
    (!opts.fetchImpl || opts.fetchImpl === globalThis.fetch) && opts.resolveDns !== false
  const effectiveResolveDns =
    opts.resolveDns ?? (!opts.fetchImpl || opts.fetchImpl === globalThis.fetch)
  const deadline = Date.now() + timeoutMs

  let currentUrl = rawUrl
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingMs = Math.max(500, deadline - Date.now())
    const reqHeaders = {
      "user-agent":
        "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)",
      accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9",
      ...opts.headers,
    }
    const res = usePinned
      ? await pinnedHttpFetch(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(remainingMs),
          headers: reqHeaders,
          allowLocalhost: opts.allowLocalhost,
        })
      : await (async () => {
          await validateOutboundUrl(currentUrl, {
            allowLocalhost: opts.allowLocalhost,
            resolveDns: effectiveResolveDns,
          })
          return fetchFn(currentUrl, {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(remainingMs),
            headers: reqHeaders,
          })
        })()

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {})
      if (hop >= maxRedirects) {
        throw new Error(`WEB_FETCH_REDIRECT_LIMIT: 超过最大重定向跳数 (${maxRedirects})`)
      }
      const loc = res.headers.get("location")
      if (!loc) throw new Error("WEB_FETCH_REDIRECT_NO_LOCATION")
      currentUrl = new URL(loc, currentUrl).toString()
      continue
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`WEB_FETCH_HTTP_${res.status}`)
    }

    const contentType = (res.headers.get("content-type") ?? "text/plain").toLowerCase()
    if (!ALLOWED_TEXT_MIMES.some(re => re.test(contentType))) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`WEB_FETCH_UNSUPPORTED_CONTENT_TYPE: ${contentType}`)
    }

    if (!res.body) {
      return {
        finalUrl: currentUrl,
        contentType,
        text: "",
        truncated: false,
        byteLength: 0,
      }
    }

    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    let truncated = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        if (total + value.byteLength > maxBytes) {
          const sliceLen = maxBytes - total
          if (sliceLen > 0) chunks.push(value.subarray(0, sliceLen))
          total = maxBytes
          truncated = true
          await reader.cancel().catch(() => {})
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } finally {
      reader.releaseLock()
    }

    const merged = Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)))
    const charsetMatch = /charset=([a-zA-Z0-9_-]+)/i.exec(contentType)
    let charset = charsetMatch?.[1] ?? "utf-8"
    try {
      new TextDecoder(charset)
    } catch {
      charset = "utf-8"
    }
    const text = new TextDecoder(charset, { fatal: false }).decode(merged)
    return {
      finalUrl: currentUrl,
      contentType,
      text,
      truncated,
      byteLength: total,
    }
  }

  throw new Error("WEB_FETCH_REDIRECT_EXHAUSTED")
}

function parseDdgHtmlResults(html: string): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = []
  const blockRe =
    /<a[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]{0,1200}?(?:class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>)?/gi
  for (const m of html.matchAll(blockRe)) {
    let rawHref = decodeHtmlEntities(m[1] ?? "")
    const uddgMatch = /[?&]uddg=([^&]+)/.exec(rawHref)
    if (uddgMatch) {
      try {
        rawHref = decodeURIComponent(uddgMatch[1])
      } catch {}
    }
    const cleanUrl = canonicalizeSearchUrl(rawHref)
    if (!cleanUrl) continue
    const title = decodeHtmlEntities((m[2] ?? "").replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160)
    const snippet = decodeHtmlEntities((m[3] ?? "").replace(/<[^>]+>/g, ""))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 380)
    if (title) {
      results.push({ title, url: cleanUrl, snippet, source: "ddg-html" })
    }
  }
  return results
}

export async function runBuiltinWebSearch(
  query: string,
  cfg: BuiltinWebSearchConfig,
  opts: { allowLocalhost?: boolean; resolveDns?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<{
  provider: string
  fallbackUsed: boolean
  results: WebSearchResultItem[]
}> {
  const q = query.trim()
  if (!q) return { provider: cfg.provider, fallbackUsed: false, results: [] }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch
  const effectiveResolveDns =
    opts.resolveDns ?? (!opts.fetchImpl || opts.fetchImpl === globalThis.fetch)
  const maxResults = Math.max(1, Math.min(10, cfg.maxResults || 5))
  const commonHeaders = {
    "user-agent":
      "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)",
  }

  const dedupeAndCap = (items: WebSearchResultItem[]): WebSearchResultItem[] => {
    const seen = new Set<string>()
    const out: WebSearchResultItem[] = []
    for (const item of items) {
      const canonical = canonicalizeSearchUrl(item.url)
      if (!canonical || seen.has(canonical)) continue
      seen.add(canonical)
      out.push({
        title: item.title.replace(/\s+/g, " ").trim().slice(0, 160),
        url: canonical,
        snippet: item.snippet.replace(/\s+/g, " ").trim().slice(0, 400),
        source: item.source,
        ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
      })
      if (out.length >= maxResults) break
    }
    return out
  }

  if (cfg.provider === "searxng" && cfg.endpointUrl) {
    const base = stripTrailingSlashes(cfg.endpointUrl)
    const target = `${base}/search?q=${encodeURIComponent(q)}&format=json`
    await validateOutboundUrl(target, {
      allowLocalhost: opts.allowLocalhost,
      resolveDns: effectiveResolveDns,
    })
    const res = await fetchFn(target, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
      headers: {
        ...commonHeaders,
        accept: "application/json",
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
    })
    if (!res.ok) throw new Error(`SEARXNG_HTTP_${res.status}`)
    const ct = res.headers.get("content-type") ?? ""
    if (!ct.includes("application/json")) {
      throw new Error(
        "SEARXNG_JSON_DISABLED: 目标 SearXNG 实例未在 settings.yml 启用 json 输出格式",
      )
    }
    const json = (await res.json()) as { results?: Array<Record<string, any>> }
    const mapped: WebSearchResultItem[] = (json.results ?? []).map(r => ({
      title: String(r.title ?? ""),
      url: String(r.url ?? ""),
      snippet: String(r.content ?? r.snippet ?? ""),
      source: "searxng",
      publishedAt: r.publishedDate ? String(r.publishedDate) : undefined,
    }))
    return {
      provider: "searxng",
      fallbackUsed: false,
      results: dedupeAndCap(mapped),
    }
  }

  if (cfg.provider === "tavily" && cfg.apiKey) {
    const target = cfg.endpointUrl?.trim() || "https://api.tavily.com/search"
    await validateOutboundUrl(target, {
      allowLocalhost: opts.allowLocalhost,
      resolveDns: effectiveResolveDns,
    })
    const res = await fetchFn(target, {
      method: "POST",
      signal: AbortSignal.timeout(12_000),
      headers: {
        ...commonHeaders,
        "content-type": "application/json",
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        query: q,
        max_results: maxResults,
        search_depth: "basic",
      }),
    })
    if (!res.ok) throw new Error(`TAVILY_HTTP_${res.status}`)
    const json = (await res.json()) as { results?: Array<Record<string, any>> }
    const mapped: WebSearchResultItem[] = (json.results ?? []).map(r => ({
      title: String(r.title ?? ""),
      url: String(r.url ?? ""),
      snippet: String(r.content ?? ""),
      source: "tavily",
      publishedAt: r.published_date ? String(r.published_date) : undefined,
    }))
    return {
      provider: "tavily",
      fallbackUsed: false,
      results: dedupeAndCap(mapped),
    }
  }

  if (cfg.provider === "brave" && cfg.apiKey) {
    const base = cfg.endpointUrl?.trim() || "https://api.search.brave.com/res/v1/web/search"
    const target = `${base}?q=${encodeURIComponent(q)}&count=${maxResults}`
    await validateOutboundUrl(target, {
      allowLocalhost: opts.allowLocalhost,
      resolveDns: effectiveResolveDns,
    })
    const res = await fetchFn(target, {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
      headers: {
        ...commonHeaders,
        accept: "application/json",
        "x-subscription-token": cfg.apiKey,
      },
    })
    if (!res.ok) throw new Error(`BRAVE_HTTP_${res.status}`)
    const json = (await res.json()) as {
      web?: { results?: Array<Record<string, any>> }
    }
    const mapped: WebSearchResultItem[] = (json.web?.results ?? []).map(r => ({
      title: String(r.title ?? ""),
      url: String(r.url ?? ""),
      snippet: String(r.description ?? ""),
      source: "brave",
    }))
    return {
      provider: "brave",
      fallbackUsed: false,
      results: dedupeAndCap(mapped),
    }
  }

  if (cfg.provider === "jina") {
    const base = stripTrailingSlashes(cfg.endpointUrl?.trim() || "https://s.jina.ai")
    const target = `${base}/${encodeURIComponent(q)}`
    await validateOutboundUrl(target, {
      allowLocalhost: opts.allowLocalhost,
      resolveDns: effectiveResolveDns,
    })
    const res = await fetchFn(target, {
      method: "GET",
      signal: AbortSignal.timeout(12_000),
      headers: {
        ...commonHeaders,
        accept: "application/json",
        ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
      },
    })
    if (!res.ok) throw new Error(`JINA_HTTP_${res.status}`)
    const json = (await res.json()) as { data?: Array<Record<string, any>> }
    const mapped: WebSearchResultItem[] = (json.data ?? []).map(r => ({
      title: String(r.title ?? ""),
      url: String(r.url ?? ""),
      snippet: String(r.description ?? r.content ?? ""),
      source: "jina",
    }))
    return {
      provider: "jina",
      fallbackUsed: false,
      results: dedupeAndCap(mapped),
    }
  }

  if (cfg.provider === "exa" && cfg.apiKey) {
    const target = cfg.endpointUrl?.trim() || "https://api.exa.ai/search"
    await validateOutboundUrl(target, {
      allowLocalhost: opts.allowLocalhost,
      resolveDns: effectiveResolveDns,
    })
    const res = await fetchFn(target, {
      method: "POST",
      signal: AbortSignal.timeout(12_000),
      headers: {
        ...commonHeaders,
        "content-type": "application/json",
        "x-api-key": cfg.apiKey,
      },
      body: JSON.stringify({
        query: q,
        numResults: maxResults,
        type: "auto",
        contents: { highlights: true },
      }),
    })
    if (!res.ok) throw new Error(`EXA_HTTP_${res.status}`)
    const json = (await res.json()) as { results?: Array<Record<string, any>> }
    const mapped: WebSearchResultItem[] = (json.results ?? []).map(r => ({
      title: String(r.title ?? ""),
      url: String(r.url ?? ""),
      snippet: Array.isArray(r.highlights) ? r.highlights.join(" … ") : String(r.text ?? ""),
      source: "exa",
      publishedAt: r.publishedDate ? String(r.publishedDate) : undefined,
    }))
    return {
      provider: "exa",
      fallbackUsed: false,
      results: dedupeAndCap(mapped),
    }
  }

  // Zero-key default tier: DuckDuckGo HTML SERP -> MediaWiki OpenSearch JSON fallback
  try {
    const ddgUrl = cfg.endpointUrl?.trim() || "https://html.duckduckgo.com/html/"
    await validateOutboundUrl(ddgUrl, {
      allowLocalhost: opts.allowLocalhost,
      resolveDns: effectiveResolveDns,
    })
    const ddgRes = await fetchFn(ddgUrl, {
      method: "POST",
      signal: AbortSignal.timeout(8_000),
      headers: {
        ...commonHeaders,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `q=${encodeURIComponent(q)}`,
    })
    if (ddgRes.status === 200) {
      const html = await ddgRes.text()
      const parsed = dedupeAndCap(parseDdgHtmlResults(html))
      if (parsed.length > 0) {
        return { provider: "ddg-html", fallbackUsed: false, results: parsed }
      }
    }
  } catch {}

  const hasCjk = /[\u4e00-\u9fff]/.test(q)
  const wikiHost = hasCjk ? "https://zh.wikipedia.org" : "https://en.wikipedia.org"
  const wikiUrl = `${wikiHost}/w/api.php?action=opensearch&namespace=0&limit=${maxResults}&format=json&search=${encodeURIComponent(q)}`
  await validateOutboundUrl(wikiUrl, {
    allowLocalhost: opts.allowLocalhost,
    resolveDns: effectiveResolveDns,
  })
  const wikiRes = await fetchFn(wikiUrl, {
    method: "GET",
    signal: AbortSignal.timeout(8_000),
    headers: commonHeaders,
  })
  if (!wikiRes.ok) throw new Error(`MEDIAWIKI_HTTP_${wikiRes.status}`)
  const tuple = (await wikiRes.json()) as [string, string[], string[], string[]]
  const titles = Array.isArray(tuple[1]) ? tuple[1] : []
  const descs = Array.isArray(tuple[2]) ? tuple[2] : []
  const urls = Array.isArray(tuple[3]) ? tuple[3] : []
  const wikiItems: WebSearchResultItem[] = titles.map((t, idx) => ({
    title: String(t ?? ""),
    url: String(urls[idx] ?? ""),
    snippet: String(descs[idx] ?? ""),
    source: "mediawiki",
  }))
  return {
    provider: "mediawiki",
    fallbackUsed: true,
    results: dedupeAndCap(wikiItems),
  }
}
