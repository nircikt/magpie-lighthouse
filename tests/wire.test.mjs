// tests/wire.test.mjs —— 上游 SSE → OpenAI chunk 流
//
// 覆盖（SPEC §6 的必测项都在这里）：
//   · 三套正文来源：content（增量）/ reasoningContent（思考增量）/ fullContent（累计 → 换算增量）
//   · 行尾三种：\n / \r\n / 只有 \r
//   · 半包（一帧拆成多个 chunk）+ 多字节汉字被切在字符中间
//   · 缺 [DONE] 就关流 → 自己补 finish_reason
//   · HTTP 200 + HTML 登录页 / JSON 错误信封 / data: [ERROR] → 显式错误，不静默空回复
//   · stream_options.include_usage → 末尾 choices: [] 的 usage 帧
//   · X-OrcaTerm-Action 意图头（ask/review/done）
//   · collectCompletion 与流式共用同一套帧语义
//
// 全部纯单元：mock SSE 字符串 / mock ReadableStream，不联网。
// 跑法：node --test tests/wire.test.mjs

import test from "node:test"
import assert from "node:assert/strict"

import { collectCompletion, parseDelta, translateSse } from "../src/wire.mjs"

const frameText = (obj) => `data: ${JSON.stringify(obj)}\n\n`
const sseText = (...frames) => frames.map(frameText).join("")

/** 把文本按**字节**切块塞进 ReadableStream：专门用来切坏多字节汉字。 */
function byteStream(text, chunkSize = 1) {
  const bytes = new TextEncoder().encode(text)
  let at = 0
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) {
        controller.close()
        return
      }
      controller.enqueue(bytes.subarray(at, at + chunkSize))
      at += chunkSize
    },
  })
}

/** 按字符串切块：模拟「一帧被拆成多个 chunk」。 */
function stringStream(text, chunkSize = 5) {
  let at = 0
  return new ReadableStream({
    pull(controller) {
      if (at >= text.length) {
        controller.close()
        return
      }
      controller.enqueue(text.slice(at, at + chunkSize))
      at += chunkSize
    },
  })
}

async function readAll(stream) {
  let out = ""
  for await (const chunk of stream) out += chunk
  return out
}

/** 把 SSE 文本拆成 JSON 帧（[DONE] 保留成字符串，方便断言顺序）。 */
function framesOf(text) {
  const out = []
  for (const raw of String(text).split("\n\n")) {
    const dataLines = String(raw)
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
    if (!dataLines.length) continue
    const payload = dataLines.join("\n")
    if (!payload) continue
    if (payload === "[DONE]") {
      out.push("[DONE]")
      continue
    }
    out.push(JSON.parse(payload))
  }
  return out
}

/** 首字节之后的错误现在走 SSE error 帧（HTTP 200 已提交，不能改状态码）。 */
function errorOf(text) {
  for (const frame of framesOf(text)) {
    if (frame && typeof frame === "object" && frame.error) return frame.error
  }
  return null
}

const chunks = (frames) => frames.filter((f) => typeof f === "object")
const deltas = (frames) => chunks(frames).map((f) => f.choices?.[0]?.delta ?? {})
const contentOf = (frames) => deltas(frames).map((d) => d.content ?? "").join("")
const reasoningOf = (frames) => deltas(frames).map((d) => d.reasoning_content ?? "").join("")

test("content 是增量：逐帧透传，不改写", async () => {
  const out = await readAll(
    translateSse(sseText({ content: "你" }, { content: "好" }), { model: "TokenHub/glm-5.3" }),
  )
  const frames = framesOf(out)

  assert.equal(frames.at(-1), "[DONE]")
  assert.equal(contentOf(frames), "你好")
  assert.deepEqual(deltas(frames)[0], { role: "assistant", content: "" }, "第一帧带 role")
  assert.equal(chunks(frames)[0].object, "chat.completion.chunk")
  assert.equal(chunks(frames)[0].model, "TokenHub/glm-5.3")
  assert.equal(chunks(frames)[0].choices[0].index, 0)

  const final = chunks(frames).at(-1)
  assert.equal(final.choices[0].finish_reason, "stop", "上游不发 [DONE] 也要补 finish_reason")
})

