// 上游响应处理：错误分流、头部判型、偷看/回放、响应体读取。
//
// 这些函数以前全在 loader.mjs 里，和请求构造/传输混在一起；
// 拆出来后 loader 只负责编排，错误映射只有这一份实现。

import { classifyUpstream, isAuthFailure, isRateLimit, redactUrl, toOpenAiError } from "../errors.mjs"

/** 429 冷却：打满后罚 60 秒（= 上游一分钟窗口） */
export const PENALTY_MS = 60_000

/**
 * 通知宿主「该重新登录了」，与 401 分支成对出现。
 * 拼写照 1111：`X-Magpie-Sign-In`。
 */
export const SIGN_IN_HEADER = "X-Magpie-Sign-In"

function defaultType(status) {
  if (status === 401) return "authentication_error"
  if (status === 429) return "rate_limit_error"
  if (status === 499) return "client_closed"
  return "upstream_error"
}

export function errorResponse(status, message, { type, code, signIn, retryAfterSec } = {}) {
  const headers = { "content-type": "application/json; charset=utf-8" }
  if (signIn) headers[SIGN_IN_HEADER] = signIn
  // 429 必须带 Retry-After，否则宿主只当"临时错误"反复打同一个号（INTEGRATION §1.7）
  if (retryAfterSec) headers["retry-after"] = String(Math.max(1, Math.round(retryAfterSec)))

  const kind = type ?? defaultType(status)
  let payload
  try {
    payload = toOpenAiError({ status, message, type: kind, code: code ?? kind })
  } catch {
    payload = undefined
  }
  if (!payload || typeof payload !== "object" || typeof payload.error !== "object" || payload.error === null) {
    payload = { error: { message, type: kind, code: code ?? kind } }
  }
  if (!payload.error.message) payload.error.message = message
  return new Response(JSON.stringify(payload), { status, headers })
}

export function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  })
}

function safeCall(fn, fallback = undefined) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

/** 上游响应体 → 对象（JSON）或原字符串（纯文本）*/
export function parseUpstreamText(text) {
  const trimmed = String(text ?? "").trim()
  if (trimmed === "") return ""
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return trimmed
  return safeCall(() => JSON.parse(trimmed), trimmed)
}

function messageOf(info, text) {
  const raw = typeof info?.message === "string" && info.message.trim() ? info.message.trim() : ""
  if (raw) return redactUrl(`Lighthouse AI: ${raw}`)
  const slice = String(text ?? "").trim().slice(0, 300)
  return redactUrl(slice ? `Lighthouse AI 返回错误：${slice}` : "Lighthouse AI 返回了无法识别的错误响应")
}

/**
 * 上游错误 → OpenAI 错误响应。**分流表的实现就在这里**。
 *
 * @param {string} text 上游响应体原文
 * @param {{ httpStatus?: number, onRateLimit?: () => void | Promise<void>, retryAfterSec?: number }} [hint]
 */
