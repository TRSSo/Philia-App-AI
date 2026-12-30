type Token =
  | { kind: "num"; value: number }
  | { kind: "id"; name: string }
  | { kind: "op"; op: "+" | "-" | "*" | "/" | "%" | "^" }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" }

const CONSTANTS: Record<string, number> = {
  pi: Math.PI,
  e: Math.E,
}

const FUNCTIONS: Record<string, (...args: number[]) => number> = {
  abs: x => Math.abs(x),
  sqrt: x => Math.sqrt(x),
  cbrt: x => Math.cbrt(x),
  floor: x => Math.floor(x),
  ceil: x => Math.ceil(x),
  round: x => Math.round(x),
  sin: x => Math.sin(x),
  cos: x => Math.cos(x),
  tan: x => Math.tan(x),
  ln: x => Math.log(x),
  log: (x, base) => (base !== undefined ? Math.log(x) / Math.log(base) : Math.log(x)),
  log10: x => Math.log10(x),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
  pow: (base, exp) => safePow(base, exp),
}

function safePow(base: number, exp: number): number {
  if (Math.abs(exp) > 1000 || (Math.abs(base) > 1e8 && Math.abs(exp) > 20)) {
    throw new Error("CALC_EXPONENT_OVERFLOW: 指数超出安全计算范围")
  }
  return base ** exp
}

function tokenizeMath(expr: string): Token[] {
  if (expr.length > 256) {
    throw new Error("CALC_EXPR_TOO_LONG: 表达式长度不能超过 256 字符")
  }
  const tokens: Token[] = []
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" })
      i++
      continue
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" })
      i++
      continue
    }
    if (ch === ",") {
      tokens.push({ kind: "comma" })
      i++
      continue
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "%" || ch === "^") {
      tokens.push({ kind: "op", op: ch })
      i++
      continue
    }
    const rest = expr.slice(i)
    const hexMatch = /^0[xX][0-9a-fA-F]+|^0[bB][01]+|^0[oO][0-7]+/.exec(rest)
    if (hexMatch) {
      const val = Number(hexMatch[0])
      if (!Number.isFinite(val)) throw new Error("CALC_INVALID_NUMBER")
      tokens.push({ kind: "num", value: val })
      i += hexMatch[0].length
      continue
    }
    const numMatch = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest)
    if (numMatch) {
      const val = Number(numMatch[0])
      if (!Number.isFinite(val)) throw new Error("CALC_INVALID_NUMBER")
      tokens.push({ kind: "num", value: val })
      i += numMatch[0].length
      continue
    }
    const idMatch = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(rest)
    if (idMatch) {
      tokens.push({ kind: "id", name: idMatch[0].toLowerCase() })
      i += idMatch[0].length
      continue
    }
    throw new Error(`CALC_UNEXPECTED_CHAR: 非法字符 '${ch}'`)
  }
  return tokens
}

export function evaluateSafeMathExpression(rawExpr: string): number {
  const tokens = tokenizeMath(rawExpr.trim())
  if (tokens.length === 0) throw new Error("CALC_EMPTY_EXPR")
  let pos = 0

  const peek = (): Token | undefined => tokens[pos]
  const consume = (): Token => tokens[pos++]

  const parseExpr = (depth: number): number => {
    if (depth > 32) throw new Error("CALC_MAX_DEPTH: 括号嵌套层级过深")
    let left = parseTerm(depth + 1)
    while (true) {
      const t = peek()
      if (t?.kind === "op" && (t.op === "+" || t.op === "-")) {
        consume()
        const right = parseTerm(depth + 1)
        left = t.op === "+" ? left + right : left - right
      } else {
        break
      }
    }
    return left
  }

  const parseTerm = (depth: number): number => {
    let left = parseUnary(depth + 1)
    while (true) {
      const t = peek()
      if (t?.kind === "op" && (t.op === "*" || t.op === "/" || t.op === "%")) {
        consume()
        const right = parseUnary(depth + 1)
        if ((t.op === "/" || t.op === "%") && right === 0) {
          throw new Error("CALC_DIV_ZERO: 除数不能为 0")
        }
        left = t.op === "*" ? left * right : t.op === "/" ? left / right : left % right
      } else {
        break
      }
    }
    return left
  }

  const parseUnary = (depth: number): number => {
    const t = peek()
    if (t?.kind === "op" && (t.op === "+" || t.op === "-")) {
      consume()
      const val = parseUnary(depth + 1)
      return t.op === "-" ? -val : val
    }
    return parsePower(depth + 1)
  }

  const parsePower = (depth: number): number => {
    const base = parsePrimary(depth + 1)
    const t = peek()
    if (t?.kind === "op" && t.op === "^") {
      consume()
      const exp = parseUnary(depth + 1)
      return safePow(base, exp)
    }
    return base
  }

  const parsePrimary = (depth: number): number => {
    const t = consume()
    if (!t) throw new Error("CALC_UNEXPECTED_EOF")
    if (t.kind === "num") return t.value
    if (t.kind === "lparen") {
      const val = parseExpr(depth + 1)
      const close = consume()
      if (close?.kind !== "rparen") throw new Error("CALC_UNCLOSED_PAREN")
      return val
    }
    if (t.kind === "id") {
      if (peek()?.kind === "lparen") {
        consume()
        const fn = FUNCTIONS[t.name]
        if (!fn) throw new Error(`CALC_UNKNOWN_FUNC: 不支持的函数 ${t.name}`)
        const args: number[] = []
        if (peek()?.kind !== "rparen") {
          args.push(parseExpr(depth + 1))
          while (peek()?.kind === "comma") {
            consume()
            args.push(parseExpr(depth + 1))
          }
        }
        if (consume()?.kind !== "rparen") throw new Error("CALC_UNCLOSED_FUNC")
        if (args.length === 0) throw new Error(`CALC_EMPTY_ARGS: 函数 ${t.name} 缺少参数`)
        return fn(...args)
      }
      if (t.name in CONSTANTS) return CONSTANTS[t.name]
      throw new Error(`CALC_UNKNOWN_IDENT: 未知常量 ${t.name}`)
    }
    throw new Error("CALC_SYNTAX_ERROR")
  }

  const result = parseExpr(0)
  if (pos !== tokens.length) {
    throw new Error("CALC_TRAILING_TOKENS: 表达式尾部存在多余符号")
  }
  if (!Number.isFinite(result)) {
    throw new Error("CALC_NON_FINITE: 计算结果溢出或非有限数值")
  }
  return result
}