test("reasoningContent 是思考增量：走 reasoning_content，不混进正文", async () => {
  const out = await readAll(
    translateSse(sseText({ reasoningContent: "先想" }, { reasoningContent: "一下" }, { content: "答案" }), {
      includeReasoning: true,
    }),
  )
  const frames = framesOf(out)
  assert.equal(reasoningOf(frames), "先想一下")
  assert.equal(contentOf(frames), "答案")
})

test("reasoning: true 只是布尔标记，不能被当成正文发出去", async () => {
  const out = await readAll(
    translateSse(sseText({ reasoning: true, reasoningContent: "想" }, { content: "答" }), { includeReasoning: true }),
  )
  const frames = framesOf(out)
  assert.equal(reasoningOf(frames), "想")
  assert.equal(contentOf(frames), "答")
})

test("fullContent 是累计全文：换算成增量，绝不重复输出", async () => {
  const out = await readAll(
    translateSse(sseText({ fullContent: "a" }, { fullContent: "ab" }, { fullContent: "abc" })),
  )
  const frames = framesOf(out)
  assert.deepEqual(
    deltas(frames).map((d) => d.content).filter(Boolean),
    ["a", "b", "c"],
    "累计值必须换算成差值",
  )
  assert.equal(contentOf(frames), "abc", "拼起来必须等于全文，不能重复")
})

test("fullContent 改写前缀时整段重发（不能把两半拼成乱码）", async () => {
  const out = await readAll(translateSse(sseText({ fullContent: "abc" }, { fullContent: "xyzw" })))
  const frames = framesOf(out)
  assert.deepEqual(deltas(frames).map((d) => d.content).filter(Boolean), ["abc", "xyzw"])
})

test("同一帧既有 content 又有 fullContent：以 fullContent 为准", async () => {
  const out = await readAll(translateSse(sseText({ content: "ZZZ", fullContent: "abc" })))
  assert.equal(contentOf(framesOf(out)), "abc")
})

test("行尾三种：\\n / \\r\\n / 只有 \\r 结果一致", async () => {
  const build = (eol) =>
    [frameText({ content: "甲" }), frameText({ content: "乙" }), "data: [DONE]"]
      .map((l) => l.replace(/\n/g, eol))
      .join(eol)

  const expect = ["甲", "乙"]
  for (const eol of ["\n", "\r\n", "\r"]) {
    const out = await readAll(translateSse(build(eol)))
    const got = deltas(framesOf(out))
      .map((d) => d.content)
      .filter(Boolean)
    assert.deepEqual(got, expect, `行尾 ${JSON.stringify(eol)} 解析失败`)
  }
})

test("半包 + 多字节汉字被切在字符中间（逐字节喂）", async () => {
  const text = sseText({ content: "磁盘已满" }, { content: "，建议清理" })
  const out = await readAll(translateSse(byteStream(text, 1)))
  assert.equal(contentOf(framesOf(out)), "磁盘已满，建议清理")
})

test("一帧被拆成多个 chunk（字符串流）", async () => {
  const text = sseText({ content: "hello" }, { content: " world" })
  const out = await readAll(translateSse(stringStream(text, 3)))
  assert.equal(contentOf(framesOf(out)), "hello world")
})

test("上游不发 [DONE] 就关流：收尾补 finish_reason 与 [DONE]", async () => {
  const out = await readAll(translateSse(sseText({ content: "半句话" })))
  const frames = framesOf(out)
  assert.equal(frames.at(-1), "[DONE]")
  const final = chunks(frames).at(-1)
  assert.equal(final.choices[0].finish_reason, "stop")
  assert.equal(contentOf(frames), "半句话")
})

test("只有思考没有正文：思考当正文补发，客户端不至于看到空白", async () => {
  const out = await readAll(
    translateSse(sseText({ reasoningContent: "我想完了但没说" }), { includeReasoning: true }),
  )
  const frames = framesOf(out)
  assert.equal(contentOf(frames), "我想完了但没说")
  assert.equal(chunks(frames).at(-1).choices[0].finish_reason, "stop")
})

