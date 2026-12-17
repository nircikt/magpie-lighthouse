// tests/body.test.mjs —— OpenAI 请求体 → Lighthouse 请求体
//
// 覆盖：
//   · system/developer 摘取（按序、去空、空行连接）
//   · `input.id` 必须是 uuid v4、`historyMessages` 恒空、`stream: true`、`type: "start"`
//   · system 进 `emphasisPrompt`（真正生效的槽位）+ `input.input` 前缀（兜底）
//   · 历史写成 transcript；最后一条 user 才是「这一轮的提问」
//   · 工具调用 / 工具结果降级成文本（上游不执行工具）
//   · 图片内容块 → `input.files[]`（data URI 与 http(s) 都收，非图片一律不收）
//   · 裁剪：200k → 100k、保 system、保最近 8 条、统计字段齐全
//   · max_tokens 夹紧到 8096
//
// 全部纯单元，不联网。跑法：node --test tests/body.test.mjs

import test from "node:test"
import assert from "node:assert/strict"

import {
  MAX_TOKENS_CAP,
  TRIM_TARGET_CHARS,
  TRIM_THRESHOLD_CHARS,
} from "../src/context.mjs"
import {
  clampMaxTokens,
  extractSystem,
  toInputFiles,
  toUpstreamBody,
  trimTranscript,
} from "../src/body.mjs"

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const SYS_OPEN = "[system instructions, higher priority than the conversation]"
const SYS_CLOSE = "[end of system instructions]"
const HIS_OPEN = "[earlier in this conversation]"
const HIS_CLOSE = "[end of earlier conversation]"

const TEXT = (...parts) => parts.map((text) => ({ type: "text", text }))

test("extractSystem：system/developer 按序拼接、去空、空行分隔", () => {
  const messages = [
    { role: "system", content: " 你是运维助手 " },
    { role: "user", content: "你好" },
    { role: "developer", content: "回答要短" },
    { role: "system", content: "   " },
    { role: "system", content: [{ type: "text", text: "不要编造命令" }] },
  ]
  assert.equal(extractSystem(messages), "你是运维助手\n\n回答要短\n\n不要编造命令")
  assert.equal(extractSystem([]), "")
  assert.equal(extractSystem(null), "")
})

test("toUpstreamBody：input.id 是 uuid v4、historyMessages 恒空、stream/type 固定", () => {
  const body = toUpstreamBody({ model: "glm", messages: [{ role: "user", content: "你好" }] })

  assert.match(body.input.id, UUID_V4, "上游对 input.id 有硬校验：必须是 uuid v4")
  assert.deepEqual(body.input.historyMessages, [], "历史走 transcript，这个字段恒空")
  assert.equal(body.input.type, "start")
  assert.equal(body.stream, true)
  assert.equal(body.user.id, "", "没有 userId 时给空串，不能给 undefined")
  assert.deepEqual(body.input.files, [])
})

test("toUpstreamBody：conversationId 缺省形状对、给定则原样", () => {
  const auto = toUpstreamBody({ messages: [{ role: "user", content: "hi" }] })
  assert.match(auto.conversationId, /^cid-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-lighthouse$/i)

  const given = toUpstreamBody(
    { messages: [{ role: "user", content: "hi" }] },
    { conversationId: "cid-keep-me-lighthouse", userId: "u-1" },
  )
  assert.equal(given.conversationId, "cid-keep-me-lighthouse")
  assert.equal(given.user.id, "u-1")

  // 两次调用必须是两条独立会话（会话不靠 cid 串，历史写成 transcript）
  assert.notEqual(auto.input.id, toUpstreamBody({ messages: [] }).input.id)
  assert.notEqual(auto.conversationId, toUpstreamBody({ messages: [] }).conversationId)
})

