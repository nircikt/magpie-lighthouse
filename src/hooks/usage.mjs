import { httpFetch } from "../net.mjs"
import { authHeaders, credentialOf } from "./loader.mjs"

export const QUOTA_URL = "https://lightai.cloud.tencent.com/quota/getQuota"

function quotaTime(value) {
  if (typeof value !== "string" || !value.trim()) return undefined
  const text = value.trim()
  const time = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(" ", "T")}+08:00` : text)
  return Number.isFinite(time) ? time : undefined
}

export function parseQuota(payload, agent) {
  if (payload?.error || ![0, 200].includes(Number(payload?.code))) return null
  const entries = Array.isArray(payload?.data) ? payload.data : payload?.data ? [payload.data] : []
  const quota = entries.find((entry) => Array.isArray(entry?.agentIds) && entry.agentIds.includes(agent))
  if (!quota) return null
  const values = [quota.limitTotal, quota.usedInput, quota.usedOutput]
  if (values.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) return null
  const used = quota.usedInput + quota.usedOutput
  const startsAt = quotaTime(quota.cycleStartTime)
  const end = quotaTime(quota.cycleEndTime)
  return {
    name: agent === "lighthouse" ? "Lighthouse 积分" : "OrcaTerm 月度积分（参考）",
    used: quota.limitTotal > 0 ? (used / quota.limitTotal) * 100 : 0,
    amount: used,
    limit: quota.limitTotal,
    unit: "积分",
    ...(startsAt === undefined ? {} : { startsAt }),
    ...(end === undefined ? {} : { resetsAt: end + 1000 }),
    ...(agent === "orcaterm" ? { aside: true } : {}),
  }
}

async function resolveAuth(input) {
  try {
    const auth = typeof input === "function" ? await input() : input
    return auth?.auth ?? auth?.creds ?? auth
  } catch {
    return null
  }
}

function unknownUsage(display) {
  return { name: "Lighthouse 积分", display, aside: true }
}

async function readQuota(cred, agent) {
  try {
    const response = await httpFetch(QUOTA_URL, {
      method: "POST",
      headers: { "content-type": "application/json", "x-product": "orcaterm", ...authHeaders(cred) },
      body: JSON.stringify({ agentId: [agent] }),
      signal: AbortSignal.timeout(10000),
      timeoutMs: 10000,
    })
    if (!response.ok) return { unavailable: true }
    const payload = await response.json()
    const quota = parseQuota(payload, agent)
    return { quota, unmapped: Number(payload?.code) === 10070100 && /未找到agent对应的业务/.test(payload?.message ?? "") }
  } catch {
    return { unavailable: true }
  }
}

export function usageHook() {
  return async (input) => {
    const cred = credentialOf(await resolveAuth(input))
    if (!cred) return { windows: [unknownUsage("未登录")] }
    const own = await readQuota(cred, "lighthouse")
    if (own.quota) return { windows: [own.quota] }
    if (!own.unmapped) return { windows: [unknownUsage("额度未知")] }
    const reference = await readQuota(cred, "orcaterm")
    return {
      windows: [unknownUsage("未公布独立额度"), ...(reference.quota ? [reference.quota] : [])],
    }
  }
}
