// methods.mjs 的纯单元测试 —— 不联网、不启浏览器（浏览器与 fetch 全部注入）。
//
// 重点：
//   1. **形状**必须和宿主契约一字不差（type / label / authorize，callback 的返回字段）。
//   2. `authorize()` 必须立刻返回 —— 在这条路径上 await 用户动作会和宿主双向死锁。
//   3. `callback()` 的返回里 `refresh` 必须存在（缺了宿主不落盘：「登录成功但列不出账号」）。

import test from "node:test"
import assert from "node:assert/strict"

import { methods, pastedCredential, pickConsoleCreds, pickSessionValue } from "../src/hooks/methods.mjs"

const SKEY = "AbCdEfGh1234567890XyZ"
const UIN = "o1234567890"
const SESSION = `8f1d9c1e-0c4b-4f0a-9d2e-1a2b3c4d5e6f.${"C".repeat(43)}`
const FAKE_BROWSER = { name: "edge", exe: "C:\\fake\\msedge.exe" }

function jwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `eyJhbGciOiJIUzI1NiJ9.${b64(payload)}.c2lnbmF0dXJlMTIzNA`
}

function fakeFetch(responder) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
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

const byId = (list, id) => list.find((m) => m.id === id)

// ── 形状 ─────────────────────────────────────────────────────────────────

test("methods() 返回四条方法：唯一 oauth 是微信登录，控制台导入降为 auto", () => {
  const list = methods({ browser: FAKE_BROWSER })
  assert.ok(Array.isArray(list))
  assert.equal(list.length, 4)
  assert.deepEqual(
    list.map((m) => m.id),
    ["wechat", "cookie", "console", "import"],
    "顺序 = 推荐顺序",
  )
  const oauth = list.filter((m) => m.type === "oauth")
  assert.equal(oauth.length, 1, "宿主/CLI 的 login <provider> oauth 必须只有一条候选")
  assert.equal(oauth[0].id, "wechat", "oauth 应该是权限面最小的微信链路")
  assert.equal(byId(list, "cookie").type, "code")
  assert.equal(byId(list, "console").type, "auto")
  assert.equal(byId(list, "import").type, "auto")
})

test("每项都有非空 label 与 authorize 函数", () => {
  for (const m of methods({ browser: FAKE_BROWSER })) {
    assert.equal(typeof m.label, "string")
    assert.ok(m.label.trim().length > 2, `${m.id} 的 label 太短`)
    assert.equal(typeof m.authorize, "function", `${m.id} 缺 authorize`)
  }
})

// ── 0. 微信登录（OrcaTerm 自己的 OAuth → ot_session → JWT） ─────────────────

test("wechat.authorize() 只读一次登录配置就返回，描述符字段齐全", async () => {
  const fetchImpl = fakeFetch(() => ({
    code: 0,
    data: {
      appid: "wx-test-appid",
      redirect_uri: "https://orcaterm.com/oauth/wechat/bridge",
      state: "state-123",
      scope: "snsapi_login",
    },
  }))
  const wechat = byId(methods({ browser: FAKE_BROWSER, fetchImpl }), "wechat")
  const out = await wechat.authorize()
  // 有浏览器时走 CDP：直接开微信扫码页，宿主不要再开
  assert.equal(fetchImpl.calls.length, 1, "只需要读一次 /oauth/wechat/config")
  assert.match(out.url, /^https:\/\/open\.weixin\.qq\.com\/connect\/qrconnect\?/, "微信扫码页")
  assert.match(out.url, /state=state-123/, "state 要带上（防串会话）")
  assert.equal(out.opened, true, "窗口由插件自己开")
  assert.equal(out.method, "auto")
  assert.equal(typeof out.instructions, "string")
  assert.equal(typeof out.callback, "function")
})

test("wechat 不需要 Chromium —— 本地页自己承载二维码（手机上也能用）", async () => {
  const fetchImpl = fakeFetch(() => ({
    code: 0,
    data: {
      appid: "wx-test-appid",
      redirect_uri: "https://orcaterm.com/oauth/wechat/bridge",
      state: "state-123",
      scope: "snsapi_login",
    },
  }))
  const out = await byId(methods({ browser: null, fetchImpl }), "wechat").authorize()
  try {
    assert.equal(out.opened, false)
    assert.match(out.url, /127\.0\.0\.1/)
    // authorize() 不再等 config：页面打开后通过 /config 懒加载
    assert.equal(fetchImpl.calls.length, 0)
    const cfg = await fetch(`${out.url.replace(/\/login$/, "/config")}`).then((r) => r.json())
    assert.equal(cfg.ok, true)
    assert.equal(cfg.appid, "wx-test-appid")
    assert.equal(cfg.state, "state-123")
    assert.equal(fetchImpl.calls.length, 1)
  } finally {
    out.__capture?.close()
  }
})

