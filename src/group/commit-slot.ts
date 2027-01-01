import type { CancelToken } from "../util.js"

export class GroupCommitSlot {
  private tails = new Map<string, Promise<void>>()

  async runExclusive<T>(
    groupKey: string,
    token: CancelToken | undefined,
    fn: () => Promise<T>,
  ): Promise<{ committed: boolean; value?: T }> {
    const prev = this.tails.get(groupKey) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const chained = prev.then(() => gate)
    this.tails.set(groupKey, chained)

    await prev
    try {
      if (token?.aborted) {
        return { committed: false }
      }
      const value = await fn()
      return { committed: true, value }
    } finally {
      release()
      if (this.tails.get(groupKey) === chained) {
        this.tails.delete(groupKey)
      }
    }
  }
}