test("普通请求不透出 reasoning：只有思考时给 error 帧，而不是把内部推理当答案", async () => {
  const out = await readAll(translateSse(sseText({ reasoningContent: "内部推理" })))
  const error = errorOf(out)
  assert.ok(error, "必须给 SSE error 帧")
  assert.match(error.message, /空回复/)
})

test("HTTP 200 + HTML 登录页：首字节后给 error 帧，不许静默空回复", async () => {
  const html = "<!DOCTYPE html><html><body>请先登录腾讯云控制台</body></html>"
  const out = await readAll(translateSse(html))
  const error = errorOf(out)
  assert.ok(error, "必须给 SSE error 帧")
  assert.match(error.message, /非 SSE/)
  assert.match(error.message, /请先登录/, "登录页里的可读文本要能看见")
  assert.equal(error.status, 502)
  assert.equal(error.type, "upstream_error")
})

test("HTTP 200 + 纯文本错误：给 error 帧", async () => {
  const out = await readAll(translateSse("you are not allowed to call this model"))
  const error = errorOf(out)
  assert.ok(error)
  assert.match(error.message, /not allowed/)
  assert.equal(error.status, 502)
})

test("HTTP 200 + {\"code\":429}：归一成 429（magpie 才会换号）", async () => {
  const body = JSON.stringify({ code: 429, message: "Rate limit exceeded: chat-rpm" })
  const error = errorOf(await readAll(translateSse(body)))
  assert.ok(error)
  assert.equal(error.status, 429)
  assert.equal(error.type, "rate_limit_error")
  assert.match(error.message, /Rate limit/)
})

test("HTTP 200 + NEED_UIN_AND_SKEY：归一成 401 + signIn expired", async () => {
  const body = JSON.stringify({ code: 500, message: "NEED_UIN_AND_SKEY" })
  const error = errorOf(await readAll(translateSse(body)))
  assert.ok(error)
  assert.equal(error.status, 401)
  assert.equal(error.type, "authentication_error")
  assert.equal(error.signIn, "expired")
})

test("data: [ERROR] 帧（额度用完）：归一成 429", async () => {
  const text = "data: [ERROR]: 本月 AI 问答额度已用完\n\n"
  const error = errorOf(await readAll(translateSse(text)))
  assert.ok(error)
  assert.equal(error.status, 429)
  assert.match(error.message, /额度已用完/)
})

test("空响应：显式报错（不是空的 200 回答）", async () => {
  const error = errorOf(await readAll(translateSse("")))
  assert.ok(error)
  assert.match(error.message, /空响应/)
})

test("只有 [DONE] 没有正文：显式报错", async () => {
  const error = errorOf(await readAll(translateSse("data: [DONE]\n\n")))
  assert.ok(error)
  assert.match(error.message, /空回复|没有正文/)
})

test("include_usage：末尾补一个 choices: [] 的 usage 帧，再收 [DONE]", async () => {
  const out = await readAll(
    translateSse(sseText({ content: "四个字的答案" }), { model: "TokenHub/glm-5.3", includeUsage: true }),
  )
  const frames = framesOf(out)
  assert.equal(frames.at(-1), "[DONE]")

  const usageFrame = chunks(frames).find((f) => "usage" in f)
  assert.ok(usageFrame, "必须补一个 usage 帧")
  assert.deepEqual(usageFrame.choices, [], "OpenAI 客户端只在 choices: [] 的帧里读 usage")
  assert.ok(usageFrame.usage.completion_tokens > 0)
  assert.equal(usageFrame.usage.total_tokens, usageFrame.usage.completion_tokens)

  // usage 必须排在 finish_reason 之后、[DONE] 之前
  const finishAt = chunks(frames).findIndex((f) => f.choices?.[0]?.finish_reason === "stop")
  const usageAt = chunks(frames).findIndex((f) => "usage" in f)
  assert.ok(finishAt >= 0 && finishAt < usageAt)
})

