// tests/envelope.test.mjs —— 上游 ACP 动作信封的剥离
//
// 实测形态（kimi-k3 看图时）：
//   content 增量先把正文吐完，末尾再挂一个 {"action":"completion",…,"taskCompletion":"…"}
//   原样透给 OpenAI 客户端 = 用户看到带花括号的 JSON。
import assert from "node:assert/strict"
import { test } from "node:test"

import { isActionEnvelope, stripAnswerEnvelope, stripTrailingEnvelope, translateSse, unwrapAnswer } from "../src/wire.mjs"

const ENV_OBJ = (text) => `{"action":"completion","ph_1":"--","taskCompletion":${JSON.stringify(text)}}`

/** 直接读 ReadableStream（Response 会要求字节块，我们这里流的是字符串） */
async function readAll(stream) {
  const reader = stream.getReader()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += value
  }
  return out
}

test("isActionEnvelope：必须是 action + taskCompletion（大小写都认），不认普通对象", () => {
  assert.equal(isActionEnvelope({ action: "completion", taskCompletion: "x" }), true)
  assert.equal(isActionEnvelope({ Action: "review", TaskCompletion: "x" }), true)
  // 只有 action 的普通 JSON 不是信封：不能因为模型回答了 {"action":"restart"} 就砍掉
  assert.equal(isActionEnvelope({ action: "completion" }), false)
  assert.equal(isActionEnvelope({ foo: "bar" }), false)
  assert.equal(isActionEnvelope([]), false)
  assert.equal(isActionEnvelope(null), false)
})

test("unwrapAnswer：整段是信封 → 取出 taskCompletion", () => {
  assert.equal(unwrapAnswer(ENV_OBJ("ORCA 42")), "ORCA 42")
  assert.equal(unwrapAnswer(`\`\`\`json\n${ENV_OBJ("ORCA 42")}\n\`\`\``), "ORCA 42")
  assert.equal(unwrapAnswer('{"Action":"completion","TaskCompletion":"n"}'), "n")
})

test("unwrapAnswer：不是信封就原样返回（模型自己写的花括号不能动）", () => {
  const prose = '{"name":"x"} 这是 JSON 示例'
  assert.equal(unwrapAnswer(prose), prose)
  assert.equal(unwrapAnswer("纯文本回答"), "纯文本回答")
  // 正常回答里出现 action 字段（不是上游信封）不能被吃掉
  assert.equal(stripAnswerEnvelope('配置示例：\n{"action":"restart"}'), '配置示例：\n{"action":"restart"}')
})

test("尾部 ask/review 信封：保留正文并接上问题，不把 JSON 透给用户", () => {
  const out = stripAnswerEnvelope('答案在这\n{"action":"ask","question":"要继续吗？"}')
  assert.match(out, /答案在这/)
  assert.match(out, /要继续吗/)
  assert.doesNotMatch(out, /\{"action"/)
})

test("stripTrailingEnvelope：正文 + 尾部信封 → 只留正文", () => {
  assert.equal(stripTrailingEnvelope(`ORCA 42${ENV_OBJ("ORCA 42")}`), "ORCA 42")
  assert.equal(stripTrailingEnvelope(`答案在这\n\`\`\`json\n${ENV_OBJ("x")}\n\`\`\``), "答案在这")
})

test("stripTrailingEnvelope：只有信封没有正文 → 不动（交给 unwrapAnswer）", () => {
  const only = ENV_OBJ("ORCA 42")
  assert.equal(stripTrailingEnvelope(only), only)
})

test("stripAnswerEnvelope：两条路都能走通", () => {
  assert.equal(stripAnswerEnvelope(ENV_OBJ("A")), "A")
  assert.equal(stripAnswerEnvelope(`B${ENV_OBJ("B")}`), "B")
  assert.equal(stripAnswerEnvelope("C"), "C")
})

/** 把若干 SSE 帧拼成一个 Response，模拟上游 */
function sseResponse(frames) {
  const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n"
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

test("流式：正文后面的信封不会流给客户端（收尾时被砍掉）", async () => {
  const frames = [
    { content: "ORCA " },
    { content: "42" },
    { content: ENV_OBJ("ORCA 42") },
  ]
  const stream = translateSse(sseResponse(frames), { model: "kimi-k3" })
  const text = await readAll(stream)
  const chunks = text
    .split("\n\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => {
      try {
        return JSON.parse(l.slice(6))?.choices?.[0]?.delta?.content ?? ""
      } catch {
        return ""
      }
    })
    .join("")
  assert.equal(chunks, "ORCA 42")
  assert.ok(!chunks.includes("taskCompletion"), "信封不能出现在流里")
})

test("流式：正文很短（少于保留窗口）也能完整发出去", async () => {
  const stream = translateSse(sseResponse([{ content: "hi" }]), { model: "kimi-k3" })
  const text = await readAll(stream)
  assert.ok(text.includes('"hi"'), "短回答不能因为保留窗口而丢字")
})

test("流式：围栏包着的信封也不会漏出来（模型爱把 JSON 当代码块写）", async () => {
  const frames = [
    { content: "```json\n" },
    { content: ENV_OBJ("ORCA 42") },
    { content: "\n```" },
  ]
  const out = await readAll(translateSse(sseResponse(frames), { model: "kimi-k3" }))
  const text = out
    .split("\n\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => {
      try {
        return JSON.parse(l.slice(6))?.choices?.[0]?.delta?.content ?? ""
      } catch {
        return ""
      }
    })
    .join("")
  assert.equal(text, "ORCA 42", "围栏和信封都不能出现在输出里")
})
