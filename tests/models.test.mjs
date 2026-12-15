// tests/models.test.mjs —— 模型表、常量、两种 models 形状
//
// 覆盖：
//   · SPEC §2 那 9 行（wire id / 展示名 / 思考 / 上下文）一个字段都不许偏
//   · canonicalModelId 吃：wire id、裸 id、展示名、厂商别名、带 provider 前缀的写法；
//     未知原样返回；空值落到 DEFAULT_MODEL
//   · displayModelId 反向；未知原样返回
//   · staticModels()（modalities 数组 + tool_call 下划线）与
//     providerModels()（capabilities.input 对象 + toolcall 无下划线）**形状不能混**
//   · 常量：CHAT_URL 带全参数、上限、裁剪阈值、限流间隔、工具桥映射
//   · ICON 是 data:image/png;base64 的合法 PNG，且 ≤1MB
//   · package.json 的 magpie 元数据与源码一致
//
// 全部纯单元，不联网。跑法：node --test tests/models.test.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import {
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  BASE_V1,
  CHAT_URL,
  CAPI_URL,
  OAUTH_BASE,
  OAUTH_ORIGIN,
  OAUTH_ISSUE_URL,
  ICON,
  DEFAULT_MODEL,
  MAX_TOKENS_CAP,
  CONTEXT_CHARS_LIMIT,
  TRIM_THRESHOLD_CHARS,
  TRIM_TARGET_CHARS,
  KEEP_RECENT_MESSAGES,
  MIN_REQUEST_INTERVAL_MS,
  TOOLS_BRIDGE,
  modelSpecs,
  canonicalModelId,
  displayModelId,
  staticModels,
  providerModels,
} from "../src/context.mjs"

const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))

/** SPEC §2 的表，逐行抄下来当对照（写错这里就等于把 SPEC 改了）。 */
const EXPECTED = [
  ["TokenHub/deepseek-v4-pro", "Deepseek-V4-Pro", true, 128000],
  ["TokenHub/deepseek-v4-flash", "DeepSeek-V4-Flash", false, 128000],
  ["TokenHub/deepseek-v4.1-flash", "DeepSeek-V4.1-Flash", false, 128000],
  ["TokenHub/glm-5.3", "GLM-5.3", true, 200000],
  ["TokenHub/glm-5.3-flash", "GLM-5.3-Flash", false, 200000],
  ["TokenHub/glm-5.2", "GLM-5.2", false, 200000],
  ["TokenHub/kimi-k3", "Kimi-K3", false, 256000],
  ["Hunyuan3/hy3", "Hy3", true, 256000],
  ["Hunyuan3/hy4-preview", "Hy4-preview", true, 256000],
]

test("模型表 = SPEC §2 的 9 行，一字不差", () => {
  const specs = modelSpecs()
  assert.equal(specs.length, 9, "只有 9 个模型可对外暴露")
  assert.deepEqual(
    specs.map((s) => [s.id, s.name, s.thinking, s.context]),
    EXPECTED,
  )
  for (const spec of specs) {
    assert.ok(Array.isArray(spec.aliases) && spec.aliases.length > 0, `${spec.id} 必须有别名`)
    assert.ok(spec.id.includes("/"), `${spec.id} 必须带命名空间前缀，否则上游回 LLM(x) is not loaded`)
  }
})

test("modelSpecs() 返回快照：改返回值不影响真表", () => {
  const a = modelSpecs()
  a[0].name = "tampered"
  a[0].aliases.push("tampered-alias")
  const b = modelSpecs()
  assert.equal(b[0].name, "Deepseek-V4-Pro")
  assert.equal(canonicalModelId("tampered-alias"), "tampered-alias", "别名表不能被调用方污染")
})

