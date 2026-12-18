// ⑥ provider.models —— 模型目录
//
// Lighthouse **没有**「列模型」的开放接口：模型表是客户端自己的常量
// （`TokenHub/*` / `Hunyuan3/*` 那 9 条），上游直连 `/v1/models` 一律 404。
// 模型与能力是静态注册表；官方 Rainbow 只提供动态倍率，不影响模型可用性。
//
// 三态降级里只有一条适用：
//   ③ 登录失效 → 401 + signIn: "expired"（由 loader 分流，这里不重复判）
// 「接口失败」「缺字段」两条不适用：没有接口可失败。
//
// ⚠ 返回的是 OpenCode `Model` 形状（`capabilities.input` 是**对象**、`toolcall` 无下划线），
//   跟 config 钩子里的静态表（`modalities` 是**数组**、`tool_call` 有下划线）**不是一套**。
//   写混不会报错，只会让能力静默为假。
//
// ⚠ 想加模型？先确认它在 SPEC §2 的表里 —— 没有命名空间前缀的 id 发上去只会得到
//   `LLM(x) is not loaded`。

import { canonicalModelId, modelSpecs, providerModels } from "../context.mjs"
import { peekRates, readRates } from "../pricing.mjs"

/** 官方选择器里出现、但不在我们静态表里的模型（只提示，不自动入目录）。 */
export function discoverCandidates(rows) {
  const known = new Set(modelSpecs().map((spec) => spec.id))
  const out = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(row?.model ?? "").trim()
    if (!id || known.has(canonicalModelId(id))) continue
    const rate = Number(row?.priceRate)
    out.push({
      id,
      rate: Number.isFinite(rate) && rate >= 0 ? rate : undefined,
      hidden: Number(row?.showPriceRate) === 0 || Number(row?.weight) === 0,
    })
  }
  return out
}

export function modelsHook() {
  return async (_getAuth) => {
    // 未登录也照常返回：provider 卡片的模型列表必须先有内容（铁律 1）。
    // getAuth 不参与目录读取；官方模型费率是公开配置，无需账号凭据。
    // 不在 models() 里 await 公开倍率：断网时 GUI 模型列表不该等满 5 秒。
    // 先返回缓存/静态快照，后台刷新下一次生效。
    const rates = peekRates()
    void readRates()
      .then((result) => {
        const candidates = discoverCandidates(result?.rows)
        if (candidates.length && process.env.LIGHTHOUSE_DEBUG_FILE) {
          // 只记候选，不自动路由：能力未验证的模型不能直接进目录
          console.error(`[lighthouse] rainbow candidates: ${JSON.stringify(candidates).slice(0, 800)}`)
        }
      })
      .catch(() => {})
    return providerModels(rates)
  }
}
