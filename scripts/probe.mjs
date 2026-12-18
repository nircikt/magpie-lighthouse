#!/usr/bin/env node
// 真机探针 —— 拿你自己的凭据，看上游到底回了什么。
//
// 用途：校准字段名。上游是未公开接口，`usageStats[].feature`、`quotaUsed`、
// `data.Response.AccessToken` 这些名字只能靠真实返回确认，猜是猜不准的。
//
// ═══ 默认 dry-run：一个字节都不发 ═════════════════════════════════════
//   不带 `--live` 时只打印「将要发出的请求长什么样」（凭据脱敏）。这样在 CI / 别人
//   的机器上跑也不会误发请求、不会消耗额度。
//
// ═══ 凭据纪律（铁律 5） ═══════════════════════════════════════════════
//   · 本脚本不写任何文件；
//   · accessToken 只打印**前 12 字符 + 长度**，绝不整串；
//   · 错误信息里的 URL 一律去掉查询串（查询串可能带 code / token）。
//
// 用法：
//   node scripts/probe.mjs                                  # 读 LIGHTHOUSE_COOKIE
//   node scripts/probe.mjs "uin=o1234567890; skey=AbCd…"    # 控制台 cookie
//   node scripts/probe.mjs "__Secure-ot_session=<值>"       # 新链路（整条 Cookie 也行）
//   node scripts/probe.mjs --live                           # 真发请求
//   node scripts/probe.mjs --live --json --model=TokenHub/glm-5.3
//
// 退出码：0 正常 / 1 上游或网络失败 / 2 凭据有问题（不会白跑一次网络）

import { randomUUID } from "node:crypto"

import {
  SESSION_COOKIE,
  extractSession,
  maskCreds,
  normalizeCookieHeader,
  tryParseCookie,
} from "../src/login/cookie.mjs"
import { issueUrl, readTokenClaims, redactUrl } from "../src/login/wechat.mjs"

// 协议层常量优先取 src/context.mjs（单一真相）。它由别人维护，可能还没落地 ——
// 拿不到就用本地副本，探针不能因为一个文件缺失就跑不起来。
let ctx = null
try {
  ctx = await import("../src/context.mjs")
} catch {
  ctx = null
}
const CHAT_URL =
  ctx?.CHAT_URL ??
  "https://lightai.cloud.tencent.com/assistant/chat?name=lighthouse&mode=0&csrfCode=&sseresume=true"
const CAPI_URL = ctx?.CAPI_URL ?? "https://api.orcaterm.cloud.tencent.com/cgi/api"
const QUOTA_URL = "https://lightai.cloud.tencent.com/quota/getQuota"
const OAUTH_ORIGIN = String(ctx?.OAUTH_BASE ?? "https://orcaterm.ai").replace(/\/+$/, "")
const OAUTH_API = `${OAUTH_ORIGIN}/cgi/api`
const DEFAULT_MODEL = ctx?.DEFAULT_MODEL ?? "TokenHub/deepseek-v4-flash"
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

// ── 参数 ──────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const value = (name, fallback = "") => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const LIVE = flag("live")
const JSON_OUT = flag("json")
const MODEL = value("model", DEFAULT_MODEL)
const TIMEOUT_MS = Number(value("timeout", "30000")) || 30000
const POSITIONAL = argv.filter((a) => !a.startsWith("--"))

const say = (line = "") => {
  if (!JSON_OUT) console.log(line)
}
const sayErr = (line) => {
  if (!JSON_OUT) console.error(line)
}
const report = (obj) => {
  if (JSON_OUT) console.log(JSON.stringify(obj))
}

// ── 凭据 ──────────────────────────────────────────────────────────────────
const raw = String(POSITIONAL[0] ?? value("cookie", "") ?? process.env.LIGHTHOUSE_COOKIE ?? "").trim()

if (!raw) {
  sayErr(
    "没有凭据。用下面任一方式提供：\n" +
      '  node scripts/probe.mjs "uin=o…; skey=…"\n' +
      "  set LIGHTHOUSE_COOKIE=__Secure-ot_session=<值>\n" +
      "（服务端只会回 NEED_UIN_AND_SKEY，探针没必要真的发一次）",
  )
  process.exit(2)
}

const consoleParse = tryParseCookie(raw)
const sessionValue = consoleParse.ok ? "" : extractSession(raw) ?? ""