test("常量：对话 URL 必须带全参数（csrfCode 空值也要带）", () => {
  assert.equal(PROVIDER, "lighthouse")
  assert.equal(
    CHAT_URL,
    "https://lightai.cloud.tencent.com/assistant/chat?name=lighthouse&mode=0&csrfCode=&sseresume=true",
  )
  assert.ok(CHAT_URL.includes("csrfCode="), "csrfCode 即使是空值也要带")
  assert.ok(CHAT_URL.includes("sseresume=true"), "sseresume 影响服务端会话恢复")
  assert.equal(BASE_V1, "https://lightai.cloud.tencent.com/assistant")
  assert.equal(CAPI_URL, "https://api.orcaterm.cloud.tencent.com/cgi/api")
  assert.equal(OAUTH_BASE, "https://orcaterm.com")
  assert.equal(OAUTH_ORIGIN, "https://orcaterm.com")
  assert.equal(OAUTH_ISSUE_URL, "https://orcaterm.com/cgi/api?action=OAuthIssueAccessToken")
  assert.equal(SDK, undefined, "magpie 内置 OpenAI SDK：留空")
  assert.equal(DEFAULT_MODEL, "TokenHub/deepseek-v4-flash")
  assert.equal(MAX_TOKENS_CAP, 8096)
  assert.equal(CONTEXT_CHARS_LIMIT, 200_000)
  assert.equal(TRIM_THRESHOLD_CHARS, 200_000)
  assert.equal(TRIM_TARGET_CHARS, 100_000)
  assert.equal(KEEP_RECENT_MESSAGES, 8)
  assert.equal(MIN_REQUEST_INTERVAL_MS, 6000, "10 次/分钟 → 6000ms")
})

test("工具桥：safe 只开 Bash/WebFetch，all 再加三个 remote_*", () => {
  assert.deepEqual(Object.keys(TOOLS_BRIDGE.safe).sort(), ["Bash", "WebFetch"])
  assert.deepEqual(Object.keys(TOOLS_BRIDGE.all).sort(), ["Bash", "Grep", "Read", "WebFetch", "Write"])
  assert.equal(TOOLS_BRIDGE.safe.Bash, "execute_command")
  assert.equal(TOOLS_BRIDGE.safe.WebFetch, "fetch")
  assert.equal(TOOLS_BRIDGE.all.Read, "remote_read")
  assert.equal(TOOLS_BRIDGE.all.Write, "remote_write")
  assert.equal(TOOLS_BRIDGE.all.Grep, "remote_grep")
  // all ⊇ safe
  for (const [name, upstream] of Object.entries(TOOLS_BRIDGE.safe)) {
    assert.equal(TOOLS_BRIDGE.all[name], upstream)
  }
})

