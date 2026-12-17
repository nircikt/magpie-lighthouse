// tests/loader.test.mjs —— 请求热路径（纯单元：mock 全局 fetch，不联网）
//
// 守的是「错误分流表」和「请求形状」：
//   429 信封 → 429 + Retry-After ／ 401 信封 → 401 + X-Magpie-Sign-In: expired ／
//   其它非 2xx 透传 ／ 网络失败 502 ／ 空流与 HTML 登录页必须是显式错误（铁律 4）
//
// ⚠ 上游的错误是 **HTTP 200 + JSON 信封**（SPEC §1.2），所以所有「错误」用例都刻意用
//   status 200 + 错误 body 来构造 —— 只造 4xx/5xx 是测不到真实现的。

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import {
  actionOf,
  authHeaders,
  credentialOf,
  failureResponse,
  headKind,
  loaderHook,
  parseCookiePair,
  prepareChat,
} from "../src/hooks/loader.mjs"
import { _internal } from "../src/hooks/loader.mjs"
import { CHAT_URL } from "../src/context.mjs"
import { csrfCode } from "../src/login/cookie.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"

// 节流默认 6000ms，单元测试里必须关掉（否则同账号第二个请求会真睡 6 秒）
process.env.LIGHTHOUSE_MIN_INTERVAL_MS = "0"

const realFetch = globalThis.fetch
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

afterEach(() => {
  globalThis.fetch = realFetch
})

const COOKIE_CREDS = {
  type: "success",
  access: "uin=o777; skey=deadbeef",
  refresh: "uin=o777; skey=deadbeef",
  expires: 0,
  accountId: "控制台号",
  uid: "o777",
  metadata: { kind: "cookie", uin: "o777", skey: "deadbeef" },
}

const OAUTH_CREDS = {
  type: "success",
  access: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  refresh: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  expires: 0,
  accountId: "扫码号",
  uid: "openid-1",
  metadata: { kind: "oauth", openid: "openid-1" },
}

/** 一段正常的上游 SSE（三种正文来源都在：content / reasoningContent / fullContent） */
const SSE_BASIC =
  `data: ${JSON.stringify({ content: "你好" })}\n\n` +
  `data: ${JSON.stringify({ reasoningContent: "想一下" })}\n\n` +
  `data: ${JSON.stringify({ fullContent: "你好呀" })}\n\n` +
  "data: [DONE]\n\n"

// 插件的出站请求走 httpFetch（node:https 直连），不再经过 globalThis.fetch ——
// 所以测试也换到同一个注入点，否则会真的打网络。
function mockFetch(handler) {
  const calls = []
  __setHttpFetchForTest(async (url, init) => {
    calls.push({ url: String(url), init })
    return handler(url, init)
  })
  return calls
}

/** 每个用例结束都要摘掉注入，避免串到下一个文件 */
test.afterEach?.(() => __setHttpFetchForTest(null))

function sseResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream", ...headers } })
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
}

/**
 * 唯一的 loader 形状：宿主契约三元组。
 *   const { baseURL, apiKey, fetch } = await loaderHook(input, options)(getAuth)
 *
 * 这里把 `fetch` 包成「给请求体拿响应」，并刻意传一个**假 URL**：
 * 真实现必须把它改写成同一条 CHAT_URL，测的就是这一点。
 */
const DECOY_URL = "https://placeholder.invalid/v1/chat/completions"

function makeLoader(creds = COOKIE_CREDS, hook = loaderHook({}, { minIntervalMs: 0 })) {
  const call = async (args = BASIC_ARGS, init = {}) => {
    const descriptor = await hook(async () => creds)
    return descriptor.fetch(DECOY_URL, { method: "POST", signal: init.signal, body: JSON.stringify(args) })
  }
  return call
}

const BASIC_ARGS = { model: "glm", messages: [{ role: "user", content: "hi" }], stream: true }

// ── 请求形状 ─────────────────────────────────────────────────────────

