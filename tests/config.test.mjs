// tests/config.test.mjs —— config 钩子与 mergeModels 语义（纯单元，不联网）
//
// 这里守的是一条踩过的坑：「用户在设置里改过的值优先，插件只补缺」。
// 早版本是整体覆盖，结果用户每改一次设置、插件重启就把他改的 limit/开关全冲掉，
// 看起来像「设置存不住」。所以每条合并规则都单独钉一个测试。

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import { configHook, mergeModels } from "../src/hooks/config.mjs"
import { discoverCandidates, modelsHook } from "../src/hooks/models.mjs"
import { staticModels } from "../src/context.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"

afterEach(() => __setHttpFetchForTest(null))

/**
 * 纯语义测试用的小默认表：名字故意取成 context 认不出的中性词，
 * 这样能确认 mergeModels 的行为不依赖具体模型名（未知值原样透传）。
 */
const DEFAULTS = {
  Alpha: {
    id: "Alpha",
    apiId: "wire-alpha",
    name: "Alpha",
    modalities: { input: ["text"], output: ["text"] },
    tool_call: false,
    limit: { context: 200_000, output: 8096 },
  },
  Beta: {
    id: "Beta",
    apiId: "wire-beta",
    name: "Beta",
    modalities: { input: ["text"], output: ["text"] },
    tool_call: false,
    limit: { context: 128_000, output: 8096 },
  },
}

test("mergeModels：用户字段优先，缺的字段用默认值补（不是整体覆盖）", () => {
  const merged = mergeModels(DEFAULTS, { Alpha: { limit: { context: 4096 } } })

  assert.deepEqual(merged.Alpha.limit, { context: 4096, output: 8096 })
  assert.equal(merged.Alpha.id, "wire-alpha", "id 就是上游 wire id")
  assert.equal(merged.Alpha.apiId, undefined, "apiId 已废弃，迁移后不再写")
  assert.equal(merged.Alpha.tool_call, false)
})

test("mergeModels：默认表里有、用户配置里没有的模型自动追加", () => {
  const merged = mergeModels(DEFAULTS, { Alpha: {} })

  assert.deepEqual(Object.keys(merged).sort(), ["Alpha", "Beta"])
  assert.equal(merged.Beta.id, "wire-beta")
  assert.equal(merged.Beta.apiId, undefined)
})

test("mergeModels：三元表达式之外，用户的 name 只要是真名就保留", () => {
  const merged = mergeModels(DEFAULTS, { Alpha: { name: "我的阿波" } })
  assert.equal(merged.Alpha.name, "我的阿波")
})

test("mergeModels：键带首尾空白也要归一（不 trim 会让模型表漂移）", () => {
  const merged = mergeModels(DEFAULTS, { "  Alpha  ": { limit: { context: 8 } } })

  assert.deepEqual(Object.keys(merged).sort(), ["Alpha", "Beta"])
  assert.equal(merged.Alpha.limit.context, 8)
})

test("mergeModels：旧数组下标按位置认回条目，字段仍用用户的", () => {
  const merged = mergeModels(DEFAULTS, [{ limit: { context: 999 } }, { limit: { context: 1234 } }])

  assert.equal(merged.Alpha.limit.context, 999)
  assert.equal(merged.Beta.limit.context, 1234)
  assert.equal(merged.Alpha.limit.output, 8096) // 默认值补回来
})

test("mergeModels：denylist 里的旧 id 被删除（这里只有 qwen3 一类）", () => {
  const merged = mergeModels(DEFAULTS, {
    qwen3: { name: "Qwen3" },
    "deepseek-reasoner": { name: "R1" },
    "kimi-latest": { name: "Kimi" },
    "hunyuan-turbos": { name: "TurboS" },
  })

  assert.deepEqual(Object.keys(merged).sort(), ["Alpha", "Beta"])
})

test("mergeModels：denylist 之外的未知条目原样保留，id/name 不改写", () => {
  const merged = mergeModels(DEFAULTS, {
    "my-custom": { name: "Custom", apiId: "my-custom-wire", limit: { context: 1000 } },
  })

  assert.deepEqual(merged["my-custom"].limit, { context: 1000 })
  assert.equal(merged["my-custom"].name, "Custom")
  assert.equal(merged["my-custom"].id, "my-custom-wire")
  assert.equal(merged["my-custom"].apiId, undefined)
  assert.equal(merged["my-custom"].tool_call, undefined) // 不凭空补字段
})

test("mergeModels：越界的纯数字下标没有名字可用 → 不保留（不能让它变成 model:\"9\"）", () => {
  const merged = mergeModels(DEFAULTS, { 9: { name: "9" } })
  assert.deepEqual(Object.keys(merged).sort(), ["Alpha", "Beta"])
})

