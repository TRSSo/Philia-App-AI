import { CancelToken } from "../util.js"

export interface CoalescedTurnPayload<T = unknown> {
  key: string
  texts: string[]
  mergedText: string
  items: T[]
  token: CancelToken
}

interface PendingBucket<T> {
  texts: string[]
  items: T[]
  startedAt: number
  idleTimer?: ReturnType<typeof setTimeout>
  maxTimer?: ReturnType<typeof setTimeout>
  resolveList: Array<(res: CoalescedTurnPayload<T> | null) => void>
}

export class UserMessageDebouncer<T = unknown> {
  private pending = new Map<string, PendingBucket<T>>()
  private inFlight = new Map<string, CancelToken>()

  constructor(
    private opts: {
      idleMs: number
      maxWaitMs: number
    },
  ) {}

  updateTiming(opts: { idleMs: number; maxWaitMs: number }): void {
    this.opts = opts
  }

  preemptInFlight(key: string): boolean {
    const active = this.inFlight.get(key)
    if (active && !active.aborted) {
      active.cancel("preempted_by_followup")
      this.inFlight.delete(key)
      return true
    }
    return false
  }

  clearInFlight(key: string, token: CancelToken): void {
    if (this.inFlight.get(key) === token) {
      this.inFlight.delete(key)
    }
  }

  enqueue(key: string, text: string, item: T): Promise<CoalescedTurnPayload<T> | null> {
    this.preemptInFlight(key)

    if (this.opts.idleMs <= 0) {
      const token = new CancelToken()
      this.inFlight.set(key, token)
      return Promise.resolve({
        key,
        texts: [text],
        mergedText: text,
        items: [item],
        token,
      })
    }

    let bucket = this.pending.get(key)
    if (!bucket) {
      bucket = {
        texts: [],
        items: [],
        startedAt: Date.now(),
        resolveList: [],
      }
      this.pending.set(key, bucket)
      if (this.opts.maxWaitMs > 0) {
        bucket.maxTimer = setTimeout(() => this.flush(key), this.opts.maxWaitMs)
      }
    }

    bucket.texts.push(text)
    bucket.items.push(item)
    if (bucket.idleTimer) clearTimeout(bucket.idleTimer)
    bucket.idleTimer = setTimeout(() => this.flush(key), this.opts.idleMs)

    return new Promise(resolve => {
      bucket!.resolveList.push(resolve)
    })
  }

  private flush(key: string): void {
    const bucket = this.pending.get(key)
    if (!bucket) return
    this.pending.delete(key)
    if (bucket.idleTimer) clearTimeout(bucket.idleTimer)
    if (bucket.maxTimer) clearTimeout(bucket.maxTimer)

    const token = new CancelToken()
    this.inFlight.set(key, token)
    const payload: CoalescedTurnPayload<T> = {
      key,
      texts: bucket.texts,
      mergedText: bucket.texts.join("\n"),
      items: bucket.items,
      token,
    }

    const [leader, ...followers] = bucket.resolveList
    for (const f of followers) f(null)
    if (leader) leader(payload)
  }

  cancelByPrefix(prefix: string): number {
    let cancelled = 0
    for (const [k, b] of this.pending) {
      if (!k.startsWith(prefix)) continue
      if (b.idleTimer) clearTimeout(b.idleTimer)
      if (b.maxTimer) clearTimeout(b.maxTimer)
      for (const r of b.resolveList) r(null)
      this.pending.delete(k)
      cancelled++
    }
    for (const [k, t] of this.inFlight) {
      if (!k.startsWith(prefix)) continue
      t.cancel("group_muted")
      this.inFlight.delete(k)
      cancelled++
    }
    return cancelled
  }

  disposeAll(): void {
    for (const [k, b] of this.pending) {
      if (b.idleTimer) clearTimeout(b.idleTimer)
      if (b.maxTimer) clearTimeout(b.maxTimer)
      for (const r of b.resolveList) r(null)
      this.pending.delete(k)
    }
    for (const [k, t] of this.inFlight) {
      t.cancel("disposed")
      this.inFlight.delete(k)
    }
  }
}