export function executeTimeAndCalc(args: Record<string, unknown>): Record<string, unknown> {
  const op = String(args.operation ?? (args.expression ? "calc" : "now")).trim()

  if (op === "calc") {
    const expr = String(args.expression ?? "").trim()
    const value = evaluateSafeMathExpression(expr)
    return { ok: true, operation: "calc", expression: expr, result: value }
  }

  if (op === "radix") {
    const rawVal = String(args.value ?? "0")
      .trim()
      .replace(/^0[xXbBoO]/, "")
    if (!rawVal || rawVal.length > 128) throw new Error("RADIX_INVALID_VALUE")
    const fromBase = Math.max(2, Math.min(36, Math.trunc(Number(args.from_base ?? 10))))
    const toBase = Math.max(2, Math.min(36, Math.trunc(Number(args.to_base ?? 16))))
    const digits = "0123456789abcdefghijklmnopqrstuvwxyz"
    let acc = 0n
    const bigBase = BigInt(fromBase)
    for (const ch of rawVal.toLowerCase()) {
      const idx = digits.indexOf(ch)
      if (idx < 0 || idx >= fromBase) throw new Error(`RADIX_INVALID_DIGIT: '${ch}'`)
      acc = acc * bigBase + BigInt(idx)
    }
    return {
      ok: true,
      operation: "radix",
      fromBase,
      toBase,
      result: acc.toString(toBase),
    }
  }

  if (op === "date_diff") {
    const fromMs = Date.parse(String(args.from ?? ""))
    const toMs = Date.parse(String(args.to ?? ""))
    if (Number.isNaN(fromMs) || Number.isNaN(toMs)) {
      throw new Error("DATE_DIFF_INVALID_ISO: 请传入有效的 ISO 时间字符串")
    }
    const diffMs = toMs - fromMs
    return {
      ok: true,
      operation: "date_diff",
      diffMs,
      diffSeconds: Math.round(diffMs / 1000),
      diffMinutes: Number((diffMs / 60_000).toFixed(2)),
      diffHours: Number((diffMs / 3_600_000).toFixed(2)),
      diffDays: Number((diffMs / 86_400_000).toFixed(3)),
    }
  }

  const requestedTz = String(args.timezone ?? "Asia/Shanghai").trim() || "Asia/Shanghai"
  let timeZone = requestedTz
  try {
    new Intl.DateTimeFormat("zh-CN", { timeZone }).format(new Date())
  } catch {
    timeZone = "UTC"
  }
  const refDate = args.iso_time ? new Date(String(args.iso_time)) : new Date()
  const validDate = Number.isNaN(refDate.getTime()) ? new Date() : refDate
  const formatted = new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "long",
    hour12: false,
  }).format(validDate)

  return {
    ok: true,
    operation: "now",
    timeZone,
    iso: validDate.toISOString(),
    epochMs: validDate.getTime(),
    epochSeconds: Math.floor(validDate.getTime() / 1000),
    formatted,
  }
}
