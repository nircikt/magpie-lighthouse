import { httpFetch } from "./net.mjs"

export const PRICING_URL = "https://dnspod.cloud.tencent.com/ajax/rainbow?action=getRainbowConfig"
export const PRICING_GROUP = "orcaterm.内置模型"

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
  try {
    const response = await httpFetch(PRICING_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "ai", groups: [PRICING_GROUP], options: { enableEnv: 1 } }),
      signal: AbortSignal.timeout(5000),
      timeoutMs: 5000,
    })
    return response.ok ? parseRates(await response.json()) : {}
  } catch {
    return {}
  }
}