test("不传 include_usage：不补 usage 帧", async () => {
  const out = await readAll(translateSse(sseText({ content: "x" })))
  assert.equal(
    chunks(framesOf(out)).some((f) => "usage" in f),
    false,
  )
})

test("parseDelta：增量 / 思考 / 累计全文，state 贯穿整条流", () => {
  // 增量
  const s1 = {}
  assert.deepEqual(parseDelta({ content: "a" }, s1), { content: "a" })
  assert.deepEqual(parseDelta({ content: "b" }, s1), { content: "b" })
  assert.equal(s1.sentContent, "ab")

  // 思考
  const s2 = {}
  assert.deepEqual(parseDelta({ reasoningContent: "想" }, s2), { reasoning: "想" })
  assert.equal(s2.sentReasoning, "想")

  // 累计全文：同一 state 不会重复
  const s3 = {}
  assert.deepEqual(parseDelta({ fullContent: "abc" }, s3), { content: "abc" })
  assert.deepEqual(parseDelta({ fullContent: "abcd" }, s3), { content: "d" })
  assert.deepEqual(parseDelta({ fullContent: "abcd" }, s3), {}, "没变化就不发")
  assert.equal(s3.sentContent, "abcd")

  // 包一层 {data: {...}} 也认
  assert.deepEqual(parseDelta({ data: { content: "wrapped" } }, {}), { content: "wrapped" })

  // 空帧
  assert.deepEqual(parseDelta({}, {}), {})
  assert.deepEqual(parseDelta(null, {}), {})
})

test("X-OrcaTerm-Action：反问意图从响应头透出（ask / review）", async () => {
  const asked = []
  const body = byteStream(sseText({ content: "是否按这个思路开始执行？" }))
  await readAll(translateSse({ headers: { "X-OrcaTerm-Action": "ask" }, body }, { onAction: (a) => asked.push(a) }))
  assert.deepEqual(asked, ["ask"], "正常 200 + stop 也可能是反问，意图只能在头里")

  const reviewed = []
  const res = new Response(sseText({ content: "x" }), {
    headers: new Headers({ "X-OrcaTerm-Action": "REVIEW" }),
  })
  await readAll(translateSse(res, { onAction: (a) => reviewed.push(a) }))
  assert.deepEqual(reviewed, ["review"], "头值大小写不敏感，回调拿到小写值")

  // 没有头就不回调
  const none = []
  await readAll(translateSse(new Response(sseText({ content: "x" })), { onAction: (a) => none.push(a) }))
  assert.deepEqual(none, [])
})

test("上游响应是标准 Response 也认", async () => {
  const res = new Response(sseText({ content: "response 里的流" }), {
    headers: { "content-type": "text/event-stream" },
  })
  const out = await readAll(translateSse(res))
  assert.equal(contentOf(framesOf(out)), "response 里的流")
})

test("collectCompletion：聚合正文 + 思考，finish_reason 固定 stop", async () => {
  const done = await collectCompletion(
    sseText({ reasoningContent: "想" }, { content: "你" }, { content: "好" }),
    { model: "TokenHub/glm-5.3", includeReasoning: true },
  )
  assert.equal(done.object, "chat.completion")
  assert.equal(done.model, "TokenHub/glm-5.3")
  assert.match(done.id, /^chatcmpl-/)
  assert.equal(done.choices[0].message.role, "assistant")
  assert.equal(done.choices[0].message.content, "你好")
  assert.equal(done.choices[0].message.reasoning_content, "想")
  assert.equal(done.choices[0].finish_reason, "stop")
})

test("collectCompletion：累计全文同样不重复", async () => {
  const done = await collectCompletion(sseText({ fullContent: "a" }, { fullContent: "abc" }))
  assert.equal(done.choices[0].message.content, "abc")
})

test("collectCompletion：空流 / HTML 一样是显式错误", async () => {
  await assert.rejects(() => collectCompletion(""), /空响应/)
  await assert.rejects(() => collectCompletion("<html>login</html>"), /非 SSE/)
})

