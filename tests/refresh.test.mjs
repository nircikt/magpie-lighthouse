// refresh.mjs 的纯单元测试 —— 不联网（fetch 全部注入假实现）。
//
// 重点：**合并语义**。宿主拿返回值覆盖账号记录，只给新字段就会把 metadata 抹掉，
// 表现是「续期成功后账号变成 Signed in (hash)」。

import test from "node:test"
import assert from "node:assert/strict"

import {
  REFRESH_LEAD_GUARD_MS,
  expiryOf,
  kindOf,
  mergeCreds,
  refreshAccount,
  refreshHook,
  sessionOf,
  tokenOf,
} from "../src/hooks/refresh.mjs"

const SESSION = `8f1d9c1e-0c4b-4f0a-9d2e-1a2b3c4d5e6f.${"B".repeat(43)}`
const SKEY = "AbCdEfGh1234567890XyZ"
const UIN = "o1234567890"

/** 造一枚形状合法的 JWT（不验签，只要求 `eyJ…` 三段式）。 */
function jwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `eyJhbGciOiJIUzI1NiJ9.${b64(payload)}.c2lnbmF0dXJlMTIzNA`
}

/**
 * 假 fetch：记录每次调用，按 responder 返回 JSON。
 * @param {(url: string) => unknown} responder
 */
function fakeFetch(responder) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    const payload = responder(String(url))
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

function oauthCreds({ expires, session = SESSION, access } = {}) {
  const token = access ?? jwt({ userId: "u-42", providerUsername: "阿桂", exp: Math.floor(Date.now() / 1000) + 7200 })
  return {
    access: token,
    refresh: session,
    expires: expires ?? Date.now() - 1000,
    accountId: "Lighthouse AI·u-42",
    uid: "u-42",
    metadata: { kind: "oauth", ot_session: session, openid: "u-42", userId: "u-42", nickname: "阿桂" },
  }
}

// ── 形状/钩子 ────────────────────────────────────────────────────────────

test("refreshHook 返回 async 函数（SPEC: async (creds) => creds）", async () => {
  const hook = refreshHook()
  assert.equal(typeof hook, "function")
  // 剩 2 小时 → 走「还新鲜」的短路分支，保证这条测试不发网络请求（测试铁律：不联网）
  const out = await hook(oauthCreds({ expires: Date.now() + 2 * 60 * 60 * 1000 }), undefined)
  assert.equal(typeof out, "object")
  assert.ok(out && !Array.isArray(out))
})

test("refreshHook 兼容宿主传 getter（历史上两种写法都出现过）", async () => {
  const hook = refreshHook()
  const out = await hook(async () => ({ access: "x", expires: 0 }))
  assert.equal(typeof out, "object")
})

// ── oauth：用 ot_session 换新 JWT ────────────────────────────────────────

test("oauth 且已过期 → 调 OAuthIssueAccessToken，合并出新 access/expires，旧 metadata 不丢", async () => {
  const fresh = jwt({ userId: "u-42", exp: Math.floor(Date.now() / 1000) + 7199 })
  const fetchImpl = fakeFetch((url) => {
    assert.match(url, /OAuthIssueAccessToken/, "续期必须打在换 token 那个接口上")
    return { code: 0, data: { Response: { AccessToken: fresh } } }
  })

  const old = oauthCreds()
  const out = await refreshAccount(old, { fetchImpl })

  assert.equal(fetchImpl.calls.length, 1)
  // 请求只带长期凭证这一个 cookie
  assert.match(String(fetchImpl.calls[0].init.headers.cookie), /__Secure-ot_session=/)
  // 合并语义：新值
  assert.equal(out.access, fresh)
  assert.ok(out.expires > Date.now())
  // 合并语义：旧值一个都不能少（loader 随时要用）
  assert.equal(out.metadata.ot_session, SESSION)
  assert.equal(out.metadata.openid, "u-42")
  assert.equal(out.metadata.kind, "oauth")
  assert.equal(out.metadata.nickname, "阿桂")
  assert.equal(out.refresh, SESSION, "refresh 必须保留长期凭证，否则下次续期没料")
  assert.equal(out.uid, "u-42")
  // 不能就地改旧对象
  assert.notEqual(out.access, old.access)
})

test("oauth 且 JWT 还有 2 小时 → 不动网络，原样返回", async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error("不该发请求")
  })
  const old = oauthCreds({ expires: Date.now() + 2 * 60 * 60 * 1000 })
  const out = await refreshAccount(old, { fetchImpl })
  assert.equal(fetchImpl.calls.length, 0)
  assert.deepEqual(out, old)
})

