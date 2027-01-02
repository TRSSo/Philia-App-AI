import type { API } from "philia/protocol/type"

export type RoleLevel = "member" | "admin" | "owner"
export type SideEffectLevel = API.CapabilitySideEffects

export function normalizeRole(raw?: string): RoleLevel {
  if (raw === "owner" || raw === "master") return "owner"
  if (raw === "admin") return "admin"
  return "member"
}

export function roleRank(role?: string): number {
  const r = normalizeRole(role)
  if (r === "owner") return 3
  if (r === "admin") return 2
  return 1
}

export interface DelegateRecord {
  id: string
  appKey: string
  domain: string
  description: string
  mode: "capability" | "sandbox_capture"
  commandTemplate?: string
  allowedCapabilities: string[]
  requiredRole: RoleLevel
  enabled: boolean
  timeoutMs: number
  forwardCapturedImages: boolean
  injectCapturedImagesToVision: boolean
  updatedAt: number
}

export interface McpServerRecord {
  id: string
  name: string
  transport: "stdio" | "streamable_http"
  endpointOrCmd: string
  args: string[]
  headers: Record<string, string>
  requiredRole: RoleLevel
  enabled: boolean
  lastStatus: string
  toolCount: number
  lastError?: string
  updatedAt: number
}

export interface McpToolItem {
  serverId: string
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface SkillRecord {
  id: string
  name: string
  description: string
  bodyMarkdown: string
  allowedTools: string[]
  minRole: RoleLevel
  enabled: boolean
  updatedAt: number
}

export interface ApprovalRecord {
  id: string
  noticeId?: string
  scope: string
  capabilityId: string
  argsJson: string
  payloadHash: string
  requesterId: string
  requiredRole: RoleLevel
  reason: string
  status: "pending" | "approved" | "rejected" | "expired" | "executed"
  createdAt: number
  expiresAt: number
  resolvedBy?: string
  resolvedAt?: number
}

export interface ExecutionSecurityContext {
  sessionId: string
  scene: "group" | "private"
  groupId?: string
  userId: string
  userName?: string
  callerRole: RoleLevel
  isGlobalAdmin?: boolean
  tainted: boolean
  enabledDelegates?: string[]
  enabledSkills?: string[]
  approvedId?: string
}
