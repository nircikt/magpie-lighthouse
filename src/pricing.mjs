import { httpFetch } from "./net.mjs"

export const PRICING_URL = "https://dnspod.cloud.tencent.com/ajax/rainbow?action=getRainbowConfig"
export const PRICING_GROUP = "orcaterm.内置模型"

/** 倍率是公开配置：成功缓存 10 分钟，失败 60 秒后重试；失败保留上一次的值。 */
const SUCCESS_TTL_MS = 10 * 60_000
const FAILURE_TTL_MS = 60_000
const CACHE_KEY = Symbol.for("magpie.lighthouse.rateCache")

function rateCache() {
  const g = globalThis
  if (!g[CACHE_KEY]) g[CACHE_KEY] = { at: 0, ok: false, rates: {}, pending: null }
  return g[CACHE_KEY]
}

/** 测试用：清空倍率缓存。 */
export function __resetRateCache() {
  const cache = rateCache()
  cache.at = 0
  cache.ok = false
  cache.rates = {}
  cache.pending = null
}

/** 只读缓存快照（不联网）：模型列表先用它渲染，刷新在后台进行。 */
export function peekRates() {
  return rateCache().rates ?? {}
}

export function parseRates(payload) {
  const groups = Array.isArray(payload?.data) ? payload.data : []
  const rows = groups.find((group) => group.group === PRICING_GROUP)?.rows
  const rates = {}
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row.model !== "string" || row.priceRate == null || String(row.priceRate).trim() === "") continue
    const rate = Number(row.priceRate)
    if (!Number.isFinite(rate) || rate < 0 || (rate === 0 && Number(row.showPriceRate) !== 1)) continue
    rates[row.model] = rate
  }
  return rates
}

export async function readRates() {
  const cache = rateCache()
  const ttl = cache.ok ? SUCCESS_TTL_MS : FAILURE_TTL_MS
  if (cache.at && Date.now() - cache.at < ttl) return { rates: cache.rates, rows: [] }
  // 并发合并：GUI 打开多个面板不该同时打三次 Rainbow
  if (cache.pending) return cache.pending

  const pending = (async () => {
    try {
      const response = await httpFetch(PRICING_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app: "ai", groups: [PRICING_GROUP], options: { enableEnv: 1 } }),
        signal: AbortSignal.timeout(5000),
        timeoutMs: 5000,
      })
      if (response.ok) {
        const payload = await response.json()
        const next = parseRates(payload)
        // 空结果不覆盖上一次的好数据（上游偶尔返回空组）
        cache.rates = Object.keys(next).length ? next : cache.rates
        cache.ok = true
        const rows = Array.isArray(payload?.data)
          ? payload.data.find((group) => group.group === PRICING_GROUP)?.rows ?? []
          : []
        return { rates: cache.rates, rows }
      } else {
        cache.ok = false
      }
    } catch {
      // stale-on-error：保留上一次成功值，60 秒后再试
      cache.ok = false
    } finally {
      cache.at = Date.now()
      cache.pending = null
    }
    return { rates: cache.rates, rows: [] }
  })()

  cache.pending = pending
  return pending
}