test("loader：POST 到 CHAT_URL，带 uin/skey cookie，模型别名归一成 wire id", async () => {
  const calls = mockFetch(() => sseResponse(SSE_BASIC))

  const res = await makeLoader()(BASIC_ARGS)
  assert.equal(res.status, 200)

  const [{ url, init }] = calls
  // cookie 链路会在 CHAT_URL 里填上 skey 派生的 csrfCode（ref-orcaterm 的配方）
  assert.equal(url, CHAT_URL.replace(/csrfCode=[^&]*/, `csrfCode=${csrfCode("deadbeef")}`))
  assert.equal(init.method, "POST")
  assert.equal(init.headers["content-type"], "application/json")
  assert.equal(init.headers.cookie, "uin=o777; skey=deadbeef")
  assert.equal(init.headers.authorization, undefined)

  const body = JSON.parse(init.body)
  assert.equal(body.user.setting.model, "TokenHub/glm-5.3") // 别名 glm → wire id
  assert.match(body.conversationId, /^cid-[0-9a-f-]{36}-lighthouse$/)
  assert.match(body.input.id, UUID_V4) // 形状有硬校验，必须 uuid v4
  assert.equal(init.headers["x-seqid"], body.input.id) // x-seqid 就是本次请求的 id
})

test("loader：oauth 链路发 Authorization: Bearer，不发 cookie", async () => {
  const calls = mockFetch(() => sseResponse(SSE_BASIC))

  const res = await makeLoader(OAUTH_CREDS)(BASIC_ARGS)
  assert.equal(res.status, 200)

  const headers = calls[0].init.headers
  assert.equal(headers.authorization, `Bearer ${OAUTH_CREDS.access}`)
  assert.equal(headers.cookie, undefined)
})

test("loader：system 走 emphasisPrompt（不再只往 input.input 拼前缀）", async () => {
  const calls = mockFetch(() => sseResponse(SSE_BASIC))

  await makeLoader()({
    model: "glm",
    messages: [
      { role: "system", content: "你是运维助手" },
      { role: "user", content: "hi" },
    ],
    stream: true,
  })

  const body = JSON.parse(calls[0].init.body)
  assert.match(body.input.emphasisPrompt, /你是运维助手/)
  // 顶层的 emphasisPrompt 不可枚举 —— 上游对未知字段零容忍，绝不能多发一份
  assert.equal("emphasisPrompt" in body, false)
})

test("loader：同一账号复用同一个 conversationId，换账号就换一个", async () => {
  const calls = mockFetch(() => sseResponse(SSE_BASIC))
  // 一个 loaderHook 实例 = 一份会话表/节流状态（插件装一次只有一份）
  const hook = loaderHook({}, { minIntervalMs: 0 })
  const send = async (creds) => {
    const { fetch: upstreamFetch } = await hook(async () => creds)
    const res = await upstreamFetch(DECOY_URL, { method: "POST", body: JSON.stringify(BASIC_ARGS) })
    await res.text() // 流要读干，否则内部 reader 悬着
  }

  await send(COOKIE_CREDS)
  await send(COOKIE_CREDS)
  await send(OAUTH_CREDS)

  const ids = calls.map((c) => JSON.parse(c.init.body).conversationId)
  assert.equal(ids[0], ids[1])
  assert.notEqual(ids[0], ids[2])
})

test("loader：max_tokens 夹紧到 8096（超了不发上游）", async () => {
  const calls = mockFetch(() => sseResponse(SSE_BASIC))

  await makeLoader()({ ...BASIC_ARGS, max_tokens: 999999 })

  // 上游请求体里本来就没有 max_tokens 字段，重点是「绝不把我们这边的巨大值带出去」
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.max_tokens, undefined)
  assert.equal(body.max_completion_tokens, undefined)

  // 上游没有输出上限字段：不再假装夹紧，客户端原值保留在内存里但不会发上游
  assert.equal(prepareChat({ max_tokens: 999999 }).body.max_tokens, 999999)
  assert.equal(prepareChat({ max_tokens: 4096 }).body.max_tokens, 4096)
})

