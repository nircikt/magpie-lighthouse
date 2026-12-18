import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { __setHttpFetchForTest } from "../src/net.mjs"
import { __resetRateCache, PRICING_GROUP, PRICING_URL, parseRates, readRates } from "../src/pricing.mjs"
import { modelSpecs, providerModels, staticModels, canonicalModelId } from "../src/context.mjs"
import { mergeModels } from "../src/hooks/config.mjs"

afterEach(() => {
  __setHttpFetchForTest(null)
  __resetRateCache()
})
const catalog = (rows) => ({ data: [{ group: PRICING_GROUP, rows }] })

test("published numeric prices are accepted, hidden zeroes and missing prices stay unknown", () => {
  assert.deepEqual(parseRates(catalog([
    { model: "positive", priceRate: "0.31", showPriceRate: "1" },
    { model: "hidden", priceRate: "0", showPriceRate: "0" },
    { model: "explicit-zero", priceRate: "0", showPriceRate: "1" },
    ...["", null, undefined, "-1", "Infinity", "not-a-rate"].map((priceRate) => ({ model: "invalid", priceRate })),
  ])), { positive: 0.31, "explicit-zero": 0 })
  assert.deepEqual(parseRates(null), {})
  assert.deepEqual(parseRates({ data: [{ group: "other", rows: [{ model: "wrong", priceRate: 1 }] }] }), {})
})

test("models expose official reference rates without a Free name or a free flag", () => {
  const expected = [0.31, 0.06, 0.06, 0.77, 0.08, 0.77, 1.61, undefined, undefined]
  const specs = modelSpecs()
  assert.deepEqual(specs.map((spec) => spec.rate), expected)
  for (const spec of specs) {
    assert.doesNotMatch(spec.name, /free/i)
    assert.equal(canonicalModelId(`${spec.name} Free`), spec.id)
    assert.equal(staticModels()[spec.name].rate, spec.rate)
    assert.equal(providerModels()[spec.name].rate, spec.rate)
    assert.notEqual(providerModels()[spec.name].free, true)
  }
  assert.equal(providerModels({ "TokenHub/glm-5.3": 0.81 })["GLM-5.3"].rate, 0.81)
})

test("old Free entries migrate their names while preserving context and custom settings", () => {
  const result = mergeModels(staticModels(), {
    "GLM-5.3 Free": { id: "GLM-5.3 Free", name: "GLM-5.3 Free", limit: { context: 12345 }, options: { temperature: 0.5 } },
  })
  assert.equal(Object.keys(result).length, 9)
  assert.equal(result["GLM-5.3 Free"], undefined)
  assert.equal(result["GLM-5.3"].name, "GLM-5.3")
  assert.equal(result["GLM-5.3"].limit.context, 12345)
  assert.deepEqual(result["GLM-5.3"].options, { temperature: 0.5 })
})

test("prices refresh from the official selector and failures fall back to the verified snapshot", async () => {
  __resetRateCache()
  __setHttpFetchForTest(async (url, init) => {
    assert.equal(url, PRICING_URL)
    assert.deepEqual(JSON.parse(init.body), { app: "ai", groups: [PRICING_GROUP], options: { enableEnv: 1 } })
    assert.equal(init.headers.authorization, undefined)
    assert.equal(init.headers.cookie, undefined)
    return Response.json(catalog([{ model: "TokenHub/glm-5.3", priceRate: "0.81" }]))
  })
  assert.deepEqual((await readRates()).rates, { "TokenHub/glm-5.3": 0.81 })

  // TTL 内不再联网：即使 fetch 这时坏了，也返回上次成功的值
  __setHttpFetchForTest(async () => { throw new Error("offline") })
  assert.deepEqual((await readRates()).rates, { "TokenHub/glm-5.3": 0.81 })

  // 真正的失败（没有可回退的缓存）只返回空表，模型仍用源码里的快照倍率
  __resetRateCache()
  assert.deepEqual((await readRates()).rates, {})
  assert.equal(providerModels((await readRates()).rates)["GLM-5.3"].rate, 0.77)
})