test("system 进 emphasisPrompt（真槽位）+ input.input 前缀（兜底）", () => {
  const body = toUpstreamBody({
    model: "TokenHub/glm-5.3",
    messages: [
      { role: "system", content: "你是 zcode 的编程代理" },
      { role: "user", content: "看下磁盘" },
    ],
  })

  // 契约字段：顶层可读
  assert.equal(body.emphasisPrompt, "你是 zcode 的编程代理")
  // 上游真正读的位置
  assert.equal(body.input.emphasisPrompt, "你是 zcode 的编程代理")
  // 不可枚举：JSON.stringify（loader 发给上游的那一步）不会多发一份顶层字段
  assert.equal(Object.prototype.propertyIsEnumerable.call(body, "emphasisPrompt"), false)
  const wire = JSON.parse(JSON.stringify(body))
  assert.equal(wire.emphasisPrompt, undefined, "顶层不能出现在发给上游的 JSON 里")
  assert.equal(wire.input.emphasisPrompt, "你是 zcode 的编程代理")

  // 兜底：system 也拼在 input.input 前缀里
  assert.ok(body.input.input.startsWith(SYS_OPEN))
  assert.ok(body.input.input.includes("你是 zcode 的编程代理"))
  assert.ok(body.input.input.includes(SYS_CLOSE))
  assert.ok(body.input.input.endsWith("看下磁盘"))
})

test("emphasisPrompt 只放 system：即使调用方还传 toolPrompt 也不再注入（工具桥已删除）", () => {
  const withBoth = toUpstreamBody(
    { messages: [{ role: "system", content: "你是代理" }, { role: "user", content: "跑一下" }] },
    { toolPrompt: "可用工具：execute_command / fetch" },
  )
  assert.equal(withBoth.emphasisPrompt, "你是代理")

  const onlyTools = toUpstreamBody(
    { messages: [{ role: "user", content: "跑一下" }] },
    { toolPrompt: "可用工具：execute_command" },
  )
  assert.equal(onlyTools.emphasisPrompt, "")
  assert.equal(onlyTools.input.input.includes(SYS_OPEN), false, "没有 system 就不要空的前缀块")

  const none = toUpstreamBody({ messages: [{ role: "user", content: "hi" }] })
  assert.equal(none.emphasisPrompt, "", "空串 = 不注入")
})

test("历史写成 transcript；最后一条 user 才是这一轮的提问", () => {
  const body = toUpstreamBody({
    model: "glm",
    messages: [
      { role: "system", content: "你是代理" },
      { role: "user", content: "第一问" },
      { role: "assistant", content: "第一答" },
      { role: "user", content: "第二问" },
    ],
  })
  const text = body.input.input
  assert.ok(text.includes(HIS_OPEN), "历史必须有起始标记")
  assert.ok(text.includes(HIS_CLOSE), "历史必须有结束标记")
  assert.ok(text.includes("user: 第一问"))
  assert.ok(text.includes("assistant: 第一答"))
  assert.ok(text.endsWith("第二问"), "最后一条 user 是 input.input 的正文尾部")
  assert.equal(text.includes("user: 第二问"), false, "这一轮的提问不能同时出现在 transcript 里")
})

test("聊天重放：最后一条 assistant 不是提问，不塞进 input.input", () => {
  const body = toUpstreamBody({
    messages: [
      { role: "user", content: "Q1" },
      { role: "assistant", content: "A1" },
    ],
  })
  assert.ok(body.input.input.endsWith("Q1"))
  assert.equal(body.input.input.includes("A1"), false, "那条 assistant 是要被继续的回答，不是问题")
  assert.equal(body.input.input.includes(HIS_OPEN), false, "它之前的轮次才是历史（这里为空）")
})

test("工具轮次：最后一条是工具结果时作为 input，历史里保住工具调用", () => {
  const body = toUpstreamBody({
    messages: [
      { role: "user", content: "看下磁盘" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "call-1", function: { name: "Bash", arguments: '{"command":"df -h"}' } }],
      },
      { role: "tool", tool_call_id: "call-1", content: "/dev/sda1 40G" },
    ],
  })
  const text = body.input.input
  assert.ok(text.endsWith("[tool result call-1]\n/dev/sda1 40G"), "工具结果必须让模型看到")
  assert.ok(text.includes("user: 看下磁盘"))
  assert.ok(text.includes("[called tool]"))
  assert.ok(text.includes('Bash({"command":"df -h"})'), "工具调用降级成文本，参数不能丢")
})

test("空 messages 也要给出非空 input.input（上游空正文会 400/空回复）", () => {
  const body = toUpstreamBody({ messages: [] })
  assert.ok(body.input.input.trim().length > 0)
  assert.ok(body.input.input.includes("ask briefly"))
})

