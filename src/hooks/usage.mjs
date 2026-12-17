import { httpFetch } from "../net.mjs"
import { authHeaders, credentialOf } from "./loader.mjs"

export const QUOTA_URL = "https://lightai.cloud.tencent.com/quota/getQuota"

/** 成功读数缓存 60s、失败 5s（宿主会频繁刷新额度卡；不缓存等于每次都打上游）。 */
const SUCCESS_TTL_MS = 60_000
const FAILURE_TTL_MS = 5_000
const CACHE_CAP = 64
const CACHE_KEY = Symbol.for("magpie.lighthouse.usageCache")

function usageCache() {
  const g = globalThis
  if (!g[CACHE_KEY]) g[CACHE_KEY] = { entries: new Map(), inflight: new Map() }
  return g[CACHE_KEY]
}

/** 测试用：清空额度缓存（生产路径不需要调用）。 */
export function __resetUsageCache() {
  const cache = usageCache()
  cache.entries.clear()
  cache.inflight.clear()
}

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
  // limitTotal=0 表示厂商没给配额上限：此时 `used` 的百分比没有意义。
  // 绝不能填 0 —— 宿主把 used 当「已用百分比」，0 会被当成「一点没用」，
  // 甚至把耗尽账号排到队首。没有上限就省略 used/limit，只报实际用量。
  const hasLimit = quota.limitTotal > 0
  return {
    name: agent === "lighthouse" ? "Lighthouse 积分" : "OrcaTerm 月度积分（参考）",
    ...(hasLimit ? { used: (used / quota.limitTotal) * 100 } : {}),
    amount: used,
    ...(hasLimit ? { limit: quota.limitTotal } : {}),
    ...(hasLimit ? {} : { display: `未设上限 · 已用 ${Number(used.toFixed(4))} 积分` }),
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
    // 先认稳定的业务码；文案只作兜底（厂商改一个字不该让参考卡消失）
    const unmapped =
      Number(payload?.code) === 10070100 &&
      (!payload?.message || /未找到\s*agent\s*对应的业务|未找到.{0,8}业务/i.test(String(payload.message)))
    return { quota, unmapped }
  } catch {
    return { unavailable: true }
  }
}

export function usageHook() {
  return async (input) => {
    const cred = credentialOf(await resolveAuth(input))
    if (!cred) return { windows: [unknownUsage("未登录")] }

    const cache = usageCache()
    const now = Date.now()
    const cacheKey = cred.lane ?? cred.key
    const hit = cache.entries.get(cacheKey)
    if (hit && hit.until > now) return hit.value
    const pending = cache.inflight.get(cacheKey)
    if (pending) return pending

    const task = (async () => {
      const own = await readQuota(cred, "lighthouse")
      let value
      let fresh = false
      if (own.quota) {
        value = { windows: [own.quota] }
        fresh = true
      } else if (!own.unmapped) {
        // 读不到额度不是「登录失效」：标 kept，避免宿主把好账号清掉
        value = { windows: [unknownUsage("额度未知")], signIn: "kept" }
      } else {
        const reference = await readQuota(cred, "orcaterm")
        value = {
          windows: [unknownUsage("未公布独立额度"), ...(reference.quota ? [reference.quota] : [])],
        }
        fresh = true
      }
      const ttl = fresh ? SUCCESS_TTL_MS : FAILURE_TTL_MS
      cache.entries.set(cacheKey, { until: Date.now() + ttl, value })
      if (cache.entries.size > CACHE_CAP) {
        for (const [key, entry] of cache.entries) {
          if (entry.until <= Date.now() || cache.entries.size > CACHE_CAP) cache.entries.delete(key)
          if (cache.entries.size <= CACHE_CAP) break
        }
      }
      return value
    })().finally(() => cache.inflight.delete(cacheKey))

    cache.inflight.set(cacheKey, task)
    return task
  }
}