test("ICON 是合法的 data:image/* data URI，且 ≤1MB", () => {
  // magpie 的 ownIcon 只要求 https:// 或 data:image/ 开头；PNG 与 SVG 都收。
  // 现在用的是官网 favicon（SVG，矢量、6KB），比 PNG 更清晰，所以断言放宽到两种。
  assert.match(ICON, /^data:image\/(svg\+xml|png);base64,/, "图标必须是 data:image/*（svg 或 png）")
  const b64 = ICON.replace(/^data:image\/[^;]+;base64,/, "")
  const bytes = Buffer.from(b64, "base64")
  assert.ok(bytes.length > 0, "base64 要能解出字节")
  assert.ok(bytes.length <= 1024 * 1024, "≤1MB")

  if (ICON.startsWith("data:image/png;base64,")) {
    assert.deepEqual(
      [...bytes.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      "PNG 文件头",
    )
    // 尺寸写在 IHDR 里：宽高各 4 字节，大端
    assert.equal(bytes.readUInt32BE(16), 64)
    assert.equal(bytes.readUInt32BE(20), 64)
  } else {
    const svg = bytes.toString("utf8")
    assert.ok(svg.trimStart().startsWith("<svg"), "SVG 必须以 <svg 开头")
    assert.ok(svg.includes("viewBox="), "SVG 要有 viewBox，缩放才不会糊")
  }
})

test("canonicalModelId：wire id / 裸 id / 展示名 / 别名 / provider 前缀 都归一到 wire id", () => {
  const wire = "TokenHub/glm-5.3"
  assert.equal(canonicalModelId(wire), wire)
  assert.equal(canonicalModelId("glm-5.3"), wire)
  assert.equal(canonicalModelId("GLM-5.3 Free"), wire)
  assert.equal(canonicalModelId("glm"), wire)
  assert.equal(canonicalModelId("  glm-5.3  "), wire, "前后空白要吃掉")
  assert.equal(canonicalModelId("lighthouse/TokenHub/glm-5.3"), wire, "magpie 路由会带 provider 前缀")
  assert.equal(canonicalModelId("lighthouse/glm"), wire)

  // 每个模型都能用自己的展示名和裸 id 找回 wire id
  for (const [id, name] of EXPECTED) {
    assert.equal(canonicalModelId(name), id)
    assert.equal(canonicalModelId(name.toLowerCase()), id)
    assert.equal(canonicalModelId(id.split("/")[1]), id)
  }

  // 厂商别名（SPEC §2 点名的五个）
  assert.equal(canonicalModelId("deepseek"), "TokenHub/deepseek-v4-pro")
  assert.equal(canonicalModelId("glm"), "TokenHub/glm-5.3")
  assert.equal(canonicalModelId("kimi"), "TokenHub/kimi-k3")
  assert.equal(canonicalModelId("moonshot"), "TokenHub/kimi-k3")
  assert.equal(canonicalModelId("hunyuan"), "Hunyuan3/hy3")
})

test("canonicalModelId：未知原样返回；空值落 DEFAULT_MODEL", () => {
  assert.equal(canonicalModelId("gpt-5"), "gpt-5", "未知模型不猜，原样透传")
  assert.equal(canonicalModelId("Qwen3"), "Qwen3", "已知厂商的旧 id 也不归一（SPEC：不暴露）")
  assert.equal(canonicalModelId("deepseek-reasoner"), "deepseek-reasoner")
  assert.equal(canonicalModelId("kimi-latest"), "kimi-latest")
  assert.equal(canonicalModelId("hunyuan-turbos"), "hunyuan-turbos")
  assert.equal(canonicalModelId(""), DEFAULT_MODEL)
  assert.equal(canonicalModelId("   "), DEFAULT_MODEL)
  assert.equal(canonicalModelId(undefined), DEFAULT_MODEL)
  assert.equal(canonicalModelId(null), DEFAULT_MODEL)
})

test("displayModelId：反向映射；未知原样返回", () => {
  for (const [id, name] of EXPECTED) {
    assert.equal(displayModelId(id), name)
    assert.equal(displayModelId(name), name)
  }
  assert.equal(displayModelId("glm"), "GLM-5.3", "别名也能反查到展示名")
  assert.equal(displayModelId("glm-5.3"), "GLM-5.3")
  assert.equal(displayModelId("gpt-5"), "gpt-5")
  assert.equal(displayModelId(""), "DeepSeek-V4-Flash", "空值 → 默认模型的展示名")
})

test("staticModels()：config 形状（modalities 数组 + tool_call 下划线）", () => {
  const models = staticModels()
  assert.deepEqual(Object.keys(models).sort(), EXPECTED.map(([, name]) => name).sort())

  for (const [id, name, thinking, context] of EXPECTED) {
    const m = models[name]
    assert.ok(m, `${name} 必须存在（config.models 为空 = 未登录时列表里 0 个模型）`)
    assert.equal(m.id, name)
    assert.equal(m.name, name)
    assert.equal(m.apiId, id, "apiId 才是发给上游的 wire id")
    assert.equal(m.reasoning, thinking)
    assert.equal(m.tool_call, false, "config 形状用 tool_call（下划线）")
    // 收图能力按白名单：只有实测能读图的模型才 true（见 context.mjs 的 VISION_MODEL_IDS）
    const vision = ["DeepSeek-V4.1-Flash", "Kimi-K3"].includes(name)
    assert.equal(m.attachment, vision, `${name} 的 attachment`)
    assert.deepEqual(
      m.modalities,
      { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
      "modalities 的 input/output 是数组",
    )
    assert.equal(m.limit.context, context)
    assert.equal(m.limit.output, MAX_TOKENS_CAP, "output 声明上游硬上限，不要虚报")
    // 形状不能混：config 形状里没有 capabilities
    assert.equal(m.capabilities, undefined)
  }
})

test("providerModels()：provider.models 形状（capabilities.input 对象 + toolcall 无下划线）", () => {
  const models = providerModels()
  assert.deepEqual(Object.keys(models).sort(), EXPECTED.map(([, name]) => name).sort())

  for (const [id, name, thinking, context] of EXPECTED) {
    const m = models[name]
    assert.equal(m.id, name)
    assert.equal(m.name, name)
    assert.equal(m.api.id, id, "api.id 必须是 wire id，漏了 magpie 会拿展示名当模型 id")
    assert.equal(m.api.url, BASE_V1)
    assert.equal(m.status, "active")
    assert.equal(m.capabilities.reasoning, thinking)
    const canSee = ["DeepSeek-V4.1-Flash", "Kimi-K3"].includes(name)
    assert.equal(m.capabilities.attachment, canSee, `${name} 的 attachment`)
    assert.equal(m.capabilities.toolcall, false, "provider 形状用 toolcall（无下划线）；上游不执行工具")
    assert.deepEqual(m.capabilities.input, {
      text: true,
      image: canSee,
      audio: false,
      video: false,
      pdf: false,
    }, "五个模态键必须写全，漏一个等于「厂商未表态」")
    assert.deepEqual(m.capabilities.output, { text: true })
    assert.equal(m.limit.context, context)
    assert.equal(m.limit.output, MAX_TOKENS_CAP)
    // 形状不能混：provider 形状里没有 modalities / tool_call
    assert.equal(m.modalities, undefined)
    assert.equal(m.tool_call, undefined)
  }

  // SDK 留空 → 不该出现 api.npm
  assert.equal(models["GLM-5.3"].api.npm, undefined)
})

test("两套 models 形状互不干扰（每次调用都是新对象）", () => {
  const a = staticModels()
  a["GLM-5.3"].limit.context = 1
  assert.equal(staticModels()["GLM-5.3"].limit.context, 200000)

  const b = providerModels()
  b["Hy3"].capabilities.toolcall = true
  assert.equal(providerModels()["Hy3"].capabilities.toolcall, false)
})

test("package.json 的 magpie 元数据与源码一致", () => {
  assert.equal(PKG.name, "magpie-lighthouse")
  assert.equal(PKG.type, "module")
  assert.ok(PKG.magpie, "package.json 必须有 magpie 段")
  assert.equal(PKG.magpie.name, PROVIDER_NAME, "卡片标题必须和 PROVIDER_NAME 一致")
  assert.ok(String(PKG.magpie.icon).startsWith("data:"), "magpie.icon 必须是 data URI")
  assert.equal(typeof PKG.magpie.maxConcurrency, "number")
  // 模型数 = 9 是 check.mjs 的硬断言，这里先卡住
  assert.equal(Object.keys(PKG.magpie.options ?? {}).length, 0)
  assert.equal(modelSpecs().length, 9)
})

test("上下文声明：默认用每模型实测值，LIGHTHOUSE_CONTEXT_TOKENS 可统一覆盖", async () => {
  const { declaredContext } = await import("../src/context.mjs")
  assert.equal(declaredContext({ context: 128000 }, 0), 128000, "不覆盖时用模型自己的值")
  assert.equal(declaredContext({ context: 128000 }, 200000), 200000, "覆盖优先")
  assert.equal(declaredContext({}, 0), 0, "缺 context 时给 0，不要编")
  // 三个家族的实测值必须与参考实现一致（ref-orcaterm/index.mjs 的 MODEL_SPECS）
  const stat = staticModels()
  assert.equal(stat["Deepseek-V4-Pro"].limit.context, 128000)
  assert.equal(stat["GLM-5.3"].limit.context, 200000)
  assert.equal(stat["Kimi-K3"].limit.context, 256000)
})