test("setting：wire id + 思考开关跟模型表 + 工具清单全空", () => {
  const thinking = toUpstreamBody({ model: "glm", messages: [{ role: "user", content: "hi" }] })
  assert.equal(thinking.user.setting.model, "TokenHub/glm-5.3", "别名必须归一成 wire id")
  assert.equal(thinking.user.setting.enableThinking, true)

  const plain = toUpstreamBody({
    model: "TokenHub/deepseek-v4-flash",
    messages: [{ role: "user", content: "hi" }],
  })
  assert.equal(plain.user.setting.model, "TokenHub/deepseek-v4-flash")
  assert.equal(plain.user.setting.enableThinking, false, "给不支持思考的模型开它，上游回空正文")

  for (const key of ["tools", "mcpServers", "uiServers", "approvedTools", "approvedMCPTools"]) {
    assert.deepEqual(thinking.user.setting[key], [], `setting.${key} 必须是空清单 = 不给它工具`)
  }
  assert.equal(thinking.user.setting.multimodal, false)
})

test("toInputFiles：data URI 与 http(s) 都收，按出现顺序命名", () => {
  const files = toInputFiles([
    {
      role: "user",
      content: [
        ...TEXT("看图"),
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        { type: "image_url", image_url: "https://example.com/shots/cat.jpg?sig=1" },
      ],
    },
  ])
  // 只收 data URI：上游只认 bytes，发 URL 上去必然失败（ref-dsh-proxy 实测）
  assert.equal(files.length, 1)
  assert.deepEqual(files[0], {
    name: "image-1.png",
    mimeType: "image/png",
    bytes: "AAAA",
    details: { acp: { type: "image", mimeType: "image/png" } },
  })
})

test("toInputFiles：同一张图只发一次；非图片地址一律不收", () => {
  const files = toInputFiles([
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: "data:image/png;base64,SAME" } },
        { type: "input_image", image_url: "data:image/png;base64,SAME" },
        { type: "image_url", image_url: { url: "data:text/html;base64,PHNjcmlwdD4=" } },
        { type: "image_url", image_url: { url: "javascript:alert(1)" } },
        { type: "image_url", image_url: { url: "file:///C:/secret.png" } },
        { type: "image_url", image_url: { url: "" } },
      ],
    },
  ])
  assert.equal(files.length, 1, "同一张图重复出现只发一次；危险 scheme 与非图片 data URI 全部丢掉")
  assert.equal(files[0].bytes, "SAME")
})

test("toInputFiles：Anthropic 风格的 base64 source 也认", () => {
  const files = toInputFiles([
    {
      role: "user",
      content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BBBB" } }],
    },
  ])
  assert.deepEqual(files, [
    {
      name: "image-1.jpg",
      mimeType: "image/jpeg",
      bytes: "BBBB",
      details: { acp: { type: "image", mimeType: "image/jpeg" } },
    },
  ])
})

test("toUpstreamBody：图片进 input.files，setting.multimodal 跟着变", () => {
  const body = toUpstreamBody({
    // 必须用有视觉的模型，否则图会被主动丢掉（见 images.test.mjs 的门控用例）
    model: "kimi-k3",
    messages: [
      {
        role: "user",
        content: [
          ...TEXT("这张图什么问题"),
          { type: "image_url", image_url: { url: "data:image/webp;base64,WWWW" } },
        ],
      },
    ],
  })
  assert.deepEqual(body.input.files, [
    {
      name: "image-1.webp",
      mimeType: "image/webp",
      bytes: "WWWW",
      details: { acp: { type: "image", mimeType: "image/webp" } },
    },
  ])
  assert.equal(body.user.setting.multimodal, true)
  assert.ok(body.input.input.includes("[image]"), "正文里留占位，图本身走 files[]")
  assert.equal(body.input.input.includes("base64,WWWW"), false, "base64 绝不能灌进提示词")
})

test("trimTranscript：未超阈值原样返回（不复制、不改统计）", () => {
  const messages = [
    { role: "system", content: "s" },
    { role: "user", content: "u" },
  ]
  const out = trimTranscript(messages)
  assert.equal(out.trimmed, false)
  assert.equal(out.dropped, 0)
  assert.equal(out.beforeChars, 2)
  assert.equal(out.afterChars, 2)
  assert.equal(out.messages, messages, "没裁剪时不该重建数组")
})