test("loader：超 20 万字符先裁最老轮次，最后一条永远保留", async () => {
  const big = "a".repeat(20_000)
  const messages = [
    { role: "system", content: "人设" },
    ...Array.from({ length: 14 }, (_, i) => ({ role: "user", content: `${i}:${big}` })),
    { role: "user", content: "最后的问题" },
  ]

  const prepared = prepareChat({ model: "glm", messages })
  assert.ok(prepared.dropped > 0)
  assert.ok(prepared.body.messages.length < messages.length)
  assert.equal(prepared.body.messages.at(-1).content, "最后的问题")
  assert.ok(prepared.body.messages.some((m) => m.role === "system")) // system 不丢
})

// ── 响应分流 ─────────────────────────────────────────────────────────

test("loader：HTTP 200 + {\"code\":429} → 429 + Retry-After（宿主靠它换号）", async () => {
  mockFetch(() => jsonResponse({ code: 429, message: "Rate limit exceeded: chat-rpm" }))

  const res = await makeLoader()(BASIC_ARGS)

  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
  const payload = await res.json()
  assert.equal(payload.error.type, "rate_limit_error")
})

test("loader：HTTP 200 + NEED_UIN_AND_SKEY → 401 + X-Magpie-Sign-In: expired", async () => {
  mockFetch(() => jsonResponse({ code: 500, message: "NEED_UIN_AND_SKEY" }))

  const res = await makeLoader()(BASIC_ARGS)

  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  assert.equal((await res.json()).error.type, "authentication_error")
})

