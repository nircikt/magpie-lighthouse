// ④ auth.loader —— 请求热路径
//
// 一次聊天请求在这里的全部旅程：
//
//   OpenAI 请求体
//     → max_tokens 夹紧 8096（SPEC §3，超了上游直接 400）
//     → 超 20 万字符先 trimTranscript（丢最老轮次，system 不丢）
//     → toUpstreamBody（system 走 emphasisPrompt，不走 input.input 前缀）
//     → await pacer.wait(账号 key)（同账号最小间隔 6000ms，10 次/分钟）
//     → POST {CHAT_URL}  + Cookie: uin=…; skey=…（或 Authorization: Bearer，见下）
//     → 先偷看响应头几个字节：
//         · `{…}`  → JSON 错误信封（上游**HTTP 状态码恒 200**，错误在 body 里）
//         · `<…>`  → HTML 登录页 = 登录态失效
//         · `data:`→ SSE，翻译成 OpenAI chunk
//         · 空     → 显式 502「空流」，绝不静默空回复（铁律 4）
//
// ═══ 错误分流表（改这里之前先看一遍需求：宿主靠状态码和头决定行为）═══
//   未登录（无凭据 / getAuth 抛错） → 401 + X-Magpie-Sign-In: expired（本地判，不出网）
//   isRateLimit(信封)        → 429 + Retry-After（秒）        → magpie 标记账号冷却并换号
//   isAuthFailure(信封)      → 401 + X-Magpie-Sign-In: expired → 卡片提示重新登录
//   其它 JSON 信封           → classifyUpstream 归一的状态码（缺省 502）
//   其它非 2xx               → HTTP 状态透传（缺省 502）
//   非 SSE 纯文本 / HTML     → 502（HTML 登录页给 401 + expired）
//   网络异常 / DNS / 超时    → 502
//   客户端取消               → 499
//   上游空流 / 聚合出空正文  → 502（显式错误，不是空 200）
//
// ═══ 钩子形状：只有宿主契约一种 ═══
//   const { baseURL, apiKey, fetch } = await loaderHook(input, options)(getAuth)
//   两份线上跑通的实现都是这个形状（_audit/1111 loader.mjs:682-696、
//   _audit/ref-orcaterm index.mjs:2271-2272）。「按请求体发一次聊天」收在内部 `chatFetch`，
//   `fetch` 只是它的薄包装 —— 不再同时暴露「直调 (args) => Response」那套语义。
//
// ═══ 未登录：401 + X-Magpie-Sign-In: expired（**相对 1111 的有意改进**）═══
//   1111 在未登录时 `return {}`（_audit/1111/src/hooks/loader.mjs:644-691），结果是 magpie
//   看起来像「插件没配好」，用户不知道该干什么。这里改成 401 + 同一个响应头，
//   卡片上直接显示「需要重新登录」。响应头拼写与 1111 保持一致（`X-Magpie-Sign-In`）。
//
// ═══ 一条铁律：**loader 里绝不刷新 token** ═══
//   为什么：magpie 的契约是「宿主看 auth.refreshLead，到点自己调 auth.refresh，
//   并把返回的 access/refresh/expires 落库」。插件在 loader 里刷出来的新 token
//   **拿不到写回宿主的入口** —— 刷了也存不进去，下一次请求还是旧 token，于是每个
//   请求都要刷一次，既没用，又正好撞上「10 次/分钟」的节奏风控（实测会连续 429）。
//   该做的事是把 auth.refreshLead 设对（见 src/auth.mjs），把续期交给宿主。
//
// ═══ 凭据双链路（INTEGRATION §1.3，看 metadata.kind，不猜字段）═══
//   kind === "oauth"  → Authorization: Bearer <access>      （推荐：权限面只有 OrcaTerm）
//   kind === "cookie" → Cookie: uin=…; skey=…               （兜底：权限面是整个腾讯云控制台）
//   两条链路的凭据在协议上不通用（SPEC §1.2 实测：/chat 不认 Bearer ot_session），
//   所以不能「哪个字段有就用哪个」。

import { randomUUID } from "node:crypto"
import { appendFile } from "node:fs"