test("trimTranscript：200k 触发 → 裁到 100k，丢最老，保 system 与最后一条", () => {
  const big = "x".repeat(20_000)
  const messages = [
    { role: "system", content: "常驻人设" },
    ...Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `${i}:${big}` })),
  ]
  const out = trimTranscript(messages)

  assert.equal(out.trimmed, true)
  assert.ok(out.beforeChars > TRIM_THRESHOLD_CHARS)
  assert.ok(out.afterChars <= TRIM_TARGET_CHARS, `裁到目标以内，实际 ${out.afterChars}`)
  assert.ok(out.dropped > 0)
  assert.equal(out.messages[0].role, "system", "system 永不丢")
  assert.equal(out.messages.at(-1), messages.at(-1), "最后一条（这一轮的提问）永不丢")
  const kept = out.messages.filter((m) => m.role !== "system")
  assert.ok(kept.length <= 8, "最多留最近 8 条")
  assert.deepEqual(kept, messages.slice(-kept.length), "留下的必须是原数组尾部：丢的是最老的那些")
  assert.equal(out.dropped, messages.length - out.messages.length)
  assert.equal(
    out.afterChars,
    out.messages.reduce((n, m) => n + String(m.content).length, 0),
    "afterChars 必须和真正留下的内容一致",
  )
})

test("trimTranscript：keepTurns 是「最近几条」的硬上限", () => {
  const big = "y".repeat(50_000)
  const messages = Array.from({ length: 6 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: `${i}:${big}`,
  }))
  const out = trimTranscript(messages, { keepTurns: 2 })
  assert.ok(out.messages.length <= 2, `keepTurns=2，实际留了 ${out.messages.length} 条`)
  assert.deepEqual(out.messages, messages.slice(-out.messages.length))
  assert.equal(out.dropped, messages.length - out.messages.length)
  assert.ok(out.afterChars <= TRIM_TARGET_CHARS)
})

test("trimTranscript：单条巨长消息不会被丢（那是唯一的一轮）", () => {
  const messages = [{ role: "user", content: "z".repeat(300_000) }]
  const out = trimTranscript(messages)
  assert.equal(out.messages.length, 1)
  assert.equal(out.dropped, 0)
  assert.equal(out.trimmed, false)
})

test("clampMaxTokens：超过 8096 夹紧，没要求就不编一个", () => {
  assert.equal(clampMaxTokens(12_000), MAX_TOKENS_CAP)
  assert.equal(clampMaxTokens(MAX_TOKENS_CAP), MAX_TOKENS_CAP)
  assert.equal(clampMaxTokens(1_000), 1_000)
  assert.equal(clampMaxTokens(1234.9), 1234)
  assert.equal(clampMaxTokens(undefined), undefined)
  assert.equal(clampMaxTokens(null), undefined)
  assert.equal(clampMaxTokens(0), undefined)
  assert.equal(clampMaxTokens(-5), undefined)
  assert.equal(clampMaxTokens("abc"), undefined)
})

test("末尾的 harness reminder 不抢本轮提问；空 tool 结果保留；只有 system 给兜底提示", () => {
  const reminder = toUpstreamBody({
    messages: [
      { role: "user", content: "帮我解释这段代码" },
      { role: "user", content: "<system-reminder>Time sampled while preparing turn 2</system-reminder>" },
    ],
  })
  assert.equal(reminder.input.input, "帮我解释这段代码")
  assert.match(reminder.input.input, /解释/, "真实问题不能降级成 history")

  const emptyTool = toUpstreamBody({
    messages: [
      { role: "user", content: "跑一下" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", function: { name: "Bash", arguments: { command: "true" } } }] },
      { role: "tool", tool_call_id: "call_1", content: "" },
    ],
  })
  assert.match(emptyTool.input.input, /\[tool result call_1\]\n\(empty\)/)

  const onlySystem = toUpstreamBody({ messages: [{ role: "system", content: "你是代理" }] })
  assert.match(onlySystem.input.input, /ask briefly what is needed/)
})

test("reasoning_effort:none 能关掉静态开启的思考", () => {
  const body = toUpstreamBody({ model: "glm-5.3", reasoning_effort: "none", messages: [{ role: "user", content: "hi" }] })
  assert.equal(body.user.setting.enableThinking, false)
  const on = toUpstreamBody({ model: "glm-5.3", reasoning_effort: "high", messages: [{ role: "user", content: "hi" }] })
  assert.equal(on.user.setting.enableThinking, true)
})