test("collectCompletion：只有思考时用思考兜底当正文", async () => {
  const done = await collectCompletion(sseText({ reasoningContent: "只想不说" }), { includeReasoning: true })
  assert.equal(done.choices[0].message.content, "只想不说")
})

test("collectCompletion：普通请求不透出 reasoning，只有思考时报空回复", async () => {
  await assert.rejects(() => collectCompletion(sseText({ reasoningContent: "只想不说" })), /空回复/)
})

test("collectCompletion：透出意图头", async () => {
  const seen = []
  await collectCompletion(
    { headers: { "x-orcaterm-action": "done" }, body: byteStream(sseText({ content: "完" })) },
    { onAction: (a) => seen.push(a) },
  )
  assert.deepEqual(seen, ["done"])
})

test("客户端取消：上游连接必须一起放开（否则连接泄漏）", async () => {
  let cancelled = false
  let sent = 0
  const source = new ReadableStream({
    async pull(controller) {
      // 慢速上游：保证取消发生时读循环还挂着
      await new Promise((resolve) => setTimeout(resolve, 5))
      if (sent++ >= 50) {
        controller.close()
        return
      }
      controller.enqueue(new TextEncoder().encode(frameText({ content: "x" })))
    },
    cancel() {
      cancelled = true
    },
  })

  const reader = translateSse(source).getReader()
  await reader.read() // role 帧
  await reader.read() // 第一段正文
  await reader.cancel()

  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(cancelled, true, "客户端断开后上游也得断开")
})

test("正文开始后中途出现 HTML：必须给 error 帧，不能以 stop 收尾假装完整", async () => {
  const text = sseText({ content: "前半段" }) + "<!DOCTYPE html><html>login expired</html>"
  const out = await readAll(translateSse(text))
  const error = errorOf(out)
  assert.ok(error, "必须有 error 帧")
  assert.equal(error.status, 502)
  assert.match(error.message, /非 SSE/)
  assert.ok(!out.includes('"finish_reason":"stop"'), "截断答案不能补 stop")
})

test("多行 data 按事件拼接（标准 SSE 语义）", async () => {
  const text = ': keepalive\ndata: {"content":\ndata: "hello"}\n\n'
  const out = await readAll(translateSse(text))
  assert.equal(contentOf(framesOf(out)), "hello")
})

test("[ABORTED] 不是正常结束：finish_reason 必须是 length", async () => {
  const out = await readAll(translateSse(sseText({ content: "说到一半" }) + "data: [ABORTED]\n\n"))
  const frames = framesOf(out)
  assert.equal(chunks(frames).at(-1).choices[0].finish_reason, "length")
})

test("超长未终止行有 4MiB 上限：给 error 帧，不让 buf 无限增长", async () => {
  const out = await readAll(translateSse("x".repeat(4 * 1024 * 1024 + 10)))
  const error = errorOf(out)
  assert.ok(error)
  assert.match(error.message, /事件分隔符|脏流/)
})

test("整段信封前有空白时不能丢第一个字", async () => {
  const envelope = JSON.stringify({ action: "completion", taskCompletion: "ORCA 42" })
  const out = await readAll(translateSse(sseText({ content: `\n${envelope}` })))
  const content = contentOf(framesOf(out))
  assert.match(content, /ORCA 42/)
  assert.ok(content.trimStart().startsWith("ORCA 42"), "不能从 sentContent 下标切 taskCompletion")
})

test("流中之后才出现的 action 用自定义事件补发", async () => {
  const out = await readAll(translateSse(sseText({ content: "先答" }, { action: "review" })))
  assert.match(out, /event: action/)
  assert.match(out, /"action":"review"/)
})

test("上游空闲超过 idleMs：给 error 帧（不能永远等 reader）", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sseText({ content: "开头" })))
    },
  })
  const out = await readAll(translateSse(body, { idleMs: 60 }))
  const error = errorOf(out)
  assert.ok(error)
  assert.match(error.message, /空闲超时/)
  assert.equal(error.status, 504)
})