// ── 1. 控制台会话导入（扫腾讯云的码 → uin/skey，权限面更大） ────────────────

test("console 的授权页是**腾讯云**登录页（控制台会话只在那里签发）", async () => {
  const out = await byId(methods({ browser: FAKE_BROWSER }), "console").authorize()
  assert.match(out.url, /cloud\.tencent\.com\/login/)
  assert.equal(out.opened, true, "窗口由插件自己开，宿主不要再开一个")
  assert.match(out.instructions, /微信/)
  assert.match(out.instructions, /腾讯云/)
})

test("console 没有 Chromium 时抛可操作错误，并指向微信扫码那条", async () => {
  const console_ = byId(methods({ browser: null }), "console")
  await assert.rejects(
    () => console_.authorize(),
    (err) => {
      assert.equal(err.code, "NO_BROWSER")
      assert.match(String(err.message), /微信扫码/)
      return true
    },
  )
})

// ── 2. 粘贴 Cookie ───────────────────────────────────────────────────────

test("cookie.authorize() 是 code 类型，提示里写明权限面与两种可粘形态", async () => {
  const cookie = byId(methods({ browser: FAKE_BROWSER }), "cookie")
  const out = await cookie.authorize()
  assert.equal(out.method, "code")
  assert.equal(out.opened, false)
  assert.match(out.instructions, /uin/)
  assert.match(out.instructions, /skey/)
  assert.match(out.instructions, /权限面/, "控制台 cookie 权限面更大，必须明说")
  assert.match(out.instructions, /__Secure-ot_session/)
  assert.equal(typeof out.callback, "function")
})

test("cookie.callback 粘 uin+skey → 旧链路 creds（kind:cookie）", async () => {
  const cookie = byId(methods({ browser: FAKE_BROWSER }), "cookie")
  const desc = await cookie.authorize()
  const creds = await desc.callback(`uin=${UIN}; skey=${SKEY}`)

  assert.equal(creds.type, "success")
  assert.equal(creds.metadata.kind, "cookie")
  assert.equal(creds.metadata.uin, UIN)
  assert.equal(creds.metadata.skey, undefined, "metadata 不再重复存 skey")
  assert.match(creds.access, /^uin=o1234567890; skey=/)
  assert.equal(creds.expires, 0, "控制台会话没有固定到期时间，别编")
  assert.equal(creds.uid, `lighthouse:uin:${UIN}`, "uid 必须稳定，否则每次登录多一张卡片")
  assert.ok(creds.accountId && creds.accountId.length > 0)
  // 硬约束：refresh 必须有，否则宿主不落盘
  assert.equal(typeof creds.refresh, "string")
  assert.ok(creds.refresh.length > 0)
})

test("cookie.callback 也认 callback(url, input) 的老形态", async () => {
  const cookie = byId(methods({ browser: FAKE_BROWSER }), "cookie")
  const desc = await cookie.authorize()
  const creds = await desc.callback("https://cloud.tencent.com/login", `uin=${UIN}; skey=${SKEY}`)
  assert.equal(creds.metadata.kind, "cookie")
})

test("cookie.callback 粘 p_uin+p_skey → 可操作报错（上游不认这一对）", async () => {
  const cookie = byId(methods({ browser: FAKE_BROWSER }), "cookie")
  const desc = await cookie.authorize()
  await assert.rejects(
    () => desc.callback(`p_uin=${UIN}; p_skey=pSkey123456`),
    (err) => {
      assert.match(String(err.message), /p_uin|uin/)
      assert.match(String(err.message), /NEED_UIN_AND_SKEY|cloud\.tencent\.com/)
      return true
    },
  )
})

test("oauthCreds：没有 userId 时 uid 按凭据哈希，不再固定 lighthouse-oauth", async () => {
  const fresh = jwt({ exp: Math.floor(Date.now() / 1000) + 7200 })
  const fetchImpl = fakeFetch(() => ({ data: { Response: { AccessToken: fresh } } }))
  const cookie = byId(methods({ browser: FAKE_BROWSER, fetchImpl }), "cookie")
  const desc = await cookie.authorize()
  const a = await desc.callback(`__Secure-ot_session=${SESSION}`)
  // 用同一 session 再登一次应得到同一 uid；不同 session 必须不同
  const b = await desc.callback(`__Secure-ot_session=${SESSION}`)
  assert.equal(a.uid, b.uid)
  assert.notEqual(a.uid, "lighthouse-oauth")
})

test("cookie.callback 空输入 → 报错而不是带着垃圾凭据去打上游", async () => {
  const cookie = byId(methods({ browser: FAKE_BROWSER }), "cookie")
  const desc = await cookie.authorize()
  await assert.rejects(() => desc.callback("", ""), (err) => {
    assert.match(String(err.message), /没有收到|粘贴/)
    return true
  })
})

