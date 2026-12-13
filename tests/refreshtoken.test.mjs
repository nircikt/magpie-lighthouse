// 0.2.2 的根治点回归：官方长效 refreshToken（`client: "desktop"` + `<jti>.<n>.<43>`）
//
// 这些用例钉住「登录 2 小时就掉」的真正原因：
//   · exchange 必须带 client:"desktop"，否则响应里的 refreshToken 只是 accessToken 副本；
//   · 续期必须优先发 {refreshToken}，而不是 {accessToken}（后者过期后必回 SESSION_EXPIRED）；
//   · refreshToken 与 accessToken 的 jti 必须配套，否则会被上游判 INVALID_REFRESH_TOKEN；
//   · sessionOf 不能把 refreshToken 形状误当 __Secure-ot_session（否则续期必 VERIFY_USER_FAILED）；
//   · 上游断连/意外异常不许冒到宿主（Bun 宿主会整体退出）。
//
// 全部注入假 fetch，不联网。

import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import {
  exchangeWechatCode,
  looksLikeRefreshToken,
  refreshOAuthToken,
  refreshTokenFor,
} from "../src/login/wechat.mjs"
import { kindOf, refreshAccount, refreshTokenOf, sessionOf, tokenOf } from "../src/hooks/refresh.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"

process.env.LIGHTHOUSE_MIN_INTERVAL_MS = "0"

const JTI = "8f1d9c1e-0c4b-4f0a-9d2e-1a2b3c4d5e6f"
const REFRESH = `${JTI}.1.${"A".repeat(43)}`
const OTHER_JTI = "0b0b0b0b-1111-2222-3333-444444444444"
const SESSION = `${OTHER_JTI}.${"B".repeat(43)}`

/** 造一枚形状合法的 JWT（不验签）。 */
function jwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `eyJhbGciOiJIUzI1NiJ9.${b64(payload)}.c2lnbmF0dXJlMTIzNA`
}

const access = (extra = {}) =>
  jwt({ userId: "u-42", providerUsername: "阿桂", jti: JTI, exp: Math.floor(Date.now() / 1000) + 7200, ...extra })

function fakeFetch(responder) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init, body: init?.body ? JSON.parse(init.body) : null })
    const payload = responder(String(url), init)
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify(payload),
    }
  }
  impl.calls = calls
  return impl
}

afterEach(() => {
  __setHttpFetchForTest(null)
  delete process.env.LIGHTHOUSE_DEBUG_FILE
})

// ── 形状 ─────────────────────────────────────────────────────────────────

test("looksLikeRefreshToken：只认 <uuid>.<数字>.<43 字符>", () => {
  assert.equal(looksLikeRefreshToken(REFRESH), true)
  assert.equal(looksLikeRefreshToken(` ${REFRESH} `), true)
  assert.equal(looksLikeRefreshToken(SESSION), false, "43 字符 + 非数字段不算 refreshToken")
  assert.equal(looksLikeRefreshToken(access()), false, "JWT 不是 refreshToken")
  assert.equal(looksLikeRefreshToken(""), false)
  assert.equal(looksLikeRefreshToken(undefined), false)
  assert.equal(looksLikeRefreshToken(`${JTI}.1.short`), false)
})

test("refreshTokenFor：jti 不配套就丢掉", () => {
  assert.equal(refreshTokenFor(REFRESH, access()), REFRESH)
  assert.equal(refreshTokenFor(REFRESH, access({ jti: OTHER_JTI })), "", "jti 不匹配必须弃用")
  assert.equal(refreshTokenFor(access(), access()), "", "拿 accessToken 副本冒充要拒")
  assert.equal(refreshTokenFor(REFRESH, ""), "")
})

// ── 登录：exchange 必须带 client:"desktop" ───────────────────────────────

test("exchangeWechatCode：带 client=desktop 并收下长效 refreshToken", async () => {
  const token = access()
  const f = fakeFetch(() => ({
    code: 0,
    data: { accessToken: token, refreshToken: REFRESH, userId: "u-42", expiresIn: 7200, providerUsername: "阿桂" },
  }))
  const r = await exchangeWechatCode({ code: "c1", state: "s1", fetchImpl: f, base: "https://example.test" })
  assert.equal(r.accessToken, token)
  assert.equal(r.refreshToken, REFRESH)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].body.client, "desktop", "不带这个字段就永远拿不到可续期的长效凭据")
  assert.equal(f.calls[0].body.code, "c1")
})