if (!consoleParse.ok && !sessionValue) {
  sayErr(`凭据无法识别：\n${consoleParse.message}`)
  process.exit(2)
}

const kind = consoleParse.ok ? "cookie" : "oauth"
const consoleCreds = consoleParse.ok ? consoleParse.creds : null
const masked = maskCreds(consoleCreds ?? raw)
/** 控制台 cookie 的请求头形态（凭据只进请求，不进日志 —— 打印时走 maskCreds）。 */
const consoleCookieHeader = consoleCreds ? normalizeCookieHeader(consoleCreds) : ""

/** 腾讯系的 skey → csrfCode：djb2 再 & 0x7fffffff（与网页端一致）。 */
function csrfCode(skey) {
  const s = String(skey ?? "")
  if (!s) return ""
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return String(h & 0x7fffffff)
}

say(`凭据形态：${kind === "cookie" ? "控制台 uin+skey（旧链路，权限面大）" : "新链路 __Secure-ot_session"}`)
say(`凭据摘要：${masked}`)
say()

// ── 计划发出的请求（dry-run 也打印；--live 走同一条路径真发） ──────────────

/** SPEC §1.1 的最小请求体。`input.id` 必须是 uuid v4，否则上游回 Invalid inputId。 */
function chatBody(userId) {
  return {
    conversationId: `cid-${randomUUID()}-lighthouse`,
    user: { id: userId || "", setting: { model: MODEL } },
    input: { id: randomUUID(), type: "start", input: "ping", files: [], historyMessages: [] },
    stream: true,
  }
}

/** 对话请求的公共头（控制台那套浏览器指纹）。 */
function chatHeaders(extra = {}) {
  return {
    accept: "text/event-stream",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    "content-type": "application/json",
    origin: "https://orcaterm.cloud.tencent.com",
    referer: "https://orcaterm.cloud.tencent.com/terminal",
    "user-agent": UA,
    ...extra,
  }
}

say("── 将要发出的请求 ──")
say(`  1) POST ${redactUrl(issueUrl(OAUTH_ORIGIN))}`)
say('     body {"action":"OAuthIssueAccessToken","data":{}}')
say(
  kind === "oauth"
    ? `     cookie ${SESSION_COOKIE}=<隐藏 ${sessionValue.length} 字符>`
    : "     （本次凭据是控制台 cookie，这一步用不上；下面的对话请求直接带 cookie）",
)
say(`  2) POST ${redactUrl(CHAT_URL)}`)
say(`     ${kind === "oauth" ? "Authorization: Bearer <换到的 JWT>" : `Cookie: ${masked}`}`)
say(`     body ${JSON.stringify(chatBody("<userId>"))}`)
say(`  3) POST ${redactUrl(`${kind === "oauth" ? OAUTH_API : CAPI_URL}?action=DescribeUserBillingStatus&t=<seq>`)}`)
say('     body {"action":"DescribeUserBillingStatus","data":{}}')
say()

if (!LIVE) {
  say("dry-run：以上请求**没有**发出去。加 --live 才真发（会消耗一次额度）。")
  report({ ok: true, live: false, kind, chatUrl: redactUrl(CHAT_URL) })
  process.exit(0)
}

// ── --live：真的打 ────────────────────────────────────────────────────────

/** 一次请求，永不抛（网络错误折成对象，避免把栈丢给用户）。 */
async function call(url, init) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
    const text = await res.text().catch(() => "")
    return { ok: true, status: res.status, contentType: res.headers.get("content-type") ?? "", text }
  } catch (err) {
    return { ok: false, status: 0, contentType: "", text: "", error: String(err?.message ?? err) }
  }
}

const results = { ok: false, kind, steps: {} }