export async function failureResponse(text, hint = {}) {
  const { httpStatus = 0, onRateLimit, retryAfterSec } = hint
  const payload = parseUpstreamText(text)
  const structured = payload !== null && typeof payload === "object"

  // 裸 HTTP 429（body 不是错误信封）也必须算限流：否则不会 penalize、也没有 Retry-After
  const limited = safeCall(() => isRateLimit(payload), false) === true || Number(httpStatus) === 429
  const authFailed = safeCall(() => isAuthFailure(payload), false) === true
  const info = safeCall(() => classifyUpstream(payload), undefined) ?? {}

  // 判定顺序跟 errors.mjs 的 classifyUpstream 一致：**先登录、再限流**。
  // 顺序反过来会把「凭据被拒」误判成限流并罚 60 秒冷却 —— 这个号明明是要重登，
  // 却被挂着等一分钟，而且 429 会让宿主去换下一个号，掩盖真正的登录问题。
  if (authFailed) {
    return errorResponse(401, messageOf(info, text), {
      code: "sign_in_expired",
      type: "authentication_error",
      signIn: "expired",
    })
  }

  if (limited) {
    // 打满 = 200 + {"code":429}（SPEC §3）。先罚这个账号的 pacer，再回 429 + Retry-After
    if (typeof onRateLimit === "function") {
      try {
        await onRateLimit()
      } catch {
        /* 惩罚失败不该拦请求 */
      }
    }
    // 上游给了 Retry-After 就取宽的那一个（至少 60s，避免立刻再撞）
    const upstreamRetry = Number(retryAfterSec)
    const wait = Number.isFinite(upstreamRetry) && upstreamRetry > 0
      ? Math.max(PENALTY_MS / 1000, upstreamRetry)
      : PENALTY_MS / 1000
    return errorResponse(429, messageOf(info, text), {
      code: "rate_limited",
      type: "rate_limit_error",
      retryAfterSec: wait,
    })
  }

  // HTML 登录页 = 登录态失效。上游的登录页与普通网关错误页都可能返回 200/502，
  // 这里只把「明确像登录页」的识别成 401；其它 HTML 仍走 502（避免把网关故障说成掉登录）。
  if (
    /<\s*(?:!doctype|html|head|body|div|p|title|form|script)\b/i.test(String(text ?? "")) &&
    /(?:login|sign\s*in|登录|扫码|sso)/i.test(String(text ?? ""))
  ) {
    return errorResponse(401, messageOf(info, text), {
      code: "sign_in_expired",
      type: "authentication_error",
      signIn: "expired",
    })
  }

  const classified = Number(info?.status)
  const classifiedOk = Number.isFinite(classified) && classified >= 400 && classified <= 599
  const httpOk = Number.isFinite(httpStatus) && httpStatus >= 400 && httpStatus <= 599
  // 「其它非 2xx 透传」：结构化错误信封用归类结果，裸 HTTP 错误用上游自己的状态码
  const status = structured && classifiedOk ? classified : httpOk ? httpStatus : classifiedOk ? classified : 502

  return errorResponse(status, messageOf(info, text), {
    code: typeof info?.code === "string" && info.code ? info.code : "upstream_error",
    type: typeof info?.type === "string" && info.type ? info.type : undefined,
    signIn: info?.signIn,
  })
}

// ── 响应体读取：先偷看头部字节，再原样接回去 ─────────────────────────

const EMPTY_BYTES = new Uint8Array(0)

function toBytes(value) {
  if (!value) return EMPTY_BYTES
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (typeof value === "string") return new TextEncoder().encode(value)
  return EMPTY_BYTES
}

function concatBytes(list) {
  const total = list.reduce((n, b) => n + b.byteLength, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const b of list) {
    out.set(b, at)
    at += b.byteLength
  }
  return out
}

function hasVisible(text) {
  return /[^\s\uFEFF]/.test(String(text ?? ""))
}

/**
 * 头部几字节判定响应类型。
 *
 * ⚠ 1–3 字节的 `d` / `da` / `dat` 不是 text —— 它们是 SSE 字段名被网络分片了。
 * 返回 `unknown` 让调用方继续读到可判定的前缀，否则健康流会被判成 text 直接 502。
 */
export function headKind(text) {
  const trimmed = String(text ?? "").replace(/^\uFEFF/, "").trimStart()
  if (trimmed === "") return "empty"
  const first = trimmed[0]
  if (first === "{") return "json"
  if (first === "<") return "html"
  if (first === ":") return "sse"
  const lower = trimmed.toLowerCase()
  if (lower.length < 6) {
    const prefixes = ["d", "da", "dat", "data", "e", "ev", "eve", "even", "event", "i", "id", "r", "re", "ret", "retr", "retry"]
    // 还可能是被分片的 SSE 字段名 → 继续等
    if (prefixes.some((p) => p.startsWith(lower) || lower.startsWith(p))) {
      if (/^(data|event|id|retry)(:|\s)/.test(lower)) return "sse"
      return "unknown"
    }
  }
  if (/^(data|event|id|retry)(:|\b)/.test(lower)) return "sse"
  return "text"
}

/** 从首帧里读上游的 action 标记（客户端靠它区分"最终答案"和"反问"）*/
export function actionOf(text) {
  const match = /"action"\s*:\s*"?\s*(ask|review|done)\b/i.exec(String(text ?? ""))
  return match ? match[1].toLowerCase() : ""
}

/**
 * 偷看响应体开头（直到「能判型 + 收到第一个完整事件」）。
 *
 * 为什么必须偷看：上游错误是 **HTTP 200 + JSON 信封**（SPEC §1.2），
 * 只看 status 会把错误当正常流交给 wire 翻译，最后变成"空回复"。
 */