test("exchangeWechatCode：响应里没有配套 refreshToken 时给空串，不伪造", async () => {
  const token = access()
  const f = fakeFetch(() => ({ code: 0, data: { accessToken: token, refreshToken: token, userId: "u-42" } }))
  const r = await exchangeWechatCode({ code: "c1", state: "s1", fetchImpl: f, base: "https://example.test" })
  assert.equal(r.refreshToken, "", "网页端拿到的是 access 副本，必须判空")
})

// ── 续期：优先 {refreshToken}，并吸收轮换值 ──────────────────────────────

test("refreshOAuthToken：有 refreshToken 就发 refreshToken（不发 accessToken）", async () => {
  const next = access({ jti: JTI })
  const f = fakeFetch(() => ({ data: { Response: { AccessToken: next, expiresIn: 7200 } } }))
  const r = await refreshOAuthToken(access(), { fetchImpl: f, base: "https://example.test", refreshToken: REFRESH })
  assert.equal(r.accessToken, next)
  assert.equal(r.refreshToken, REFRESH, "上游没轮换就沿用原值")
  assert.equal(r.rotated, false)
  const sent = f.calls[0].body
  assert.equal(sent.action, "OAuthRefreshToken")
  assert.deepEqual(sent.data, { refreshToken: REFRESH }, "只发 refreshToken，不发 2 小时 accessToken")
})

test("refreshOAuthToken：没有 refreshToken 时才退回发 accessToken", async () => {
  const f = fakeFetch(() => ({ data: { Response: { AccessToken: access(), expiresIn: 7200 } } }))
  await refreshOAuthToken(access(), { fetchImpl: f, base: "https://example.test" })
  assert.deepEqual(f.calls[0].body.data, { accessToken: access() })
})

test("refreshOAuthToken：上游轮换出新的 refreshToken 就换成新的", async () => {
  const nextJti = "aaaa1111-bbbb-2222-cccc-333333333333"
  const nextRefresh = `${nextJti}.2.${"C".repeat(43)}`
  const next = access({ jti: nextJti })
  const f = fakeFetch(() => ({ data: { Response: { AccessToken: next, refreshToken: nextRefresh, expiresIn: 7200 } } }))
  const r = await refreshOAuthToken(access(), { fetchImpl: f, base: "https://example.test", refreshToken: REFRESH })
  assert.equal(r.refreshToken, nextRefresh)
  assert.equal(r.rotated, true)
})

test("refreshOAuthToken：轮换值 jti 不配套时保留旧值（不把坏票写进账号）", async () => {
  const next = access({ jti: JTI })
  const bogus = `${OTHER_JTI}.9.${"D".repeat(43)}`
  const f = fakeFetch(() => ({ data: { Response: { AccessToken: next, refreshToken: bogus } } }))
  const r = await refreshOAuthToken(access(), { fetchImpl: f, base: "https://example.test", refreshToken: REFRESH })
  assert.equal(r.refreshToken, REFRESH)
  assert.equal(r.rotated, false)
})

test("refreshOAuthToken：错误信封里的 Error.Code 必须带进错误信息（否则终局判不出来）", async () => {
  const f = fakeFetch(() => ({ data: { Response: { Error: { Code: "SESSION_EXPIRED", Message: "会话已回收" } } } }))
  await assert.rejects(
    () => refreshOAuthToken(access(), { fetchImpl: f, base: "https://example.test", refreshToken: REFRESH }),
    (err) => {
      assert.match(err.message, /SESSION_EXPIRED/)
      return err.code === "EXPIRED"
    },
  )
})

// ── 分流：refreshToken > ot_session > accessToken ────────────────────────

test("sessionOf：不把 refreshToken 当成 __Secure-ot_session", () => {
  const creds = { access: access(), refresh: REFRESH, metadata: { kind: "oauth" } }
  assert.equal(sessionOf(creds), "", "refreshToken 打了 OAuthIssueAccessToken 只会 VERIFY_USER_FAILED")
  assert.equal(refreshTokenOf(creds), REFRESH)
  assert.equal(sessionOf({ access: access(), refresh: SESSION }), SESSION, "真 ot_session 仍然认")
})

test("kindOf：只有 refreshToken 的账号也是 oauth", () => {
  assert.equal(kindOf({ access: access(), refresh: REFRESH }), "oauth")
})

test("refreshAccount：有 refreshToken 时走 refreshToken 续期，并写回 metadata.refreshToken", async () => {
  const next = access()
  const f = fakeFetch(() => ({ data: { Response: { AccessToken: next, expiresIn: 7200 } } }))
  const creds = {
    access: access(),
    refresh: REFRESH,
    expires: Date.now() - 1000,
    accountId: "Lighthouse AI·阿桂",
    metadata: { kind: "oauth", refreshToken: REFRESH, openid: "u-42" },
  }
  const out = await refreshAccount(creds, { fetchImpl: f, base: "https://example.test" })
  assert.equal(out.access, next)
  assert.equal(out.refresh, REFRESH)
  assert.equal(out.metadata.refreshToken, REFRESH)
  assert.equal(out.metadata.openid, "u-42", "合并语义：旧 metadata 不能被抹掉")
  assert.equal(out.signIn, undefined)
  assert.deepEqual(f.calls[0].body.data, { refreshToken: REFRESH })
})