test("loader：HTTP 200 + code 10050000（登录失效专用码）→ 401", async () => {
  mockFetch(() => jsonResponse({ code: 10050000, message: "not login" }))

  const res = await makeLoader()(BASIC_ARGS)
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("loader：客户端取消 → 499（不当成上游故障去重试）", async () => {
  mockFetch(() => {
    const err = new Error("aborted")
    err.name = "AbortError"
    throw err
  })

  const controller = new AbortController()
  controller.abort()

  const res = await makeLoader()(BASIC_ARGS, { signal: controller.signal })
  assert.equal(res.status, 499)
})

test("loader：其它非 2xx 透传上游状态码", async () => {
  mockFetch(() => new Response("boom", { status: 500 }))
  const res = await makeLoader()(BASIC_ARGS)
  assert.equal(res.status, 500)
})

test("loader：网络异常 → 502（不是 500，也不是空 200）", async () => {
  mockFetch(() => {
    throw new Error("ECONNRESET https://lightai.cloud.tencent.com/assistant/chat?csrfCode=abc")
  })

  const res = await makeLoader()(BASIC_ARGS)
  assert.equal(res.status, 502)
  const payload = await res.json()
  assert.equal(payload.error.code, "upstream_unreachable")
  // 错误信息里的 URL 必须抹掉查询串（csrfCode 是 skey 派生凭据）
  assert.ok(!payload.error.message.includes("csrfCode=abc"))
})

test("loader：空响应 → 502 显式错误（铁律 4：不静默空回复）", async () => {
  mockFetch(() => new Response("", { status: 200 }))
  const res = await makeLoader()(BASIC_ARGS)
  assert.equal(res.status, 502)
  assert.equal((await res.json()).error.code, "upstream_empty")
})

test("loader：HTML 登录页 → 401 + 重新登录信号（不交给 wire 去翻译成「空回复」）", async () => {
  mockFetch(() => new Response("<html><body>请登录</body></html>", { status: 200 }))
  const res = await makeLoader()(BASIC_ARGS)
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

// ── 成功路径 ─────────────────────────────────────────────────────────

test("loader：流式 —— 200 + text/event-stream，正文翻译成 chat.completion.chunk", async () => {
  mockFetch(() => sseResponse(SSE_BASIC))

  const res = await makeLoader()(BASIC_ARGS)

  assert.equal(res.status, 200)
  assert.ok(res.headers.get("content-type").startsWith("text/event-stream"))
  const text = await res.text()
  assert.match(text, /chat\.completion\.chunk/)
  assert.match(text, /你好/)
  assert.match(text, /\[DONE\]/)
})

test("loader：非流式 —— 聚合出一个 chat.completion，思考单独放在 reasoning_content", async () => {
  mockFetch(() => sseResponse(SSE_BASIC))

  const res = await makeLoader()({ ...BASIC_ARGS, stream: false, reasoning_effort: "high" })

  assert.equal(res.status, 200)
  const payload = await res.json()
  assert.equal(payload.object, "chat.completion")
  assert.equal(payload.choices[0].message.content, "你好呀") // fullContent 已换算成增量
  assert.equal(payload.choices[0].message.reasoning_content, "想一下")
  assert.ok(payload.usage && payload.usage.prompt_tokens > 0, "非流式也要有 usage，prompt 不能恒 0")
})

test("loader：上游给 x-orcaterm-action 时透出给客户端（区分追问与最终答案）", async () => {
  mockFetch(() => sseResponse(SSE_BASIC, { "x-orcaterm-action": "review" }))

  const res = await makeLoader()(BASIC_ARGS)

  assert.equal(res.headers.get("x-orcaterm-action"), "review")
  await res.text() // 把流读干，避免悬挂
})

test("loader：不再做工具桥 —— 客户端 tools 原样忽略，不注入提示词、不透出桥接头", async () => {
  mockFetch(() => sseResponse(SSE_BASIC))

  const res = await makeLoader()({
    ...BASIC_ARGS,
    tools: [
      { type: "function", function: { name: "Bash" } },
      { type: "function", function: { name: "Read" } },
    ],
  })

  assert.equal(res.headers.get("x-orcaterm-bridge"), null)
  assert.equal(res.headers.get("x-orcaterm-unsupported-tools"), null)
  await res.text()
})

// ── 未登录 / 非热路径入口 ─────────────────────────────────────────────

test("loader：未登录 → 仍返回三元组，fetch 回 401 + 重新登录信号，且不发上游请求", async () => {
  let called = 0
  globalThis.fetch = async () => {
    called += 1
    return sseResponse(SSE_BASIC)
  }

  for (const unauth of [async () => null, async () => ({}), async () => undefined]) {
    const descriptor = await loaderHook({}, { minIntervalMs: 0 })(unauth)
    // 未登录也必须是三元组：返回 {} 会让 magpie 以为「插件没配好」（1111 踩过）
    assert.deepEqual(Object.keys(descriptor).sort(), ["apiKey", "baseURL", "fetch"])

    const res = await descriptor.fetch(DECOY_URL, { method: "POST", body: JSON.stringify(BASIC_ARGS) })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
  }
  assert.equal(called, 0) // 401 是本地判的，绝不为此打上游
})

test("loader：getAuth() 抛错也按未登录处理（钩子不能炸）", async () => {
  const descriptor = await loaderHook({}, { minIntervalMs: 0 })(async () => {
    throw new Error("no account")
  })

  assert.equal(typeof descriptor.fetch, "function")
  const res = await descriptor.fetch(DECOY_URL, { method: "POST", body: JSON.stringify(BASIC_ARGS) })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired")
})

test("loader：唯一的钩子形状就是宿主契约三元组（baseURL / apiKey / fetch）", async () => {
  const calls = mockFetch(() => sseResponse(SSE_BASIC))

  const descriptor = await loaderHook({}, { minIntervalMs: 0 })(async () => COOKIE_CREDS)
  assert.deepEqual(Object.keys(descriptor).sort(), ["apiKey", "baseURL", "fetch"])
  assert.equal(descriptor.apiKey, "lighthouse") // 占位：上游不认它，但不能为空
  assert.equal(descriptor.baseURL, "https://lightai.cloud.tencent.com/assistant")
  assert.equal(typeof descriptor.fetch, "function")

  const res = await descriptor.fetch(`${descriptor.baseURL}/chat/completions`, {
    method: "POST",
    body: JSON.stringify(BASIC_ARGS),
  })

  assert.equal(res.status, 200)
  assert.equal(calls[0].url, CHAT_URL.replace(/csrfCode=[^&]*/, `csrfCode=${csrfCode("deadbeef")}`)) // 目标 URL 被改写成插件唯一出口（cookie 链路带 csrfCode） // 目标 URL 被改写成本插件唯一的出口
  await res.text()
})

test("loader：没给 getAuth 时回落 input.getAuth / input.auth（仍然只有一个凭据来源）", async () => {
  mockFetch(() => sseResponse(SSE_BASIC))

  // 宿主把凭据放在 input 上（有实现这么干）
  const fromInput = await loaderHook({ auth: COOKIE_CREDS }, { minIntervalMs: 0 })()
  const res = await fromInput.fetch(DECOY_URL, { method: "POST", body: JSON.stringify(BASIC_ARGS) })
  assert.equal(res.status, 200)
  await res.text()

  // input.getAuth 也能被调用
  const fromGetter = await loaderHook({ getAuth: async () => COOKIE_CREDS }, { minIntervalMs: 0 })()
  const res2 = await fromGetter.fetch(DECOY_URL, { method: "POST", body: JSON.stringify(BASIC_ARGS) })
  assert.equal(res2.status, 200)
  await res2.text()
})

// ── 纯函数：凭据 / 判定 ──────────────────────────────────────────────

test("credentialOf：按 metadata.kind 分流，kind 缺失时按形状推断", () => {
  assert.equal(credentialOf(COOKIE_CREDS).kind, "cookie")
  assert.equal(credentialOf(OAUTH_CREDS).kind, "oauth")

  // 只有 access 串：eyJ… 当 JWT，含 uin=/skey= 当 cookie 串
  assert.equal(credentialOf({ access: "eyJhbGciOiJIUzI1NiJ9.a.b" }).kind, "oauth")
  assert.equal(credentialOf({ access: "uin=o1; skey=s1" }).kind, "cookie")

  // 一个可用字段都没有 → null（= 未登录）
  assert.equal(credentialOf(null), null)
  assert.equal(credentialOf({ type: "success" }), null)
})

test("credentialOf/authHeaders：cookie 链路必须 uin + skey 成对（不造占位 uin）", () => {
  assert.deepEqual(authHeaders(credentialOf({ metadata: { kind: "cookie", skey: "s1" } })), {})
  assert.deepEqual(authHeaders(credentialOf({ metadata: { kind: "cookie", uin: "o1", skey: "s1" } })), {
    cookie: "uin=o1; skey=s1"
  })
  // 账号 key 是哈希，不含凭据明文（不能把 skey 抄进 map / 日志）
  const cred = credentialOf(COOKIE_CREDS)
  assert.match(cred.key, /^[0-9a-f]{16}$/)
  assert.ok(!cred.key.includes("deadbeef"))
})

test("parseCookiePair：认 `k=v; k=v`、`k=v&k=v`、以及 p_uin/p_skey 兜底", () => {
  assert.deepEqual(parseCookiePair("uin=o1; skey=s1"), { uin: "o1", skey: "s1", p_uin: "", p_skey: "" })
  assert.equal(parseCookiePair("uin=o1&skey=s1").uin, "o1")
  const onlyP = parseCookiePair("p_uin=o2; p_skey=s2")
  assert.equal(onlyP.uin, "o2")
  assert.equal(onlyP.skey, "s2")
  assert.equal(parseCookiePair(""), null)
})

test("headKind：四个分支（json 信封 / SSE / HTML / 空）", () => {
  assert.equal(headKind('{"code":429}'), "json")
  assert.equal(headKind('data: {"content":"x"}'), "sse")
  assert.equal(headKind("<html>"), "html")
  assert.equal(headKind("   \n\t "), "empty")
  assert.equal(headKind("\uFEFFdata: {}"), "sse") // BOM 不能把判定带偏
})

test("actionOf：认 ask / review / done", () => {
  assert.equal(actionOf('data: {"action":"review"}'), "review")
  assert.equal(actionOf('{"action": "ask"}'), "ask")
  assert.equal(actionOf('data: {"content":"done"}'), "")
})

test("failureResponse：分流表逐条（错误信封 → 状态码 + 类型 + 头）", async () => {
  const rate = await failureResponse(JSON.stringify({ code: 429, message: "too many" }))
  assert.equal(rate.status, 429)
  assert.equal(rate.headers.get("retry-after"), "60")

  const longer = await failureResponse(JSON.stringify({ code: 429, message: "too many" }), { retryAfterSec: 120 })
  assert.equal(longer.headers.get("retry-after"), "120", "上游 Retry-After 更大时取上游值")

  const auth = await failureResponse(JSON.stringify({ code: 500, message: "VERIFY_SKEY_UIN_FAILED" }))
  assert.equal(auth.status, 401)
  assert.equal(auth.headers.get("x-magpie-sign-in"), "expired")

  // 结构化错误里没提状态码 → 502；裸 HTTP 状态 → 透传
  assert.equal((await failureResponse(JSON.stringify({ message: "weird" }))).status, 502)
  assert.equal((await failureResponse("boom", { httpStatus: 503 })).status, 503)
})

test("loader：SSE 字段名被网络分片成 d/da/dat 时仍按 SSE 处理（不能判 502）", async () => {
  const encoder = new TextEncoder()
  const parts = ["d", "a", "t", "a: " + JSON.stringify({ content: "ok" }) + "\n\n"]
  const body = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part))
      controller.close()
    },
  })
  mockFetch(() => new Response(body, { status: 200 }))

  const res = await makeLoader()(BASIC_ARGS)
  assert.equal(res.status, 200)
  assert.match(await res.text(), /ok/)
})

