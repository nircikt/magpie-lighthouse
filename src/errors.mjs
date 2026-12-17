// src/errors.mjs —— 上游错误的归一化
//
// 这个 provider 的错误几乎都**不在 HTTP 状态码里**（SPEC §1.2）：
//
//   HTTP 200 + {"code":500,"message":"NEED_UIN_AND_SKEY"}      ← 没登录
//   HTTP 200 + {"code":500,"message":"VERIFY_SKEY_UIN_FAILED"}  ← 票是假的/过期
//   HTTP 200 + {"code":429,"message":"Rate limit exceeded: chat-rpm"}  ← 打满 10 次/分钟
//   HTTP 200 + `data: [ERROR]: …`（流里）                        ← 额度用完 / 模型不可用
//
// 所以只看 status 的健康检查必然假绿；必须把 body 归一成 `{status, type, message, signIn}`，
// 让 loader 能决定：换号（429）、标记需要重登（401）、还是当上游故障（502）。

/** 登录失效的特征串。上游用 code 500 配这些 message，没有任何别的信号。 */
const AUTH_TOKENS =
  /NEED_UIN_AND_SKEY|VERIFY_SKEY_UIN_FAILED|VERIFY_LOGIN_FAILED|VERIFY_USER_FAILED|NOT_LOGIN|LOGIN_EXPIRED|UNAUTHORIZED/i

/** 登录失效的专用 code（部分接口用它，不带特征串）。 */
const AUTH_CODE = 10050000

/**
 * 限流 / 额度耗尽的特征串。
 *
 * 额度用完也归到 429 而不是 502：对 magpie 来说两者的动作是一样的 ——
 * 这个号暂时不能用了，换下一个。归成 502 它会当成上游故障、反复打同一个号。
 */
const RATE_TOKENS = /rate.?limit|too.?many|throttl|频繁|限流|quota|额度|次数已用完|余额不足|allowance|insufficient/i

/**
 * 把 URL 的查询串抹掉（SPEC 铁律 6）。
 *
 * 上游的错误信息里会带完整 URL，而 OrcaTerm 的 `csrfCode` 是 skey 的 djb2 派生值 ——
 * 一条被贴进日志/界面的错误信息就等于泄漏了派生凭据。
 */
export function redactUrl(text) {
  return String(text ?? "").replace(/https?:\/\/[^\s"'）)】]+/g, (m) => {
    const q = m.indexOf("?")
    return q < 0 ? m : `${m.slice(0, q)}?…`
  })
}

/**
 * 面向用户/日志/落库的统一脱敏：URL 查询串、cookie 值、JWT、csrfCode。
 *
 * 上游的错误信息会把请求里的敏感字段原样回显（cookie、session、派生 csrf），
 * 只抹 URL 查询串不够 —— 这些文本还会进 `metadata.lastRefreshError` 和调试日志。
 */
export function redactSecrets(text) {
  let s = redactUrl(String(text ?? ""))
  s = s.replace(
    /\b(__Secure-ot_session|skey|p_skey|refreshToken|accessToken|csrfCode)\s*=\s*[^;&\s"']+/gi,
    "$1=[redacted]",
  )
  s = s.replace(/\b(cookie|set-cookie)\s*:\s*[^\n]+/gi, "$1: [redacted]")
  // JSON 形态：{"skey":"..."} / {"refreshToken":"..."}（上游错误体常回显请求字段）
  s = s.replace(
    /("(?:__Secure-ot_session|skey|p_skey|refreshToken|accessToken|csrfCode)"\s*:\s*")[^"]*(")/gi,
    "$1[redacted]$2",
  )
  s = s.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[jwt]")
  return s
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== "") return v
  }
  return undefined
}

function decodeBytes(view) {
  try {
    if (view instanceof Uint8Array) return new TextDecoder().decode(view)
    if (view instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(view))
    if (ArrayBuffer.isView(view)) {
      return new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength))
    }
  } catch {
    /* 解不出来就当没有 */
  }
  return ""
}

function safeJson(value) {
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return String(value)
  }
}

/**
 * 各种 payload → {code, message, text, httpStatus, looksHtml}。
 *
 * 认的形状：JSON 串、纯文本、HTML、`{code, message}`、`{error: {...}}`、
 * 腾讯云信封 `{Response: {Error: {Code, Message}}}`、Uint8Array、Error 对象。
 */
function normalize(payload) {
  let obj = null
  let text = ""
  let httpStatus = 0

  if (payload == null) {
    // 空 payload：上游什么都没给
  } else if (typeof payload === "string") {
    text = payload
  } else if (ArrayBuffer.isView(payload) || payload instanceof ArrayBuffer) {
    text = decodeBytes(payload)
  } else if (payload instanceof Error) {
    obj = {
      code: payload.code,
      message: payload.message,
      status: payload.statusCode ?? payload.status,
    }
  } else if (typeof payload === "object") {
    obj = payload
  } else {
    text = String(payload)
  }

  let code
  let message

  if (obj) {
    const isErrObject = typeof obj.error === "object" && obj.error ? obj.error : null
    const respErr = obj.Response?.Error ?? obj.data?.Response?.Error ?? null
    httpStatus = Number(firstDefined(obj.statusCode, obj.httpStatus, obj.status, 0)) || 0
    code = firstDefined(obj.code, obj.Code, isErrObject?.code, respErr?.Code)
    message = firstDefined(
      obj.message,
      obj.msg,
      obj.Message,
      obj.detail,
      isErrObject?.message,
      typeof obj.error === "string" ? obj.error : undefined,
      respErr?.Message,
      respErr?.Code,
    )
    // 原始 JSON 也留一份：有些错误把关键信息埋在嵌套字段里，正则兜底要能扫到
    text = text || safeJson(obj)
  }

  const codeText = code === undefined || code === null ? "" : String(code)
  const messageText = message === undefined || message === null ? "" : String(message)
  const combined = `${codeText} ${messageText} ${text}`

  return {
    code,
    codeText,
    messageText,
    text,
    combined,
    httpStatus,
    looksHtml: /<(?:!doctype|html|head|body|div|p|title|form|script)\b/i.test(text),
  }
}