test("refreshAccount：refreshToken 被拒（真终局）→ expired", async () => {
  const f = fakeFetch(() => ({ data: { Response: { Error: { Code: "SESSION_EXPIRED", Message: "expired" } } } }))
  const creds = { access: access(), refresh: REFRESH, expires: Date.now() - 1000, metadata: { kind: "oauth" } }
  await assert.rejects(() => refreshAccount(creds, { fetchImpl: f, base: "https://example.test" }), (e) => e.signIn === "expired")
})

test("refreshAccount：老账号（无长效凭据）续期被拒但 JWT 还没过期 → kept，不打死账号", async () => {
  const f = fakeFetch(() => ({ data: { Response: { Error: { Code: "SESSION_EXPIRED" } } } }))
  const live = access({ exp: Math.floor(Date.now() / 1000) + 3600 })
  const creds = { access: live, refresh: live, expires: Date.now() + 3600_000, metadata: { kind: "oauth" } }
  const out = await refreshAccount(creds, { fetchImpl: f, base: "https://example.test" })
  assert.equal(out.signIn, "kept")
  assert.equal(out.metadata.lastRefreshError.code, "SESSION_EXPIRED_UNRENEWABLE")
  assert.equal(out.access, live, "还能用的 token 不能被清掉")
})

test("refreshAccount：老账号 JWT 已过期，续期被拒 → expired", async () => {
  const f = fakeFetch(() => ({ data: { Response: { Error: { Code: "SESSION_EXPIRED" } } } }))
  const dead = access({ exp: Math.floor(Date.now() / 1000) - 60 })
  const creds = { access: dead, refresh: dead, expires: Date.now() - 60_000, metadata: { kind: "oauth" } }
  await assert.rejects(() => refreshAccount(creds, { fetchImpl: f, base: "https://example.test" }), (e) => e.signIn === "expired")
})

test("refreshAccount：什么都没得续 → 原样返回，不改 signIn", async () => {
  const out = await refreshAccount({ type: "oauth", metadata: { kind: "oauth" } })
  assert.equal(out.signIn, undefined)
  assert.equal(tokenOf(out), "")
})

// ── 宿主存活：任何异常都不许从 fetch 冒出去（Bun 宿主会整体退出） ────────

/** 宿主实际拿到的凭据形状（`type: "success"` 是 methods 的约定字段）。 */
const OAUTH_CREDS = () => ({
  type: "success",
  access: access(),
  refresh: REFRESH,
  expires: Date.now() + 3600_000,
  accountId: "Lighthouse AI·阿桂",
  uid: "u-42",
  metadata: { kind: "oauth", refreshToken: REFRESH, openid: "u-42" },
})

test("loader.fetch：上游 socket hang up → 502，不 reject（插件宿主不会退出）", async () => {
  __setHttpFetchForTest(async () => {
    throw new Error("socket hang up")
  })
  const hook = loaderHook({}, { minIntervalMs: 0 })
  const { fetch } = await hook(async () => OAUTH_CREDS())
  const res = await fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm", messages: [{ role: "user", content: "hi" }], stream: true }),
  })
  assert.equal(res.status, 502)
  const payload = await res.json()
  // 连接级错误由 handleChat 的重试兜住（unreachable），冒到最外层的才会是 reset —— 两者都是 5xx 而不是退出
  assert.match(payload.error.code, /^upstream_(reset|unreachable)$/)
})

test("loader.fetch：上游响应对象坏掉（读头抛错）→ 502，不 reject", async () => {
  __setHttpFetchForTest(async () => ({
    ok: true,
    status: 200,
    // 头部访问器直接抛 —— 模拟被上游中途断连后的畸形 Response
    get headers() {
      throw new Error("other side closed")
    },
    text: async () => "",
  }))
  const hook = loaderHook({}, { minIntervalMs: 0 })
  const { fetch } = await hook(async () => OAUTH_CREDS())
  const res = await fetch("https://placeholder.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "glm", messages: [{ role: "user", content: "hi" }], stream: true }),
  })
  assert.equal(res.status, 502)
  const payload = await res.json()
  assert.match(payload.error.code, /^upstream_/)
})