export async function peekBody(res, { signal } = {}) {
  const body = res?.body
  if (!body || typeof body.getReader !== "function") {
    // 非标准响应（测试桩 / body 已被消费）：退化成整段文本
    let text = ""
    try {
      text = typeof res?.text === "function" ? await res.text() : ""
    } catch {
      text = ""
    }
    return { chunks: text ? [new TextEncoder().encode(text)] : [], reader: null, head: text }
  }

  const reader = body.getReader()
  const chunks = []
  const decoder = new TextDecoder()
  let head = ""
  let ended = false
  for (;;) {
    let step
    try {
      step = await reader.read()
    } catch (err) {
      // 取消/超时不能被吞成「空响应」：那是 499 / 504 语义
      if (signal?.aborted || err?.name === "AbortError") throw err
      ended = true
      break
    }
    if (step.done) {
      ended = true
      break
    }
    const bytes = toBytes(step.value)
    if (bytes.byteLength) {
      chunks.push(bytes)
      head += decoder.decode(bytes, { stream: true })
    }
    // 等到「能判型 + 收到第一个完整事件」再走：只看前几个字节会让
    // `data: {"code":429}` 这种首帧错误信封被当成健康 SSE 返回 200。
    if (hasVisible(head) && headKind(head) !== "unknown" && /(?:\r\n\r\n|\n\n|\r\r)/.test(head)) break
    if (head.length >= 8 * 1024) break
  }
  if (ended) {
    head += decoder.decode()
    return { chunks, reader: null, head }
  }
  return { chunks, reader, head }
}

/** 把偷看过的字节 + 剩余流接回去，得到一个完整的原始字节流 */
export function replayStream(peeked) {
  const buffered = [...peeked.chunks]
  let reader = peeked.reader
  return new ReadableStream({
    start(controller) {
      for (const bytes of buffered) {
        if (bytes.byteLength) controller.enqueue(bytes)
      }
      if (!reader) controller.close()
    },
    async pull(controller) {
      if (!reader) {
        controller.close()
        return
      }
      try {
        const step = await reader.read()
        if (step.done) {
          controller.close()
          return
        }
        const bytes = toBytes(step.value)
        if (bytes.byteLength) controller.enqueue(bytes)
      } catch (err) {
        controller.error(err)
      }
    },
    cancel(reason) {
      try {
        reader?.cancel?.(reason)
      } catch {
        /* 已经断了 */
      }
      reader = null
    },
  })
}

/** 读干整个响应体 → 文本（用于 JSON 信封）*/
export async function drainText(peeked) {
  const chunks = [...peeked.chunks]
  if (peeked.reader) {
    try {
      for (;;) {
        const step = await peeked.reader.read()
        if (step.done) break
        const bytes = toBytes(step.value)
        if (bytes.byteLength) chunks.push(bytes)
      }
    } catch {
      /* 断了就用已读到的部分 */
    }
  }
  return new TextDecoder().decode(concatBytes(chunks))
}

export async function safeText(res) {
  try {
    return typeof res?.text === "function" ? await res.text() : ""
  } catch {
    return ""
  }
}

/** 非流式结果里有没有正文（空回复不许静默 200，铁律 4）*/
export function hasVisibleContent(completion) {
  const choice = Array.isArray(completion?.choices) ? completion.choices[0] : null
  const message = choice?.message ?? {}
  const content = typeof message.content === "string" ? message.content : ""
  const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : ""
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  return content.trim() !== "" || reasoning.trim() !== "" || toolCalls.length > 0
}

export function intentHeaders(action) {
  const headers = {}
  if (action) headers["x-orcaterm-action"] = action
  return headers
}

/** `init.body` 可能是字符串 / 字节 / 对象（magpie 传的是 JSON 字符串）*/
export function parseInitBody(body) {
  if (body === undefined || body === null) return {}
  if (typeof body === "object" && !(body instanceof ArrayBuffer) && !ArrayBuffer.isView(body)) return body
  const text = typeof body === "string" ? body : new TextDecoder().decode(toBytes(body))
  // 坏 JSON 必须抛出去：调用方的 catch 会回 400。
  // 旧实现静默返回 {}，结果拿一条空的 “no content” 消息去打上游（还会计费）。
  return JSON.parse(text)
}