/** 归一后的错误文本：去标签、压空白、抹查询串、截断。 */
function cleanMessage(raw) {
  let s = String(raw ?? "")
  if (/<\/?[a-z!]/i.test(s)) {
    s = s
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]*>/g, " ")
  }
  s = s.replace(/\s+/g, " ").trim()
  return redactUrl(s).slice(0, 300)
}

/**
 * HTTP 200 + body `code: 429` —— 这就是「打满 10 次/分钟」的唯一信号。
 * 也认状态行上的 429（少数网关会正常用状态码）与额度类文案。
 */
export function isRateLimit(payload) {
  const f = normalize(payload)
  if (Number(f.code) === 429) return true
  if (Number(f.httpStatus) === 429) return true
  return RATE_TOKENS.test(f.combined)
}

/** 登录态失效：`NEED_UIN_AND_SKEY` / `VERIFY_*_FAILED` / `code 10050000`。 */
export function isAuthFailure(payload) {
  const f = normalize(payload)
  if (Number(f.code) === AUTH_CODE) return true
  return AUTH_TOKENS.test(f.combined)
}

/**
 * 上游 JSON / 纯文本 / 429 信封 / HTML 登录页 → 归一错误。
 *
 * 判定顺序有讲究：先看登录（`NEED_UIN_AND_SKEY` 里也含 "SKEY"，但绝不可能是限流），
 * 再看限流，最后落到 502 —— 502 让 magpie 换号重试而不是把这个号标成「要重登」。
 */
export function classifyUpstream(payload) {
  const f = normalize(payload)
  const cleaned = cleanMessage(f.messageText || f.text)
  const lookedHtml = f.looksHtml
  const fallback = lookedHtml
    ? "上游返回了非 SSE 响应（疑似网关或登录页拦截；上游正常时应为 text/event-stream）"
    : f.httpStatus
      ? `上游返回了无法识别的错误（HTTP ${f.httpStatus}）`
      : "上游返回了空响应"
  // 归一后的 message 必须能被运维读懂：说清「上游原话」+「它给的 code」。
  // code 单独存在的错误（比如只有 `{"code":500}`）如果只留原话，界面上就只有 "internal"。
  const withCode = (text) => {
    const code = String(f.codeText ?? "").trim()
    if (!code || !text) return text
    return text.includes(code) ? text : `${text}（上游 code ${code}）`
  }
  const message = cleaned ? withCode(cleaned) : fallback

  if (isAuthFailure(payload)) {
    return { status: 401, type: "authentication_error", message, signIn: "expired" }
  }
  if (isRateLimit(payload)) {
    return { status: 429, type: "rate_limit_error", message }
  }
  if (lookedHtml) {
    // HTML 时必须带上「这是非 SSE」这句：否则界面上只剩登录页里的一句话，
    // 没人能看出问题出在拦截而不是模型
    return { status: 502, type: "upstream_error", message: `${fallback}：${cleaned || "（无可读文本）"}` }
  }
  return { status: 502, type: "upstream_error", message }
}

const TYPE_BY_STATUS = (status) => {
  if (status === 401 || status === 403) return "authentication_error"
  if (status === 429) return "rate_limit_error"
  if (status >= 400 && status < 500) return "invalid_request_error"
  return "upstream_error"
}

/**
 * 归一错误（或任何 Error）→ OpenAI 的 `{error: {message, type, code}}`。
 *
 * `signIn` 不放进 body：magpie 读的是 `x-magpie-sign-in` 响应头（loader 负责设置），
 * 塞进 body 反而会让客户端把「重新登录」当成普通错误文本展示。
 */
export function toOpenAiError(err) {
  const status = Number(firstDefined(err?.statusCode, err?.status, 502)) || 502
  const type = String(firstDefined(err?.type, TYPE_BY_STATUS(status)))
  const raw = err instanceof Error ? err.message : firstDefined(err?.message, err)
  let message = redactUrl(String(raw ?? "").trim())
  if (!message) message = "上游返回了未知错误"
  // 前缀只是给用户看的归属标记（「这条错误来自哪个 provider」）。判重时把新旧前缀都认下来：
  // 上游原样回带我们自己拼的字符串时（例如 refresh 抛的错又流回这里），不能叠成「Lighthouse AI: Lighthouse AI: …」
  if (!/^(?:lighthouse|orcaterm)\b/i.test(message)) message = `Lighthouse AI: ${message}`
  // code 优先用上游自己的 code（429 / VERIFY_SKEY_UIN_FAILED / …），没有才用我们的状态码
  const code = firstDefined(err?.code, status)
  return { error: { message, type, code } }
}