import {
  BASE_V1,
  CHAT_URL,
  DEFAULT_MODEL,
  MIN_REQUEST_INTERVAL_MS,
  TRIM_THRESHOLD_CHARS,
  canonicalModelId,
  newConversationId,
  agentFor,
  chatUrlFor,
  DEFAULT_AGENT,
} from "../context.mjs"
import { textOf, toUpstreamBody, trimTranscript } from "../body.mjs"
import { collectCompletion, estimateTokens, translateSse } from "../wire.mjs"
import { redactUrl } from "../errors.mjs"
import { createFilePacer, createPacer } from "../pacing.mjs"
import { httpFetch } from "../net.mjs"
import { csrfCode } from "../login/cookie.mjs"
import { authHeaders, credentialOf } from "./creds.mjs"
import {
  PENALTY_MS,
  actionOf,
  drainText,
  errorResponse,
  failureResponse,
  hasVisibleContent,
  headKind,
  intentHeaders,
  jsonResponse,
  parseInitBody,
  parseUpstreamText,
  peekBody,
  replayStream,
  safeText,
} from "./response.mjs"
import { SESSION_CAP, sessionFor } from "./session.mjs"

// 兼容旧入口：测试 / usage 仍从 loader 取这些函数
export { authHeaders, credentialOf, parseCookiePair } from "./creds.mjs"
export { actionOf, failureResponse, headKind, parseInitBody } from "./response.mjs"

// ── 上游常量（只在这里改）────────────────────────────────────────────
const UPSTREAM_ORIGIN = "https://orcaterm.cloud.tencent.com"
const UPSTREAM_REFERER = `${UPSTREAM_ORIGIN}/terminal`
// UA 可用 LIGHTHOUSE_UA 覆盖（上游若按版本风控，不必改代码）；默认保持已实测的桌面客户端形态。
const USER_AGENT =
  String(process.env.LIGHTHOUSE_UA ?? "").trim() ||
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"



const SIGN_IN_HINT =
  "尚未登录腾讯云 Lighthouse AI。推荐用「微信扫码登录」（ot_session，权限面只有 OrcaTerm）；" +
  "也可以粘贴控制台 cookie（uin=…; skey=…，权限面是整个腾讯云控制台）。"


/**
 * 冷路径调试日志（`LIGHTHOUSE_DEBUG_FILE` 指向文件时才写）。
 *
 * ⚠ 必须是**模块级**函数：下面 `fetch` 的最外层 catch 也要用它，
 *   写在 `handleChat` 里的话，那个兜底 catch 自己会 `ReferenceError` ——
 *   兜底的兜底又漏一次，宿主照样退出。
 */
function debugLog(line) {
  const f = process.env.LIGHTHOUSE_DEBUG_FILE
  if (!f) return
  // JSONL：排障时可直接按 ts/msg 过滤；异步写，不阻塞请求。
  const entry = `${JSON.stringify({ ts: new Date().toISOString(), msg: redactUrl(String(line)).slice(0, 2000) })}\n`
  // mode 只在文件首次创建时生效：日志里有请求形状，不该给同机其他用户读
  appendFile(f, entry, { mode: 0o600 }, () => {
    /* 调试日志失败不影响业务 */
  })
}

// ── 小工具 ───────────────────────────────────────────────────────────