test("宿主提前 30 分钟调过来 → 必须真的续（否则永远续不上）", async () => {
  // auth.mjs 的 refreshLead 默认 30 分钟：那一次调用时剩余 30 分钟，
  // 如果「还新鲜就跳过」的阈值小于 30 分钟，续期就永远不会发生。
  const fetchImpl = fakeFetch(() => ({
    data: { Response: { AccessToken: jwt({ userId: "u-42", exp: Math.floor(Date.now() / 1000) + 7200 }) } },
  }))
  const old = oauthCreds({ expires: Date.now() + 30 * 60 * 1000 })
  await refreshAccount(old, { fetchImpl })
  assert.equal(fetchImpl.calls.length, 1)
  assert.ok(REFRESH_LEAD_GUARD_MS > 30 * 60 * 1000, "阈值必须大于宿主的 refreshLead")
})

test("force: true → 即使还新鲜也续", async () => {
  const fresh = jwt({ userId: "u-42", exp: Math.floor(Date.now() / 1000) + 7200 })
  const fetchImpl = fakeFetch(() => ({ data: { Response: { AccessToken: fresh } } }))
  const old = oauthCreds({ expires: Date.now() + 3600_000 })
  const out = await refreshAccount(old, { fetchImpl, force: true })
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(out.access, fresh)
})

// ── cookie：无法续期，原样返回（不许伪造） ───────────────────────────────

test("cookie 凭据 → 不发请求、原样返回，且不编造 expires", async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error("不该发请求")
  })
  const old = {
    access: `uin=${UIN}; skey=${SKEY}`,
    refresh: `uin=${UIN}; skey=${SKEY}`,
    expires: 0,
    accountId: `Lighthouse AI·控制台 ${UIN}`,
    uid: `lighthouse:uin:${UIN}`,
    metadata: { kind: "cookie", uin: UIN, skey: SKEY },
  }
  const out = await refreshAccount(old, { fetchImpl })
  assert.equal(fetchImpl.calls.length, 0)
  assert.deepEqual(out, old)
  assert.equal(out.expires, 0, "控制台会话没有到期时间戳，不许编一个")
})

test("既没 session 也没 JWT → 原样返回（让 loader 去报未登录）", async () => {
  const old = { access: "", refresh: "", expires: 0, metadata: {} }
  const out = await refreshAccount(old, { fetchImpl: fakeFetch(() => ({})) })
  assert.deepEqual(out, old)
})

// ── 失败路径：不伪造、不误标 ─────────────────────────────────────────────

test("上游明确失效（VERIFY_*）→ 抛错且 signIn: expired", async () => {
  const fetchImpl = fakeFetch(() => ({
    data: { Response: { Error: { Code: "VERIFY_SKEY_UIN_FAILED", Message: "verify failed" } } },
  }))
  await assert.rejects(
    () => refreshAccount(oauthCreds(), { fetchImpl }),
    (err) => {
      assert.equal(err.signIn, "expired")
      assert.match(err.message, /失效|重新扫码/)
      return true
    },
  )
})

test("上游报 NEED_UIN_AND_SKEY → 同样算登录失效", async () => {
  const fetchImpl = fakeFetch(() => ({ data: { Response: { Error: { Message: "NEED_UIN_AND_SKEY" } } } }))
  await assert.rejects(() => refreshAccount(oauthCreds(), { fetchImpl }), (err) => err.signIn === "expired")
})

test("网络炸了 → 不抛、不伪造 token，标 kept（账号保留）", async () => {
  const fetchImpl = async () => {
    throw new Error("ECONNRESET")
  }
  const old = oauthCreds()
  const out = await refreshAccount(old, { fetchImpl })
  // 关键：凭据一个字段都不能被替换
  assert.equal(out.access, old.access)
  assert.equal(out.refresh, old.refresh)
  assert.equal(out.expires, old.expires)
  assert.equal(out.metadata.kind, "oauth")
  // 但必须显式告诉宿主「别踢人」
  assert.equal(out.signIn, "kept")
  assert.equal(out.metadata.lastRefreshError.code, "REFRESH_FAILED")
})