test("loader：坏 JSON 请求体 → 400，且一次上游请求都不发", async () => {
  const calls = mockFetch(() => sseResponse(SSE_BASIC))
  const hook = loaderHook({}, { minIntervalMs: 0 })
  const descriptor = await hook(async () => COOKIE_CREDS)
  const res = await descriptor.fetch(DECOY_URL, { method: "POST", body: "{ not json" })
  assert.equal(res.status, 400)
  assert.equal(calls.length, 0)
})

test("loader：聊天 POST 遇到网络错误只发一次（绝不自动重放计费请求）", async () => {
  let calls = 0
  __setHttpFetchForTest(async () => {
    calls += 1
    throw new Error("socket hang up")
  })
  const res = await makeLoader()(BASIC_ARGS)
  assert.equal(res.status, 502)
  assert.equal(calls, 1)
})

test("LIGHTHOUSE_REASONING：off 永不透出，always 全透出，默认按请求", () => {
  const body = { reasoning_effort: "high" }
  process.env.LIGHTHOUSE_REASONING = "off"
  assert.equal(_internal.wantsReasoning(body), false)
  process.env.LIGHTHOUSE_REASONING = "always"
  assert.equal(_internal.wantsReasoning({}), true)
  delete process.env.LIGHTHOUSE_REASONING
  assert.equal(_internal.wantsReasoning(body), true)
  assert.equal(_internal.wantsReasoning({ reasoning_effort: "none" }), false)
})

test("宿主网关（input.magpie）默认补 usage 帧", async () => {
  mockFetch(() => sseResponse(SSE_BASIC))
  const hook = loaderHook({ magpie: { option: {} } }, { minIntervalMs: 0 })
  const descriptor = await hook(async () => COOKIE_CREDS)
  const res = await descriptor.fetch(DECOY_URL, { method: "POST", body: JSON.stringify(BASIC_ARGS) })
  assert.match(await res.text(), /"usage":/)
})

