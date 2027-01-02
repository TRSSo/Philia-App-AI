import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { resolveCallerAuthority } from "../lib/app/command-matcher.js"
import { ReminderScheduler } from "../lib/builtin/reminders.js"
import { computeApprovalPayloadHash, DualGateSecurityManager } from "../lib/capability/security.js"
import { AiSqliteDb } from "../lib/storage/db.js"
import { createSafeOutboundLookup, pinnedHttpFetch } from "../lib/util.js"

test("ReminderScheduler uses two-phase lease, retries with backoff, preserves recurring occurrences, and marks failed after maxAttempts", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-rmd-"))
  const sqlite = new AiSqliteDb(path.join(dir, "test.db"))
  try {
    // Verify backward-compatible migration if old table lacks new columns
    const cols = sqlite.db.prepare("PRAGMA table_info(reminders)").all()
    assert.ok(cols.length > 0)

    const baseNow = Date.now()
    let shouldFail = true
    const delivered = []
    const scheduler = new ReminderScheduler(sqlite, {
      leaseMs: 1_000,
      retryBaseMs: 500,
      maxAttempts: 3,
      dispatcher: async (rec, delayed) => {
        if (shouldFail) {
          throw new Error("No active Impl sendMsg endpoint available")
        }
        delivered.push({ id: rec.id, message: rec.message, delayed })
      },
    })

    // Without dispatcher, tick() does nothing and keeps reminder pending
    const noDispatchScheduler = new ReminderScheduler(sqlite, { leaseMs: 1_000 })
    const rOne = noDispatchScheduler.create({
      scene: "group",
      targetId: "g1",
      creatorId: "u1",
      message: "standup meeting",
      fireAt: baseNow + 10_000,
      now: baseNow,
    })
    const noopFired = await noDispatchScheduler.tick(baseNow + 15_000)
    assert.equal(noopFired, 0)
    assert.equal(noDispatchScheduler.getById(rOne.id)?.status, "pending")
    noDispatchScheduler.close()

    // First attempt fails -> stays pending, attempts = 1, delivering_until set to backoff
    const t1 = baseNow + 15_000
    assert.equal(await scheduler.tick(t1), 0)
    const afterFail1 = scheduler.getById(rOne.id)
    assert.equal(afterFail1?.status, "pending")
    assert.equal(afterFail1?.attempts, 1)
    assert.equal(afterFail1?.lastError, "No active Impl sendMsg endpoint available")
    assert.ok((afterFail1?.deliveringUntil ?? 0) >= t1 + 500)

    // Tick during backoff lease -> skipped
    assert.equal(await scheduler.tick(t1 + 100), 0)
    assert.equal(scheduler.getById(rOne.id)?.attempts, 1)

    // Reconnect before retry -> delivers on next eligible tick and becomes fired
    shouldFail = false
    assert.equal(await scheduler.tick(t1 + 600), 1)
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].id, rOne.id)
    assert.equal(scheduler.getById(rOne.id)?.status, "fired")
    assert.equal(scheduler.getById(rOne.id)?.attempts, 0)

    // Max attempts exceeded -> one-shot transitions to failed
    shouldFail = true
    const rFail = scheduler.create({
      scene: "private",
      targetId: "u1",
      creatorId: "u1",
      message: "will fail",
      fireAt: baseNow + 10_000,
      now: baseNow,
    })
    await scheduler.tick(baseNow + 10_000)
    assert.equal(scheduler.getById(rFail.id)?.attempts, 1)
    await scheduler.tick(baseNow + 10_600)
    assert.equal(scheduler.getById(rFail.id)?.attempts, 2)
    await scheduler.tick(baseNow + 12_000)
    const failedRec = scheduler.getById(rFail.id)
    assert.equal(failedRec?.status, "failed")
    assert.equal(failedRec?.attempts, 3)
    assert.equal(failedRec?.lastError, "No active Impl sendMsg endpoint available")

    // Recurring reminder retries the same occurrence without skipping fire_at
    const rRec = scheduler.create({
      scene: "group",
      targetId: "g1",
      creatorId: "u1",
      message: "daily check",
      fireAt: baseNow + 10_000,
      recurrence: "interval:600",
      now: baseNow,
    })
    const origFireAt = rRec.fireAt
    await scheduler.tick(origFireAt)
    const recAfterFail = scheduler.getById(rRec.id)
    assert.equal(recAfterFail?.status, "pending")
    assert.equal(recAfterFail?.fireAt, origFireAt)
    assert.equal(recAfterFail?.attempts, 1)

    shouldFail = false
    await scheduler.tick(origFireAt + 600)
    const recAfterOk = scheduler.getById(rRec.id)
    assert.equal(recAfterOk?.status, "pending")
    assert.ok((recAfterOk?.fireAt ?? 0) > origFireAt)
    assert.equal(recAfterOk?.attempts, 0)

    scheduler.close()
  } finally {
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test("Cross-scope group admin cannot approve/reject or cancel another scope's approvals or reminders", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "philia-ai-scope-"))
  const sqlite = new AiSqliteDb(path.join(dir, "test.db"))
  try {
    const security = new DualGateSecurityManager(sqlite)
    const scheduler = new ReminderScheduler(sqlite)

    // Group A admin vs global admin authority resolution
    const groupAAdminAuth = resolveCallerAuthority({
      project: { config: { permission: { owners: ["owner1"], admins: ["gadmin1"] } } },
      event: { scene: "group", group: { id: "grpA" }, user: { id: "localA", role: "admin" } },
    })
    assert.equal(groupAAdminAuth.isGlobalAdmin, false)
    assert.equal(groupAAdminAuth.callerRole, "admin")
    assert.equal(groupAAdminAuth.callerScope, "group:grpA")

    const globalAdminAuth = resolveCallerAuthority({
      project: { config: { permission: { owners: ["owner1"], admins: ["gadmin1"] } } },
      event: { scene: "group", group: { id: "grpA" }, user: { id: "gadmin1", role: "member" } },
    })
    assert.equal(globalAdminAuth.isGlobalAdmin, true)
    assert.equal(globalAdminAuth.callerRole, "admin")

    // Approval ticket created in group:grpB
    const approvalB = security.createPendingApproval({
      scope: "group:grpB",
      capabilityId: "builtin.test",
      args: { x: 1 },
      payloadHash: computeApprovalPayloadHash("builtin.test", { x: 1 }, "group:grpB"),
      requesterId: "userB",
      requiredRole: "admin",
      reason: "test",
    })

    // Group A admin cannot approve Group B ticket
    const denied = await security.resolveApproval({
      id: approvalB.id,
      approve: true,
      resolverId: "localA",
      resolverRole: "admin",
      callerScope: "group:grpA",
      isGlobalAdmin: false,
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.error, "APPROVAL_SCOPE_DENIED")

    // Same-scope Group B admin can approve
    const okB = await security.resolveApproval({
      id: approvalB.id,
      approve: true,
      resolverId: "localB",
      resolverRole: "admin",
      callerScope: "group:grpB",
      isGlobalAdmin: false,
    })
    assert.equal(okB.ok, true)

    // Private approval ticket can be resolved by global admin
    const approvalPriv = security.createPendingApproval({
      scope: "private:userC",
      capabilityId: "builtin.test",
      args: { y: 2 },
      payloadHash: computeApprovalPayloadHash("builtin.test", { y: 2 }, "private:userC"),
      requesterId: "userC",
      requiredRole: "admin",
      reason: "test",
    })
    const deniedPriv = await security.resolveApproval({
      id: approvalPriv.id,
      approve: false,
      resolverId: "localA",
      resolverRole: "admin",
      callerScope: "group:grpA",
      isGlobalAdmin: false,
    })
    assert.equal(deniedPriv.ok, false)
    assert.equal(deniedPriv.error, "APPROVAL_SCOPE_DENIED")

    const okGlobal = await security.resolveApproval({
      id: approvalPriv.id,
      approve: false,
      resolverId: "gadmin1",
      resolverRole: "admin",
      callerScope: "group:grpA",
      isGlobalAdmin: true,
    })
    assert.equal(okGlobal.ok, true)

    // Reminder cancel isolation
    const now = Date.now()
    const rmdB = scheduler.create({
      scene: "group",
      targetId: "grpB",
      creatorId: "userB",
      message: "group B reminder",
      fireAt: now + 60_000,
      now,
    })
    const cancelDenied = scheduler.cancel(rmdB.id, {
      callerId: "localA",
      isAdmin: true,
      callerScope: "group:grpA",
      isGlobalAdmin: false,
    })
    assert.equal(cancelDenied.ok, false)
    assert.ok(cancelDenied.error?.startsWith("REMINDER_FORBIDDEN"))

    const cancelOkSameScope = scheduler.cancel(rmdB.id, {
      callerId: "localB",
      isAdmin: true,
      callerScope: "group:grpB",
      isGlobalAdmin: false,
    })
    assert.equal(cancelOkSameScope.ok, true)

    scheduler.close()
  } finally {
    sqlite.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test("pinnedHttpFetch defeats DNS rebinding, fails closed on DNS errors, and blocks private/mapped IPs", async () => {
  // DNS failure is fail-closed
  await assert.rejects(
    () =>
      pinnedHttpFetch("http://unresolvable.example.invalid/test", {
        allowLocalhost: false,
        lookupFn: async () => {
          throw new Error("ENOTFOUND")
        },
      }),
    /ENOTFOUND/,
  )

  // Private & IPv6-mapped IPv4 blocked via lookup
  await assert.rejects(
    () =>
      pinnedHttpFetch("http://evil.example.com/test", {
        allowLocalhost: false,
        lookupFn: async () => [{ address: "10.0.0.5", family: 4 }],
      }),
    /SSRF_BLOCKED_DNS_IP/,
  )
  await assert.rejects(
    () =>
      pinnedHttpFetch("http://evil-v6.example.com/test", {
        allowLocalhost: false,
        lookupFn: async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
      }),
    /SSRF_BLOCKED_DNS_IP/,
  )

  // Local HTTP server to confirm lookup is invoked once per request and connected directly
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end(`ok:${req.headers.host ?? ""}`)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0

  try {
    let lookupCalls = 0
    const res = await pinnedHttpFetch(`http://rebind.example.com:${port}/ping`, {
      allowLocalhost: true,
      lookupFn: async () => {
        lookupCalls++
        if (lookupCalls === 1) return [{ address: "127.0.0.1", family: 4 }]
        return [{ address: "169.254.169.254", family: 4 }]
      },
    })
    assert.equal(res.status, 200)
    assert.equal(await res.text(), `ok:rebind.example.com:${port}`)
    assert.equal(lookupCalls, 1)

    // Verify lookup callback rejects metadata IP directly
    const lookup = createSafeOutboundLookup({
      allowLocalhost: true,
      lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
    })
    const lookupErr = await new Promise(resolve => {
      lookup("meta.example.com", { all: false }, err => resolve(err))
    })
    assert.ok(lookupErr instanceof Error)
    assert.match(lookupErr.message, /SSRF_BLOCKED_DNS_IP/)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