test("上游返回别的原因（如 5xx 文案）→ 不标 expired，标 kept", async () => {
  const fetchImpl = fakeFetch(() => ({ data: { Response: { Error: { Message: "internal error, try later" } } } }))
  const old = oauthCreds()
  const out = await refreshAccount(old, { fetchImpl })
  assert.equal(out.access, old.access)
  assert.equal(out.refresh, old.refresh)
  assert.equal(out.signIn, "kept")
  assert.equal(out.metadata.lastRefreshError.code, "REFRESH_FAILED")
})

// ── 合并语义（本文件的铁律） ─────────────────────────────────────────────

test("mergeCreds：只给新字段不会覆盖旧字段", () => {
  const old = {
    access: "old",
    expires: 1,
    accountId: "卡片名",
    uid: "u-1",
    metadata: { kind: "oauth", openid: "u-1", uin: UIN, skey: SKEY, note: "keep me" },
  }
  const merged = mergeCreds(old, { access: "new", expires: 2 })
  assert.equal(merged.access, "new")
  assert.equal(merged.expires, 2)
  // 必须保住
  assert.equal(merged.accountId, "卡片名")
  assert.equal(merged.uid, "u-1")
  assert.deepEqual(merged.metadata, old.metadata)
})

test("mergeCreds：空串 / undefined 视为「这次没给新值」，不是清空", () => {
  const old = { access: "old", refresh: "keep", metadata: { openid: "u-1", nickname: "阿桂" } }
  const merged = mergeCreds(old, { access: "", refresh: undefined, metadata: { nickname: "" } })
  assert.equal(merged.access, "old")
  assert.equal(merged.refresh, "keep")
  assert.equal(merged.metadata.nickname, "阿桂")
  assert.equal(merged.metadata.openid, "u-1")
})

test("mergeCreds：metadata 深合并一层，旧键不被抹掉", () => {
  const merged = mergeCreds({ metadata: { uin: UIN, skey: SKEY } }, { metadata: { expires: 123 } })
  assert.deepEqual(merged.metadata, { uin: UIN, skey: SKEY, expires: 123 })
})

test("mergeCreds 不改旧对象", () => {
  const old = { access: "old", metadata: { openid: "u-1" } }
  mergeCreds(old, { access: "new", metadata: { extra: 1 } })
  assert.equal(old.access, "old")
  assert.deepEqual(old.metadata, { openid: "u-1" })
})

// ── 分流与派生 ───────────────────────────────────────────────────────────

test("kindOf：显式 metadata.kind 优先，其次按形状反推", () => {
  assert.equal(kindOf({ metadata: { kind: "cookie", uin: UIN, skey: SKEY } }), "cookie")
  assert.equal(kindOf({ refresh: SESSION, metadata: {} }), "oauth")
  assert.equal(kindOf({ metadata: { uin: UIN, skey: SKEY } }), "cookie")
  assert.equal(kindOf({ access: jwt({ userId: "u" }) }), "oauth")
  assert.equal(kindOf({}), "unknown")
})

test("sessionOf / tokenOf：不把控制台 cookie 串误当 session", () => {
  assert.equal(sessionOf({ refresh: SESSION }), SESSION)
  assert.equal(sessionOf({ refresh: `uin=${UIN}; skey=${SKEY}` }), "")
  const token = jwt({ userId: "u" })
  assert.equal(tokenOf({ access: token }), token)
  assert.equal(tokenOf({ access: "not-a-jwt" }), "")
})

test("expiryOf：没有 expires 时从 JWT 的 exp 推（秒 → 毫秒）", () => {
  const exp = 1893456000
  assert.equal(expiryOf({ access: jwt({ exp }) }), exp * 1000)
  assert.equal(expiryOf({ expires: 42 }), 42)
  assert.equal(expiryOf({}), 0)
})

test("第二代链路（只有 JWT，没有 ot_session）→ 走 OAuthRefreshToken", async () => {
  const fresh = jwt({ userId: "u-9", exp: Math.floor(Date.now() / 1000) + 7000 })
  const fetchImpl = fakeFetch((url) => {
    assert.match(url, /OAuthRefreshToken/)
    return { data: { Response: { AccessToken: fresh } } }
  })
  const old = {
    access: jwt({ userId: "u-9", exp: 1 }),
    refresh: jwt({ userId: "u-9", exp: 1 }),
    expires: Date.now() - 10_000,
    metadata: { kind: "oauth" },
  }
  const out = await refreshAccount(old, { fetchImpl })
  assert.equal(fetchImpl.calls.length, 1)
  assert.equal(out.access, fresh)
  assert.equal(out.metadata.kind, "oauth")
})