// ① 换 token（只有新链路才有意义）
let bearer = ""
if (kind === "oauth") {
  say("── 1. OAuthIssueAccessToken（只打结构，不打整串） ──")
  const r = await call(issueUrl(OAUTH_ORIGIN), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      origin: OAUTH_ORIGIN,
      referer: `${OAUTH_ORIGIN}/terminal`,
      "user-agent": UA,
      // 只带长期凭证这一个 cookie —— 实测够换 token，其余（ot_sid 等）会过期，别带
      cookie: SESSION_COOKIE + "=" + sessionValue
    },
    body: JSON.stringify({ action: "OAuthIssueAccessToken", data: {} }),
  })
  let json = null
  try {
    json = JSON.parse(r.text)
  } catch {
    json = null
  }
  const resp = json?.data?.Response
  const token = String(resp?.AccessToken ?? resp?.accessToken ?? "")
  if (token) {
    bearer = token
    const claims = readTokenClaims(token)
    const secondsLeft = claims.exp ? claims.exp - Math.floor(Date.now() / 1000) : 0
    say(`  ✓ HTTP ${r.status}`)
    say(`  Response 字段：${Object.keys(resp ?? {}).join(", ") || "（空）"}`)
    // 只打前 12 字符 + 长度：够判断「是不是同一枚 token」，不足以复用
    say(`  AccessToken：前 12 字符 ${token.slice(0, 12)}…  长度 ${token.length}`)
    say(`  JWT claims：userId=${claims.userId || "（无）"} exp=${claims.exp || 0} 剩余=${secondsLeft}s`)
    results.steps.issue = {
      ok: true,
      keys: Object.keys(resp ?? {}),
      tokenLength: token.length,
      tokenPrefix: token.slice(0, 12),
      userId: claims.userId,
    }
  } else {
    say(`  ✗ HTTP ${r.status} ${redactUrl(issueUrl(OAUTH_ORIGIN))}`)
    say(`  返回：${r.text.slice(0, 400) || r.error || "（空）"}`)
    results.steps.issue = { ok: false, status: r.status, body: r.text.slice(0, 400) }
    report(results)
    process.exit(1)
  }
  say()
}

// ② 最小对话请求
say("── 2. /assistant/chat（最小请求） ──")
const userId = bearer ? readTokenClaims(bearer).userId : consoleCreds?.uin ?? ""
const body = chatBody(userId)
const chat = await call(CHAT_URL, {
  method: "POST",
  headers: bearer
    ? chatHeaders({ "x-seqid": body.input.id, authorization: `Bearer ${bearer}` })
    : chatHeaders({
        "x-seqid": body.input.id,
        "x-csrfcode": csrfCode(consoleCreds?.skey),
        cookie: consoleCookieHeader
      }),
  body: JSON.stringify(body),
})
if (!chat.ok) {
  say(`  ✗ 网络错误：${chat.error}`)
  results.steps.chat = { ok: false, error: chat.error }
} else {
  const isSse = chat.contentType.includes("event-stream")
  say(`  HTTP ${chat.status}  content-type=${chat.contentType || "（空）"}`)
  // ⚠ HTTP 状态码恒为 200，错误在 body 的 code 里 —— 必须把 body 头部打出来
  say(`  正文前 400 字符：\n${indent(chat.text.slice(0, 400))}`)
  if (!isSse) {
    const code = (chat.text.match(/"(?:message|code)"\s*:\s*"?([^",}]+)/) ?? [])[1] ?? ""
    const meaning = {
      NEED_UIN_AND_SKEY:
        "凭据没被接受：uin+skey 必须成对且是控制台签的那一对；Bearer 必须是真 JWT（假的、或 ot_session 原样当 Bearer 都会被拒）",
      VERIFY_SKEY_UIN_FAILED: "skey 过期或与 uin 不匹配（重新登录控制台）",
      VERIFY_LOGIN_FAILED: "登录态无效（重新登录）",
    }[code]
    if (meaning) say(`  → ${meaning}`)
  }
  results.steps.chat = { ok: isSse, status: chat.status, contentType: chat.contentType, sample: chat.text.slice(0, 200) }
}
say()

// ③ 额度接口原始返回 —— usage 钩子的字段名就靠这段校准
say("── 3. DescribeUserBillingStatus（历史参考；主额度接口见第 4 步） ──")
const seq = `${Date.now()}-1`
/**
 * 新链路查额度：官方客户端是把 access token **当 `ot_session` cookie** 发的
 * （见 ref-orcaterm `usage`），长期 session 一并带上提高一次成功率。
 */
const billingCookie = [bearer ? `ot_session=${bearer}` : "", sessionValue ? `${SESSION_COOKIE}=${sessionValue}` : ""]
  .filter(Boolean)
  .join("; ")
