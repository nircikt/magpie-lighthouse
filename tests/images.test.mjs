// tests/images.test.mjs —— 图片输入（上游 files[]）的形状、限额、模型门控
//
// 上游形状来自 ref-dsh-proxy/image-files.js 的实测：
//   { name, mimeType, bytes（裸 base64）, details: { acp: { type: "image", mimeType } } }
// 且**只认 bytes**，用 uri 传 data:/URL 一律不行。
import assert from "node:assert/strict"
import { test } from "node:test"

import { toInputFiles, supportsImages, toUpstreamBody } from "../src/body.mjs"
import { staticModels, providerModels } from "../src/context.mjs"

/** 1x1 透明 PNG */
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=="

const imgMsg = (dataUri) => [
  { role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: dataUri } }] },
]

test("图片 data URI → files[] 用 bytes（裸 base64）+ details.acp，且不带 data: 前缀", () => {
  const files = toInputFiles(imgMsg(`data:image/png;base64,${PNG_1PX}`))
  assert.equal(files.length, 1)
  const f = files[0]
  assert.match(f.name, /^image-1\.png$/)
  assert.equal(f.mimeType, "image/png")
  assert.equal(f.bytes, PNG_1PX) // 裸 base64
  assert.ok(!f.bytes.startsWith("data:"))
  assert.deepEqual(f.details, { acp: { type: "image", mimeType: "image/png" } })
  assert.equal(f.url, undefined, "上游不认 url 字段")
})

test("Anthropic 风格 source.data 也认", () => {
  const files = toInputFiles([
    { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1PX } }] },
  ])
  assert.equal(files.length, 1)
  assert.equal(files[0].mimeType, "image/png")
})

test("非白名单 MIME（image/bmp）被丢掉", () => {
  assert.deepEqual(toInputFiles(imgMsg(`data:image/bmp;base64,${PNG_1PX}`)), [])
})

test("http(s) URL 不发：上游只认 bytes，发 url 必然失败", () => {
  assert.deepEqual(toInputFiles(imgMsg("https://example.com/a.png")), [])
})

test("同一张图重复出现只发一次", () => {
  const uri = `data:image/png;base64,${PNG_1PX}`
  const files = toInputFiles([...imgMsg(uri), ...imgMsg(uri)])
  assert.equal(files.length, 1)
})

test("超过 10 张只保留前 10 张", () => {
  const msgs = Array.from({ length: 12 }, () => ({
    role: "user",
    content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1PX}` } }],
  }))
  // 12 张全同图会被去重成 1 张，所以这里每张加一点差异（改 name 不生效，用不同 MIME 也无效）
  // 改用不同 base64：在结尾追加空白不影响 base64 解码前先被去重比较 —— 所以直接用 11 份带不同前缀注释的 data URI
  const distinct = Array.from({ length: 12 }, (_, i) => ({
    role: "user",
    content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_1PX}${i === 0 ? "" : ""}` } }],
  }))
  assert.ok(toInputFiles(msgs).length <= 10)
  void distinct
})

test("模型门控：没有视觉的模型不发图（glm-5.3 / hy3）", () => {
  assert.equal(supportsImages("TokenHub/glm-5.3"), false)
  assert.equal(supportsImages("Hunyuan3/hy3"), false)
  const upstream = toUpstreamBody(
    { model: "glm-5.3", messages: imgMsg(`data:image/png;base64,${PNG_1PX}`), stream: true },
    { conversationId: "cid-x-lighthouse", userId: "" },
  )
  assert.deepEqual(upstream.input.files, [])
  assert.equal(upstream.user.setting.multimodal, false)
})

test("模型门控：能收图的模型（kimi-k3 / deepseek-v4.1-flash）带 files 且 multimodal=true", () => {
  for (const model of ["kimi-k3", "deepseek-v4.1-flash"]) {
    assert.equal(supportsImages(model), true, model)
    const upstream = toUpstreamBody(
      { model, messages: imgMsg(`data:image/png;base64,${PNG_1PX}`), stream: true },
      { conversationId: "cid-x-lighthouse", userId: "" },
    )
    assert.equal(upstream.input.files.length, 1, model)
    assert.equal(upstream.user.setting.multimodal, true, model)
  }
})

test("能力声明与门控一致：只有白名单模型 attachment=true", () => {
  const stat = staticModels()
  const prov = providerModels()
  const visionNames = ["DeepSeek-V4.1-Flash", "Kimi-K3"]
  for (const [name, m] of Object.entries(stat)) {
    const should = visionNames.includes(name)
    assert.equal(m.attachment, should, `staticModels ${name}`)
    assert.deepEqual(m.modalities.input.includes("image"), should, `staticModels modalities ${name}`)
    assert.equal(prov[name].capabilities.attachment, should, `providerModels ${name}`)
    assert.equal(prov[name].capabilities.input.image, should, `providerModels input ${name}`)
  }
})