test("mergeModels：真实表 —— 用 wire id / 别名当键都归一成展示名", () => {
  const defaults = staticModels()
  assert.equal(Object.keys(defaults).length, 9)

  const merged = mergeModels(defaults, {
    "TokenHub/glm-5.3": { limit: { context: 1234 } },
    glm: { limit: { output: 42 } },
  })

  assert.equal(Object.keys(merged).length, 9)
  assert.equal(merged["GLM-5.3"].limit.context, 1234)
  assert.equal(merged["GLM-5.3"].limit.output, 42)
  assert.equal(merged["GLM-5.3"].id, "TokenHub/glm-5.3")
  assert.equal(merged["GLM-5.3"].apiId, undefined)
  assert.equal(merged["TokenHub/glm-5.3"], undefined)
})

test("mergeModels：空 / 脏输入不炸（未登录时宿主会传 undefined）", () => {
  assert.equal(Object.keys(mergeModels(DEFAULTS, undefined)).length, 2)
  assert.equal(Object.keys(mergeModels(DEFAULTS, null)).length, 2)
  assert.equal(Object.keys(mergeModels(DEFAULTS, "nope")).length, 2)
  assert.deepEqual(mergeModels(DEFAULTS, { Alpha: null }), {
    ...mergeModels(DEFAULTS, {}),
  })
})

test("configHook：空 cfg 也能声明出 9 个模型（未登录时就看这张表）", async () => {
  const cfg = {}
  await configHook()(cfg)

  const provider = cfg.provider.lighthouse
  assert.equal(provider.name, "lighthouse")
  assert.equal(provider.api, "https://lightai.cloud.tencent.com/assistant")
  assert.equal(provider.npm, undefined)
  assert.equal(Object.keys(provider.models).length, 9)
  assert.ok(provider.models["GLM-5.3"])
  assert.equal(provider.models["GLM-5.3"].id, "TokenHub/glm-5.3")
  assert.equal(provider.models["GLM-5.3"].apiId, undefined)
})

test("configHook：已有配置只补缺，用户改过的名字与 limit 不被覆盖", async () => {
  const cfg = {
    provider: {
      lighthouse: {
        name: "我自己起的名字",
        models: { "GLM-5.3 Free": { limit: { context: 555 } } },
      },
    },
  }
  await configHook()(cfg)

  const provider = cfg.provider.lighthouse
  assert.equal(provider.name, "我自己起的名字")
  assert.equal(provider.api, "https://lightai.cloud.tencent.com/assistant")
  assert.equal(Object.keys(provider.models).length, 9)
  assert.equal(provider.models["GLM-5.3"].limit.context, 555)
  assert.equal(provider.models["GLM-5.3"].limit.output, 8096)
})

test("configHook：跑两遍是幂等的（不重复、不丢用户值）", async () => {
  const cfg = { provider: { lighthouse: { models: { "Hy3 Free": { limit: { context: 77 } } } } } }
  const hook = configHook()
  await hook(cfg)
  await hook(cfg)

  assert.equal(Object.keys(cfg.provider.lighthouse.models).length, 9)
  assert.equal(cfg.provider.lighthouse.models["Hy3"].limit.context, 77)
})

test("configHook：null / 非对象 cfg 不抛（钩子会被各种时机调用）", async () => {
  await configHook()(null)
  await configHook()(undefined)
  await configHook()("nope")
})

// models.mjs 没有单独的测试文件（本次只允许建三个），放在这里一起守：
// 「未登录时也能列出 9 个模型」是 SPEC 铁律 1。
test("modelsHook：未登录也返回 9 个模型，且是 Model 形状（toolcall 无下划线）", async () => {
  __setHttpFetchForTest(async () => Response.json({}))
  const models = await modelsHook()(async () => null)

  assert.equal(Object.keys(models).length, 9)
  const one = models["GLM-5.3"]
  assert.equal(one.api.id, "TokenHub/glm-5.3")
  assert.equal(one.capabilities.toolcall, false)
  assert.equal(one.tool_call, undefined)
  assert.equal(typeof one.capabilities.input, "object")
})

test("Rainbow 候选发现：只列未知模型，不自动入目录", () => {
  const rows = [
    { model: "TokenHub/glm-5.3", priceRate: "0.77" },
    { model: "TokenHub/new-model", priceRate: "0.5", showPriceRate: 1 },
    { model: "TokenHub/hidden", priceRate: "0", weight: 0 },
  ]
  const found = discoverCandidates(rows)
  assert.deepEqual(found.map((item) => item.id), ["TokenHub/new-model", "TokenHub/hidden"])
  assert.equal(found[1].hidden, true)
})