const billingUrl = `${bearer ? OAUTH_API : CAPI_URL}?action=DescribeUserBillingStatus&t=${seq}`
const billing = await call(billingUrl, {
  method: "POST",
  headers: bearer
    ? {
        accept: "application/json",
        "content-type": "application/json",
        "x-seqid": seq,
        origin: OAUTH_ORIGIN,
        referer: `${OAUTH_ORIGIN}/terminal`,
        "x-referer": `${OAUTH_ORIGIN}/terminal`,
        "user-agent": UA,
        cookie: billingCookie
      }
    : {
        accept: "application/json",
        "content-type": "application/json",
        "x-seqid": seq,
        "x-referer": "https://orcaterm.cloud.tencent.com/terminal",
        "x-csrfcode": csrfCode(consoleCreds?.skey),
        "user-agent": UA,
        cookie: consoleCookieHeader
      },
  // 实测：多塞字段会被回 "property xxx should not exist"；{action, data:{}} 可以
  body: JSON.stringify({ action: "DescribeUserBillingStatus", data: {} }),
})
if (!billing.ok) {
  say(`  ✗ 网络错误：${billing.error}`)
  results.steps.billing = { ok: false, error: billing.error }
} else {
  say(`  HTTP ${billing.status}  content-type=${billing.contentType || "（空）"}`)
  say(indent(billing.text.slice(0, 2000) || "（空响应）"))
  // 顺手把 hunyuan_ai 那条挑出来，省得人肉翻 JSON
  try {
    const j = JSON.parse(billing.text)
    const resp = j?.data?.Response ?? j?.Response ?? j
    const stats = Array.isArray(resp?.usageStats) ? resp.usageStats : []
    const hy = stats.find((s) => s?.feature === "hunyuan_ai")
    if (hy) {
      say(
        `  → hunyuan_ai: limit=${hy.quotaLimit} used=${hy.quotaUsed} ` +
          `(${hy.quotaStartDate ?? "?"} ~ ${hy.quotaEndDate ?? "?"})`,
      )
    } else if (resp?.Error) {
      say(`  → 上游 Error: ${resp.Error.Code ?? ""} ${resp.Error.Message ?? ""}`)
    } else if (stats.length) {
      say(`  → 没找到 feature=hunyuan_ai；实际 features：${stats.map((s) => s?.feature).join(", ")}`)
    }
    results.steps.billing = { ok: true, status: billing.status, features: stats.map((s) => s?.feature) }
  } catch {
    say("  （返回不是 JSON，上面的原文为准）")
    results.steps.billing = { ok: true, status: billing.status, parseable: false }
  }
}

// ④ 新额度接口（0.2.4 起 usage 钩子用的就是它）
say()
say("── 4. /quota/getQuota（Lighthouse 真实额度接口） ──")
const quotaHeaders = {
  accept: "application/json",
  "content-type": "application/json",
  "x-product": "orcaterm",
  ...(bearer ? { authorization: `Bearer ${bearer}` } : { cookie: consoleCookieHeader }),
}
const quota = await call(QUOTA_URL, {
  method: "POST",
  headers: quotaHeaders,
  body: JSON.stringify({ agentId: ["lighthouse"] }),
})
if (!quota.ok) {
  say(`  ✗ 网络错误：${quota.error}`)
  results.steps.quota = { ok: false, error: quota.error }
} else {
  say(`  HTTP ${quota.status}  content-type=${quota.contentType || "（空）"}`)
  say(indent(quota.text.slice(0, 1200) || "（空响应）"))
  try {
    const j = JSON.parse(quota.text)
    const entry = (Array.isArray(j?.data) ? j.data : j?.data ? [j.data] : []).find((d) =>
      Array.isArray(d?.agentIds) ? d.agentIds.includes("lighthouse") : false,
    )
    if (entry) {
      say(
        `  → limit=${entry.limitTotal} used=${(Number(entry.usedInput) || 0) + (Number(entry.usedOutput) || 0)} ` +
          `cycle=${entry.cycleStartTime ?? "?"} ~ ${entry.cycleEndTime ?? "?"}`,
      )
    } else {
      say(`  → code=${j?.code ?? "?"} message=${j?.message ?? "（无）"}`)
    }
    results.steps.quota = { ok: true, status: quota.status, hasEntry: Boolean(entry) }
  } catch {
    results.steps.quota = { ok: true, status: quota.status, parseable: false }
  }
}

results.ok = Boolean(results.steps.chat?.ok)
report(results)
process.exit(results.ok ? 0 : 1)

// ── 小工具 ────────────────────────────────────────────────────────────────
function indent(text, prefix = "    ") {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((l) => prefix + l)
    .join("\n")
}