function envNumber(name) {
  const raw = String(process.env[name] ?? "").trim()
  if (raw === "") return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

/** 首字节预算（ms）：默认 25s，可用 LIGHTHOUSE_TTFB_MS 调整。 */
function ttfbBudgetMs() {
  const n = Number(String(process.env.LIGHTHOUSE_TTFB_MS ?? "").trim())
  return Number.isFinite(n) && n >= 1_000 ? Math.min(Math.floor(n), 300_000) : 25_000
}

/** 流中空闲预算（ms）：默认 90s，可用 LIGHTHOUSE_IDLE_MS 调整。 */
function idleBudgetMs() {
  const n = Number(String(process.env.LIGHTHOUSE_IDLE_MS ?? "").trim())
  return Number.isFinite(n) && n >= 1_000 ? Math.min(Math.floor(n), 600_000) : 90_000
}

// redactUrl 由 errors.mjs 提供（SPEC 铁律 6）：抹掉 URL 查询串，避免 csrfCode 之类的派生凭据进日志

function transcriptChars(messages) {
  let total = 0
  for (const message of messages) total += textOf(message?.content).length + 8 // +8 粗算 role/分隔开销
  return total
}

/** 请求是否显式要思考内容：默认不透出 reasoning（普通对话不该看到内部推理）。 */
function wantsReasoning(body) {
  const mode = String(process.env.LIGHTHOUSE_REASONING ?? "request").trim().toLowerCase()
  if (mode === "off") return false
  if (mode === "always") return true
  const effort = body?.reasoning_effort ?? body?.reasoningEffort
  if (typeof effort === "string" && effort.trim().toLowerCase() === "none") return false
  return (
    (typeof effort === "string" && effort.trim() !== "") ||
    body?.thinking === true ||
    body?.enable_thinking === true ||
    body?.include_reasoning === true
  )
}

// ── 请求构造 ─────────────────────────────────────────────────────────

/**
 * OpenAI 请求体 → 归一后的请求体（夹紧 + 裁剪 + 模型归一）。
 *
 * 纯函数（不碰网络、不碰凭据），测试直接打这里。
 */
export function prepareChat(args = {}) {
  const body = { ...(args && typeof args === "object" ? args : {}) }

  // 模型归一：别名 / 展示名 / 裸 id → wire id（未知原样，别拦上游新模型）
  const requested = String(body.model ?? "").trim()
  const model = requested ? canonicalModelId(requested) : DEFAULT_MODEL
  body.model = model

  // 超 20 万字符先裁最老轮次：上游有效上下文 ~200k 字符，超了会丢中间或直接失败
  const messages = Array.isArray(body.messages) ? body.messages : []
  let dropped = 0
  // 阈值与 body 层共用同一个来源（LIGHTHOUSE_TRIM_CHARS），否则设了环境变量也会被这里按 200k 覆盖
  if (transcriptChars(messages) > TRIM_THRESHOLD_CHARS) {
    const trimmed = trimTranscript(messages, { limitChars: TRIM_THRESHOLD_CHARS, keepTurns: 8 })
    if (Array.isArray(trimmed?.messages)) {
      body.messages = trimmed.messages
      dropped = Number(trimmed.dropped) || 0
    }
  }

  return {
    model,
    body,
    dropped,
    stream: body.stream === true || body.stream === "true",
    includeUsage: body?.stream_options?.include_usage === true,
  }
}

function buildUpstream(prepared, session, cred) {
  const upstream = toUpstreamBody(prepared.body, {
    conversationId: session.conversationId,
    userId: String(cred?.identity ?? ""),
  })
  const out = upstream && typeof upstream === "object" ? upstream : {}

  // 上游把模型名放在 user.setting.model（不是 body.model）—— 兜一道，
  // 免得 toUpstreamBody 没写这一格时上游按默认模型回，模型看起来"选不生效"
  if (out.user && typeof out.user === "object") {
    out.user.setting = { ...(out.user.setting ?? {}), model: prepared.model }
  }

  // input.id 必须是 uuid v4（形状有硬校验，SPEC §1.1），x-seqid 用同一个值
  if (!out.input || typeof out.input !== "object") out.input = {}
  if (typeof out.input.id !== "string" || out.input.id.trim() === "") out.input.id = randomUUID()
  return out
}

// ── 主流程 ───────────────────────────────────────────────────────────

async function penalize(state, cred) {
  if (!state?.pacer || !cred?.key) return
  try {
    await state.pacer.penalize(cred.lane ?? cred.key)
  } catch {
    /* 惩罚失败不该拦请求 */
  }
}

async function handleChat(args, creds, state) {
  const body = args && typeof args === "object" ? args : {}
  const cred = credentialOf(creds)
  if (!cred) {
    // 未登录：明确 401 + 重新登录信号。
    // ⚠ 这是**相对 1111 的有意改进**：1111 在这里 `return {}`，magpie 会把它当成
    //   「插件没配好」而不是「需要登录」，用户不知道该干什么。这里用 401 + 同一个
    //   `X-Magpie-Sign-In: expired` 头，卡片直接显示「需要重新登录」。
    return errorResponse(401, SIGN_IN_HINT, { code: "sign_in_required", signIn: "expired" })
  }

  // agent 维度必须从**原始** model 解析：prepareChat 会把 cvm/kimi-k3 归一成
  // TokenHub/kimi-k3（前缀被剥掉），之后再解析就永远只剩默认 agent 了。
  const agent = agentFor(body.model, state.optionAgent)
  const prepared = prepareChat(body)
  state.agent = agent
  const session = sessionFor(state.sessions, cred.lane ?? cred.key, body.sessionID ?? body.session_id, agent)
  const upstream = buildUpstream(prepared, session, cred, agent)

  const headers = {
    accept: "text/event-stream",
    // 不要压缩：SSE 嗅探/解析看的是明文字符，gzip 会直接判成非 SSE
    "accept-encoding": "identity",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    "content-type": "application/json",
    origin: UPSTREAM_ORIGIN,
    referer: UPSTREAM_REFERER,
    "user-agent": USER_AGENT,
    // x-seqid 是**本次请求**的 id（不是会话 id），与 input.id 同一个值
    "x-seqid": upstream.input.id,
    ...authHeaders(cred),
    // oauth 链路（JWT）要带 x-product，上游据此识别产品线；cookie 链路不需要
    ...(cred.kind === "oauth" ? { "x-product": "orcaterm" } : {}),
  }

  const clientSignal = state.signal ?? body.signal

  // 节流：同账号最小间隔 6000ms（10 次/分钟）。minIntervalMs=0 时整段跳过（测试/压测用）
  if (state.minIntervalMs > 0) {
    try {
      // 用账号身份（openid/uin）而不是 token 做桶 key：token 续期不该重置限流身份
      await state.pacer.wait(cred.lane ?? cred.key, { signal: clientSignal })
    } catch (err) {
      if (clientSignal?.aborted || err?.name === "AbortError") {
        return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
      }
      /* pacer 自己出错不该拦请求 */
    }
  }

  // 首字节预算：25s 内必须拿到可判定的响应头/首块，之后交给流式解析。
  // 这是整条请求唯一的「上游装死」保护；没有它，peek/读流可以无限挂。
  const ttfb = new AbortController()
  const budgetMs = ttfbBudgetMs()
  const ttfbTimer = setTimeout(() => ttfb.abort(), budgetMs)
  ttfbTimer.unref?.()
  const signal =
    clientSignal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([clientSignal, ttfb.signal])
      : clientSignal ?? ttfb.signal
  let res
  // cookie 链路必须带 skey 派生的 csrfCode（ref-orcaterm 的配方）；oauth 链路没有 skey，留空
  // URL 的 name= 段按本次请求的 agent 生成（LIGHTHOUSE_AGENT 或模型前缀，见 context.chatUrlFor）
  const chatUrlBase = String(process.env.LIGHTHOUSE_CHAT_URL ?? "").trim() || chatUrlFor(state.agent)
  const chatUrl = chatUrlBase.replace(
    /csrfCode=[^&]*/,
    `csrfCode=${cred.kind === "cookie" ? csrfCode(cred.skey) : ""}`,
  )
  // ⚠ 聊天 POST 绝不自动重放：请求体一旦发出，上游可能已经计费/生成，
  //   重发就是双份会话。连接层只做一次尝试；幂等读取（额度/倍率）才允许重试。
  try {
    if (process.env.LIGHTHOUSE_DEBUG_FILE) {
      debugLog(
        `fetch url=${chatUrl.split("?")[0]} bodyBytes=${JSON.stringify(upstream).length} ` +
          `stream=${JSON.stringify(upstream).includes('"stream":true')} ` +
          `headers=${Object.keys(headers).join(",")} cookieLen=${String(headers.cookie ?? "").length} ` +
          `signalAborted=${Boolean(signal?.aborted)}`,
      )
    }
    res = await httpFetch(chatUrl, {
      method: "POST",
      // ⚠ 不要加 connection: close —— 实测它对 ECONNRESET 没有帮助，
      //   却让 node:https 的 keepAlive agent 失效、每次请求多一次 TLS 握手
      //   （2026-12-02 用户实测「很久不出字」，一部分就是每次重握手的开销）。
      headers,
      body: JSON.stringify(upstream),
      signal,
      retry: 0,
      // 聊天允许更长的 TTFB；流中空闲按配置判定上游装死
      ttfbMs: budgetMs + 5_000,
      idleMs: idleBudgetMs(),
    })
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError") {
      return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
    }
    debugLog(`fetch threw name=${err?.name} msg=${redactUrl(String(err?.message ?? err)).slice(0, 300)}`)
    return errorResponse(502, redactUrl(`连接 Lighthouse AI 失败：${err?.message ?? err}`), {
      code: "upstream_unreachable",
    })
  }

  if (!res || typeof res !== "object") {
    return errorResponse(502, "上游没有返回响应对象。", { code: "upstream_unreachable" })
  }

  // 上游正常路径恒 200；真出现非 2xx 时按分流表处理
  if (res.ok === false) {
    const text = await safeText(res)
    return failureResponse(text, {
      httpStatus: Number(res.status) || 0,
      onRateLimit: () => penalize(state, cred),
      retryAfterSec: Number(res.headers?.get?.("retry-after")),
    })
  }

  let peeked
  try {
    peeked = await peekBody(res, { signal })
  } catch (err) {
    if (clientSignal?.aborted) return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
    return errorResponse(
      502,
      ttfb.signal.aborted
        ? `等待 Lighthouse AI 首字节超时（${Math.round(budgetMs / 1000)}s）。上游可能过载或凭据被静默拒绝。`
        : redactUrl(`读取上游响应失败：${err?.message ?? err}`),
      { code: ttfb.signal.aborted ? "upstream_timeout" : "upstream_reset" },
    )
  } finally {
    clearTimeout(ttfbTimer)
  }
  const kind = headKind(peeked.head)
  const onRateLimit = () => penalize(state, cred)

  // 首帧就是错误信封（`data: {"code":429}` / `NEED_UIN_AND_SKEY`）：
  // 必须在返回 200 之前分流，否则宿主只能看到一个已经在 200 流里的错误。
  if (
    kind === "sse" &&
    /"code"\s*:\s*(?:429|500|10050000)\b/.test(peeked.head) &&
    !/"(?:content|delta|choices|fullContent|reasoningContent)"\s*:/.test(peeked.head)
  ) {
    const text = await drainText(peeked)
    return failureResponse(text, { httpStatus: Number(res.status) || 200, onRateLimit })
  }

  if (kind === "empty") {
    return errorResponse(502, "Lighthouse AI 返回了空响应（不是 SSE 流）。可能是上游故障或凭据被静默拒绝。", {
      code: "upstream_empty",
    })
  }

  if (kind === "json") {
    const text = await drainText(peeked)
    const payload = parseUpstreamText(text)
    // 极少数代理层会直出 JSON 补全体：有 choices 就原样透传
    if (payload && typeof payload === "object" && Array.isArray(payload.choices)) {
      return jsonResponse(200, payload, intentHeaders(actionOf(text)))
    }
    return failureResponse(text, { httpStatus: Number(res.status) || 0, onRateLimit })
  }

  if (kind === "html") {
    const text = await drainText(peeked)
    return failureResponse(text, {
      httpStatus: 0,
      onRateLimit,
    })
  }

  if (kind !== "sse") {
    const text = await drainText(peeked)
    return failureResponse(text, { httpStatus: Number(res.status) || 0, onRateLimit })
  }

  // 意图头：上游可能用响应头 `x-orcaterm-action` 直接告知（ask=反问 / review / done），
  // 拿不到再退到「首帧里有没有 action 字段」。这个值要出现在给客户端的响应头上，
  // 所以必须在开始消费流**之前**定下来 —— 流式响应一旦开写就没法补头了。
  const headerAction = String(res.headers?.get?.("x-orcaterm-action") ?? "").trim().toLowerCase()
  const action = /^(ask|review|done)$/.test(headerAction) ? headerAction : actionOf(peeked.head)
  const extra = intentHeaders(action)

  // wire 的 onAction 是从「上游响应对象的 headers」上读的（见 wire.notifyAction），
  // 所以这里把「偷看过的字节流 + 意图头」重新包成一个 Response 交给它。
  const upstreamResponse = new Response(replayStream(peeked), {
    headers: action ? { "x-orcaterm-action": action } : {},
  })

  if (prepared.stream) {
    let sse
    try {
      sse = translateSse(upstreamResponse, {
        model: prepared.model,
        // auto：宿主网关（input.magpie 存在）默认补 usage；直连插件仍按客户端请求
        includeUsage:
          prepared.includeUsage ||
          state.usageMode === "always" ||
          (state.usageMode === "auto" && state.fromHost),
        promptTokens: estimateTokens((Array.isArray(prepared.body.messages) ? prepared.body.messages : []).map((m) => textOf(m?.content)).join("\n")),
        includeReasoning: wantsReasoning(prepared.body),
        onError: (err) => {
          if (Number(err?.statusCode) === 429) penalize(state, cred)
        },
      })
    } catch (err) {
      return errorResponse(502, redactUrl(`翻译上游 SSE 失败：${err?.message ?? err}`), { code: "wire_error" })
    }
    const payload = typeof sse === "string" ? sse : sse.pipeThrough(new TextEncoderStream())
    return new Response(payload, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...extra,
      },
    })
  }

  let completion
  try {
    completion = await collectCompletion(upstreamResponse, {
      model: prepared.model,
      promptTokens: estimateTokens((Array.isArray(prepared.body.messages) ? prepared.body.messages : []).map((m) => textOf(m?.content)).join("\n")),
      includeReasoning: wantsReasoning(prepared.body),
    })
  } catch (err) {
    if (signal?.aborted) return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
    // collectCompletion 在「空流 / 只有结束标记 / 流里 [ERROR]」时会带 statusCode 抛出来，
    // 那就是归一后的上游错误：按分流表走，别一律压成 502 把 401/429 的信息丢掉。
    const status = Number(err?.statusCode)
    if (Number.isFinite(status) && status !== 502 && status >= 400 && status <= 599) {
      const signIn = err?.signIn === "expired" ? "expired" : undefined
      // 非流式 429 也必须冷却账号，否则下一条请求会立刻再撞
      if (status === 429) await penalize(state, cred)
      return errorResponse(status, redactUrl(String(err?.message ?? err)), {
        code: status === 429 ? "rate_limited" : signIn ? "sign_in_expired" : "upstream_error",
        type: typeof err?.type === "string" ? err.type : undefined,
        signIn,
        ...(status === 429 ? { retryAfterSec: PENALTY_MS / 1000 } : {}),
      })
    }
    return errorResponse(502, redactUrl(`聚合上游 SSE 失败：${err?.message ?? err}`), { code: "wire_error" })
  }

  if (!hasVisibleContent(completion)) {
    return errorResponse(502, "上游流里没有任何正文（空回复）。这类响应通常是凭据被拒或上游故障，请查看 magpie 日志。", {
      code: "upstream_empty",
    })
  }

  const completionAction =
    typeof completion?.action === "string" ? String(completion.action).toLowerCase() : action
  return jsonResponse(200, completion, intentHeaders(completionAction))
}