test("cookie.callback 粘 __Secure-ot_session → 换 JWT，产出 kind:oauth", async () => {
  const fresh = jwt({ userId: "u-77", providerUsername: "阿桂", exp: Math.floor(Date.now() / 1000) + 7200 })
  const fetchImpl = fakeFetch((url) => {
    assert.match(url, /OAuthIssueAccessToken/)
    return { code: 0, data: { Response: { AccessToken: fresh } } }
  })
  const cookie = byId(methods({ browser: FAKE_BROWSER, fetchImpl }), "cookie")
  const desc = await cookie.authorize()
  const creds = await desc.callback(`__Secure-ot_session=${SESSION}`)

  assert.equal(creds.type, "success")
  assert.equal(creds.metadata.kind, "oauth")
  assert.equal(creds.access, fresh, "access 必须是可直接当 Bearer 的 JWT")
  assert.equal(creds.refresh, SESSION, "refresh 放长期 session，续期才不用重新扫码")
  assert.equal(creds.metadata.ot_session, SESSION)
  assert.equal(creds.metadata.openid, "u-77")
  assert.ok(creds.expires > Date.now(), "expires 要来自 JWT 的 exp（毫秒）")
  assert.equal(creds.uid, "u-77")
  assert.match(creds.accountId, /阿桂/)
  assert.ok(creds.refresh.length > 0)
  // 请求只带这一个长期凭证 cookie
  assert.match(String(fetchImpl.calls[0].init.headers.cookie), /__Secure-ot_session=/)
})

test("大小写变体 __Secure-otSession 也认（归一化）", async () => {
  const fresh = jwt({ userId: "u-78", exp: Math.floor(Date.now() / 1000) + 7200 })
  const fetchImpl = fakeFetch(() => ({ data: { Response: { AccessToken: fresh } } }))
  const cookie = byId(methods({ browser: FAKE_BROWSER, fetchImpl }), "cookie")
  const desc = await cookie.authorize()
  const creds = await desc.callback(`__Secure-otSession=${SESSION}`)
  assert.equal(creds.metadata.ot_session, SESSION)
})

// ── 3. CDP 导入 ──────────────────────────────────────────────────────────

test("import.authorize() 不打开页面、不联网，直接进 callback", async () => {
  const fetchImpl = fakeFetch(() => {
    throw new Error("不该发请求")
  })
  const imp = byId(methods({ browser: FAKE_BROWSER, fetchImpl }), "import")
  const out = await imp.authorize()
  assert.equal(out.opened, true)
  assert.equal(out.url, "")
  assert.equal(out.method, "auto")
  assert.equal(typeof out.callback, "function")
  assert.match(out.instructions, /profile|登录/)
  assert.equal(fetchImpl.calls.length, 0)
})

// ── 工具函数 ─────────────────────────────────────────────────────────────

test("pickSessionValue 认两种拼法，且忽略无关 cookie", () => {
  assert.equal(pickSessionValue([{ name: "x", value: "1" }, { name: "__Secure-ot_session", value: SESSION }]), SESSION)
  assert.equal(pickSessionValue([{ name: "__Secure-otSession", value: SESSION }]), SESSION)
  assert.equal(pickSessionValue([{ name: "uin", value: UIN }]), "")
  assert.equal(pickSessionValue([]), "")
})

test("pickConsoleCreds 从 CDP 的 cookie 数组里解析 uin+skey", () => {
  const creds = pickConsoleCreds([
    { name: "uin", value: UIN },
    { name: "skey", value: SKEY },
    { name: "other", value: "x" },
  ])
  assert.equal(creds.uin, UIN)
  assert.equal(creds.skey, SKEY)
  // 只有 p_* 时上游不认，这里也必须判不完整
  assert.equal(pickConsoleCreds([{ name: "p_uin", value: UIN }, { name: "p_skey", value: "pSkey123456" }]), null)
})

test("pickConsoleCreds 优先 .tencent 域，避免把两个账号的 uin/skey 拼在一起", () => {
  const creds = pickConsoleCreds([
    { name: "uin", value: "o9999999999", domain: ".example.com" },
    { name: "skey", value: "WrongSkey000000", domain: ".example.com" },
    { name: "uin", value: UIN, domain: ".cloud.tencent.com" },
    { name: "skey", value: SKEY, domain: ".cloud.tencent.com" },
  ])
  assert.equal(creds.uin, UIN)
  assert.equal(creds.skey, SKEY)
})

test("pastedCredential 挑出看起来像凭据的那个参数", () => {
  assert.equal(pastedCredential(`uin=${UIN}; skey=${SKEY}`, ""), `uin=${UIN}; skey=${SKEY}`)
  assert.equal(pastedCredential("https://example.com", SESSION), SESSION)
  assert.equal(pastedCredential("", ""), "")
})