/**
 * 最小间隔：`options.minIntervalMs` → `LIGHTHOUSE_MIN_INTERVAL_MS` → SPEC 默认 6000ms。
 * 显式 0 表示不节流（单元测试用），不是"没配"。
 */
function resolveMinInterval(options = {}) {
  const raw = options?.minIntervalMs
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const n = Number(raw)
    if (Number.isFinite(n) && n >= 0) return n
  }
  return envNumber("LIGHTHOUSE_MIN_INTERVAL_MS") ?? MIN_REQUEST_INTERVAL_MS
}

/**
 * loader 钩子 —— **只有一种形状**：宿主契约。
 *
 *   const { baseURL, apiKey, fetch } = await loaderHook(input, options)(getAuth)
 *
 * 为什么只留这一种：两份线上跑通的实现都是它（_audit/1111 loader.mjs:682-696、
 * _audit/ref-orcaterm index.mjs:2271-2272），SPEC §4 早先写的 `async (args) => Response`
 * 是猜的形状，已废弃。两套语义并存会让装配层二选一、读代码的人二选一，
 * 所以「按请求体发一次聊天」这件事被收成内部函数 `chatFetch`，`fetch` 只是它的薄包装。
 *
 * `apiKey` 是占位：上游只认 cookie / Bearer，但这个字段不能为空，否则宿主会当成
 * 「没配 key」的 provider。
 */
export function loaderHook(input = {}, options = {}) {
  const minIntervalMs = resolveMinInterval(options)
  // 闸门优先用跨进程文件锁（宿主可能每请求冷启动）；显式 LIGHTHOUSE_PACER=memory
  // 或 minIntervalMs=0（测试）时退回进程内令牌桶。
  const useMemoryPacer = minIntervalMs <= 0 || String(process.env.LIGHTHOUSE_PACER ?? "").toLowerCase() === "memory"
  const state = {
    minIntervalMs,
    usageMode: String(process.env.LIGHTHOUSE_USAGE ?? "auto").trim().toLowerCase(),
    // 网关/宿主会传 input.magpie；直连（脚本/agent）没有
    fromHost: Boolean(input?.magpie),
    // 宿主 plugins.json 里的 options.agent（可选）：模型前缀 > option > 环境变量 > 默认
    optionAgent: String(input?.magpie?.option?.agent ?? options?.agent ?? "").trim().toLowerCase(),
    pacer: useMemoryPacer
      ? (globalThis[Symbol.for(`magpie.lighthouse.pacer:${minIntervalMs}`)] ??= createPacer({
          minIntervalMs,
          penaltyMs: PENALTY_MS,
        }))
      : createFilePacer({ minIntervalMs, penaltyMs: PENALTY_MS }),
    sessions: new Map(),
    // 本次请求打哪个产品线入口（agentFor 按 模型前缀/LIGHTHOUSE_AGENT 解析后挂上来）
    agent: DEFAULT_AGENT,
  }

  return async (getAuth) => {
    // 宿主一定传函数（auth.getAuth 的返回）；直调场景可能给对象或什么都不给，
    // 这里容忍但不改变语义：**凭据来源只有一个**，拿不到就按未登录处理。
    const authSource =
      typeof getAuth === "function"
        ? getAuth
        : async () => getAuth ?? input?.auth ?? input?.creds ?? input?.getAuth?.() ?? null

    /**
     * 一次聊天请求：OpenAI 请求体进，标准 Response 出。
     * 这是热路径的**唯一**入口，`fetch` 只负责把 (target, init) 拆成请求体。
     *
     * ⚠ 这里必须是 `fetch` 的**最外层** try/catch：magpie 的插件宿主是 Bun，
     *   任何从这个函数**冒出去**的 promise 拒绝都会让宿主进程退出
     *   （GUI 上的表现是 `the plugin host quit: exit status 1`，同一宿主里的
     *   其它 provider 一起掉线）。上游在 SSE 首帧前 RST（`socket hang up` /
     *   `ECONNRESET`）就是一条真实触发路径，而 `handleChat` 内部的 catch 只覆盖
     *   到 `httpFetch` 调用本身，后续读流/读头仍可能抛。
     *   兜底策略：转成标准 Response + 502（`code: upstream_reset`），绝不外抛。
     */
    const chatFetch = async (reqBody, signal) => {
      try {
        // getAuth 抛错 = 未登录（不能让异常冒到宿主的 SDK 里，那会被当成插件崩了）
        let auth = null
        try {
          auth = (await authSource()) ?? null
        } catch {
          auth = null
        }
        return await handleChat(reqBody && typeof reqBody === "object" ? reqBody : {}, auth, { ...state, signal })
      } catch (err) {
        const msg = String(err?.message ?? err ?? "")
        debugLog(`chatFetch threw name=${err?.name} msg=${redactUrl(msg).slice(0, 300)}`)
        if (signal?.aborted || err?.name === "AbortError") {
          return errorResponse(499, "客户端已取消这次请求。", { code: "client_closed" })
        }
        return errorResponse(502, redactUrl(`Lighthouse AI 请求处理中断：${msg || "未知错误"}`), {
          code: /socket hang up|ECONNRESET|other side closed|UND_ERR_SOCKET/i.test(msg)
            ? "upstream_reset"
            : "upstream_error",
        })
      }
    }

    return {
      baseURL: BASE_V1,
      apiKey: "lighthouse",
      // target 被忽略：本插件只有一个出口（CHAT_URL，见 context.mjs）
      fetch: (target, init) => {
        // 请求体解析本身也可能抛（宿主偶尔给的是流/坏 JSON）—— 同样不能外抛
        let body
        try {
          body = parseInitBody(init?.body)
        } catch (err) {
          debugLog(`parseInitBody threw msg=${String(err?.message ?? err).slice(0, 300)}`)
          return Promise.resolve(
            errorResponse(400, "这次请求体解析不了（不是合法 JSON）。", { code: "bad_request" }),
          )
        }
        return chatFetch(body, init?.signal ?? target?.signal)
      },
    }
  }
}

// 供测试引用（不是钩子）
export const _internal = { PENALTY_MS, UPSTREAM_ORIGIN, SESSION_CAP, wantsReasoning }
