// src/wire.mjs —— 上游 SSE → OpenAI chat.completion(.chunk)
//
// 上游的流比标准 SSE 脏得多，这个文件就是那层「脏活」：
//   · 三套正文来源：`content`（增量）/ `reasoningContent`（思考增量）/ `fullContent`（累计全文）
//     —— `fullContent` 必须换算成增量，否则整段正文会重复发一遍
//   · 行尾三种：`\n`、`\r\n`、只有 `\r`
//   · 一个 SSE 帧会被拆到多个 chunk 里；多字节汉字会被切在字符中间（TextDecoder 的 stream 模式）
//   · 上游常常**不发 `[DONE]` 就直接关流** → 自己补 finish_reason，否则客户端一直等
//   · 上游可能根本不发 SSE（HTTP 200 + HTML 登录页 / JSON 错误信封）→ 必须抛显式错误，
//     否则解析器静默吞掉，客户端收到一个空的 200 回答（SPEC 铁律 4）
//   · `stream_options.include_usage` → 末尾补一个 `choices: []` 的 usage 帧
//
// 另外透出上游的意图头 `X-OrcaTerm-Action`（ask / review / done）：上游经常先反问
// 「是否按这个思路开始执行？」，那是**正常 200 + finish_reason stop**，意图只在头里；
// 不透出的话客户端会把反问当成最终答案。

import { randomUUID } from "node:crypto"

import { DEFAULT_MODEL } from "./context.mjs"
import { classifyUpstream, redactUrl } from "./errors.mjs"

/** 只在开头读这么多字符用于判断「这是不是 SSE」。够看出 HTML/JSON，又不会拖慢首字节。 */
const HEAD_SNIFF_LIMIT = 4096

/** 收尾标记：OpenAI 客户端认它，缺了它有的 SDK 会一直等。 */
const DONE_FRAME = "data: [DONE]\n\n"

// ---- 错误 -------------------------------------------------------------------

/** classifyUpstream() 的结果 → 带 status/type/signIn 的 Error（loader 直接读这些字段）。 */
function upstreamFailure(info) {
  const err = new Error(String(info?.message ?? "上游返回了未知错误"))
  err.statusCode = Number(info?.status) || 502
  err.type = String(info?.type ?? "upstream_error")
  if (info?.signIn) err.signIn = info.signIn
  if (info?.code !== undefined) err.code = info.code
  return err
}

/** 任何上游 payload（JSON / 文本 / HTML / [ERROR] 文本）→ 归一错误。 */
function failureFrom(payload) {
  return upstreamFailure(classifyUpstream(payload))
}

function emptyFailure(message) {
  return upstreamFailure({ status: 502, type: "upstream_error", message })
}

/** 上游 usage → OpenAI usage；不完整就返回 null（宁可估算，也不编半个真值）。 */
function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens)
  const completion = Number(usage.completion_tokens ?? usage.output_tokens)
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return null
  const total = Number(usage.total_tokens)
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: Number.isFinite(total) ? total : prompt + completion,
  }
}

// ---- 小工具 -----------------------------------------------------------------

/**
 * 从「上游响应」上读一个头。
 * 兼容三种来源：`Response`（有 headers + body）、`{ body, headers }`、以及挂在流对象上的
 * `headers`。头值大小写不敏感。
 */
function headerValue(source, name) {
  const headers = source?.headers
  if (!headers) return ""
  const lower = String(name).toLowerCase()
  if (typeof headers.get === "function") {
    const v = headers.get(name)
    return v == null ? "" : String(v)
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const v = headers[key]
      return v == null ? "" : String(v)
    }
  }
  return ""
}

/** 把意图头交给调用方；回调自己炸了不该拖垮流。 */
function notifyAction(source, onAction) {
  if (typeof onAction !== "function") return
  const value = String(headerValue(source, "x-orcaterm-action") ?? "")
    .trim()
    .toLowerCase()
  if (!value) return
  try {
    onAction(value)
  } catch {
    /* 忽略：诊断回调的问题不是协议问题 */
  }
}

/** 未终止事件的硬上限：超过就报错，绝不让 buf 无限增长。 */
const MAX_PENDING_CHARS = 4 * 1024 * 1024

/**
 * 找 SSE 事件分隔符（空行）：`\n\n` / `\r\n\r\n` / `\r\r`。
 * `from` 是上次搜索的起点（留 3 字符重叠），避免每个 chunk 都从 0 重扫。
 */
function findEventEnd(buf, from = 0) {
  const start = Math.max(0, from)
  for (let i = start; i < buf.length; i++) {
    const ch = buf[i]
    if (ch !== "\n" && ch !== "\r") continue
    if (ch === "\n" && buf[i + 1] === "\n") return { at: i, len: 2 }
    if (ch === "\r" && buf[i + 1] === "\r") return { at: i, len: 2 }
    if (ch === "\r" && buf[i + 1] === "\n" && buf[i + 2] === "\r" && buf[i + 3] === "\n") {
      return { at: i, len: 4 }
    }
  }
  return null
}

/**
 * 切出一个 SSE 事件块 → `{ event, data, id, retry }`。
 *
 * 按规范把同一事件里的多个 `data:` 行用 `\n` 拼起来（旧实现逐行独立解析，
 * 上游一旦把 JSON 拆成多行就会整条丢）。注释行（`:` 开头）忽略。
 */
function parseEvent(raw) {
  const out = { event: "message", data: [], id: "", retry: "" }
  for (const line of String(raw).split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(":")) continue
    const colon = line.indexOf(":")
    if (colon < 0) continue
    const field = line.slice(0, colon)
    let value = line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "data") out.data.push(value)
    else if (field === "event") out.event = value
    else if (field === "id") out.id = value
    else if (field === "retry") out.retry = value
  }
  return { ...out, data: out.data.join("\n") }
}

function tryJson(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v === "object" ? v : null
  } catch {
    return null
  }
}

// ---- 读取上游 ---------------------------------------------------------------

/** 把各种「响应体」摊成字符串块流：string / bytes / ReadableStream / Response / 迭代器。 */
async function* chunksOf(source, control) {
  if (source == null) return
  if (typeof source === "string") {
    yield source
    return
  }
  if (ArrayBuffer.isView(source) || source instanceof ArrayBuffer) {
    yield source
    return
  }
  // Response 或 { body, headers }：真正的流在 .body 上（头已经被 notifyAction 读过了）
  if (typeof source.getReader !== "function" && "body" in Object(source)) {
    if (!source.body) throw emptyFailure("上游响应没有 body（空响应）")
    yield* chunksOf(source.body)
    return
  }
  if (typeof source.getReader === "function") {
    const reader = source.getReader()
    // 取消要能穿透到上游：客户端断开时读循环可能正卡在 reader.read()，
    // 只置一个标志永远不会被执行到。
    if (control) {
      control.cancelReader = () => {
        try {
          void reader.cancel().catch(() => {})
        } catch {
          /* 已经断了 */
        }
      }
    }
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined && value !== null) yield value
      }
    } finally {
      if (control) control.cancelReader = null
      // 客户端断开 / 提前收尾时把上游一起关掉，否则连接泄漏
      try {
        void reader.cancel().catch(() => {})
      } catch {
        /* 已经释放 */
      }
      try {
        reader.releaseLock()
      } catch {
        /* 还有未完成的 read 持有锁，取消完成后自然释放 */
      }
    }
    return
  }
  if (typeof source[Symbol.asyncIterator] === "function") {
    for await (const value of source) yield value
    return
  }
  if (typeof source[Symbol.iterator] === "function") {
    for (const value of source) yield value
    return
  }
  throw emptyFailure("无法读取上游响应体（既不是流也不是文本）")
}

/**
 * 读完整个上游流，逐帧回调；顺手把「这不是 SSE」「这是错误」「这是空流」判掉。
 *
 * @param {any} upstreamBody 上游响应体
 * @param {(frame: object) => void} onFrame 收到一个 `data:` JSON 对象
 * @param {{ cancelled?: boolean }} [control] 客户端取消时会被置位，读到下一块就收手
 * @returns {Promise<{frames: number, cancelled: boolean}>}
 */
async function readUpstream(upstreamBody, onFrame, control, onUsage, { idleMs = 90_000 } = {}) {
  const decoder = new TextDecoder()
  let buf = ""
  let head = ""
  let frames = 0
  let dirty = 0
  let done = false
  let aborted = false
  let scanFrom = 0
  let lastAt = Date.now()
  let idleTimer = null
  if (Number(idleMs) > 0) {
    idleTimer = setInterval(() => {
      if (Date.now() - lastAt <= idleMs) return
      // 上游在两次数据块之间装死：取消 reader 并把这次请求判成超时，
      // 否则 read() 可能永远不返回。
      if (control) control.stalled = true
      try {
        control?.cancelReader?.()
      } catch {
        /* 已经断了 */
      }
    }, Math.min(5_000, Math.max(500, Math.floor(idleMs / 4))))
    idleTimer.unref?.()
  }

  /**
   * 一个完整事件块 → 帧回调 / 结束标记 / 错误。
   * 返回 "done" | "aborted" | "continue"。
   */
  const handleEvent = (raw) => {
    const event = parseEvent(raw)
    const payload = event.data.trim()
    if (!payload) {
      // 没有 data 字段的块也可能是「上游根本没发 SSE」的 HTML/纯文本
      if (/^\s*<(?:!doctype|html|head|body|div|p|title|form|script)\b/i.test(String(raw ?? ""))) {
        throw failureFrom(raw)
      }
      return "continue"
    }
    if (payload === "[DONE]") return "done"
    // 上游用 [ABORTED] 表示「生成被中断」：不能再以 stop 收尾假装完整
    if (payload.startsWith("[ABORTED]")) return "aborted"
    if (payload.startsWith("[ERROR]")) {
      throw failureFrom(payload.replace(/^\[ERROR\]:?\s*/, "") || "上游在流里返回了错误")
    }

    const obj = tryJson(payload)
    if (!obj) {
      // 非 JSON 的 HTML / 纯文本 = 上游根本没发 SSE（常见于登录页/网关拦截）。
      // 旧实现只在流开头嗅探，正文开始后再出现就静默吞掉 → 截断答案假装成功。
      if (/^\s*<(?:!doctype|html|head|body|div|p|title|form|script)\b/i.test(payload)) {
        throw failureFrom(payload)
      }
      dirty += 1
      return "continue"
    }

    // data 帧里的错误信封（HTTP 200 + {"code":429} 是上游的常态）。
    const inner = unwrapFrame(obj) ?? obj
    if (inner && typeof inner === "object") {
      const usage = obj.usage ?? inner.usage
      if (usage && typeof usage === "object") onUsage?.(usage)
      const code = inner.code ?? inner.Code
      const failed = inner.error || (code !== undefined && ![0, 200].includes(Number(code)))
      if (failed) throw failureFrom(inner)
    }

    frames += 1
    onFrame(obj)
    return "continue"
  }

  try {
    for await (const value of chunksOf(upstreamBody, control)) {
      // 客户端已经断开：立刻收手（chunksOf 的 finally 会把上游 reader 一起取消）
      if (control?.cancelled) return { frames, cancelled: true, dirty, aborted: false, done: false }
      const text = typeof value === "string" ? value : decoder.decode(value, { stream: true })
      if (!text) continue
      lastAt = Date.now()

      // 只做「开头就是 HTML」的快速失败；之后逐事件解析，不再一次性嗅探整条流
      if (head.length < HEAD_SNIFF_LIMIT) {
        head += text
        if (head.replace(/^\uFEFF/, "").trimStart().startsWith("<")) throw failureFrom(head)
      }

      buf += text
      if (buf.length > MAX_PENDING_CHARS && !findEventEnd(buf, scanFrom)) {
        throw emptyFailure(`上游帧超过 ${MAX_PENDING_CHARS} 字符仍没有事件分隔符（疑似脏流）`)
      }

      for (;;) {
        const sep = findEventEnd(buf, scanFrom)
        if (!sep) break
        const raw = buf.slice(0, sep.at)
        buf = buf.slice(sep.at + sep.len)
        scanFrom = 0
        const verdict = handleEvent(raw)
        if (verdict === "done") {
          done = true
          break
        }
        if (verdict === "aborted") {
          aborted = true
          break
        }
        // 同一 chunk 里连续多个事件：从 0 接着找剩下的 buf
      }
      if (done || aborted) break
      scanFrom = Math.max(0, buf.length - 3)
    }
    // 冲掉 TextDecoder 里剩余的多字节尾巴
    buf += decoder.decode()
  } finally {
    if (idleTimer) clearInterval(idleTimer)
    /* chunksOf 自己负责释放 reader */
  }

  if (control?.stalled) {
    throw emptyFailure(`上游超过 ${Math.round(idleMs / 1000)}s 没有发送任何数据（空闲超时）`)
  }

  if (!done && !aborted && buf.trim()) {
    const verdict = handleEvent(buf)
    if (verdict === "done") done = true
    if (verdict === "aborted") aborted = true
  }
  if (aborted) return { frames, cancelled: false, dirty, aborted: true, done: false }
  if (!done && frames === 0) {
    const text = head.trim()
    if (!text) throw emptyFailure("上游返回了空响应（HTTP 200，没有任何内容）")
    // 流结束时才收全的 JSON / HTML / 纯文本：走同一条归一
    throw failureFrom(text)
  }
  if (done && frames === 0) throw emptyFailure("上游只发了结束标记，没有正文帧（空回复）")
  return { frames, cancelled: false, dirty, aborted: false, done }
}

// ---- 单帧语义 ---------------------------------------------------------------

/** 帧可能裸着，也可能包一层 `{data: {...}}`（两种都见过）。 */
function unwrapFrame(obj) {
  if (!obj || typeof obj !== "object") return null
  const inner = obj.data
  if (inner && typeof inner === "object" && !Array.isArray(inner)) return inner
  return obj
}

/**
 * `fullContent` 是「到目前完整的全文」，换算成这一帧该发出去的增量。
 *
 * 两种情况：
 *   · 接着上一帧往上写（前缀一致）→ 差值就是增量
 *   · 改写了前面的内容（前缀不一致）→ 差值没有意义，整段重发，让客户端看到完整的新文本。
 *     只取 slice(sent.length) 会把 "abc" 之后的 "xyzw" 发成 "w"，两半拼成乱码。
 */
function fullToDelta(full, sent) {
  if (full === sent) return ""
  if (full.startsWith(sent)) return full.slice(sent.length)
  return full
}

/**
 * 单帧解析：区分正文 / 思考 / 累计全文。
 *
 * `state` 记录已经发出去的内容（`sentContent` / `sentReasoning`），`fullContent` 的换算
 * 全靠它 —— 同一个 state 必须贯穿整条流，否则重复输出。
 *
 * @param {object} obj 上游帧
 * @param {{ sentContent?: string, sentReasoning?: string }} [state]
 * @returns {{ content?: string, reasoning?: string }}
 */
export function parseDelta(obj, state = {}) {
  const d = unwrapFrame(obj)
  const out = {}
  if (!d) return out

  const sentContent = typeof state.sentContent === "string" ? state.sentContent : ""
  const sentReasoning = typeof state.sentReasoning === "string" ? state.sentReasoning : ""

  let content = ""
  if (typeof d.fullContent === "string") {
    content = fullToDelta(d.fullContent, sentContent)
  } else if (typeof d.content === "string") {
    content = d.content
  }
  if (content) {
    out.content = content
    state.sentContent = sentContent + content
  }

  // `reasoningContent` 是思考增量；少数实现叫 `reasoning`（字符串）。
  // `reasoning: true` 只是「这一帧是思考」的布尔标记，没有正文，别当文本发出去。
  let reasoning = ""
  if (typeof d.reasoningContent === "string") reasoning = d.reasoningContent
  else if (typeof d.reasoning === "string") reasoning = d.reasoning
  if (reasoning) {
    out.reasoning = reasoning
    state.sentReasoning = sentReasoning + reasoning
  }

  return out
}

// ---- OpenAI 形状 -------------------------------------------------------------

/** 上游不给 token 数，这里按字符估：CJK 约 1 token/字，拉丁约 4 字符/token。 */
export function estimateTokens(text) {
  const full = String(text ?? "")
  if (!full) return 0
  // 超长文本按头尾采样，避免每次 usage 估算都扫几十万字
  const sample = full.length > 40_000 ? `${full.slice(0, 30_000)}${full.slice(-10_000)}` : full
  let tokens = 0
  for (const ch of sample) {
    tokens += ch.codePointAt(0) > 0x2e80 ? 1 : 0.25
  }
  return Math.ceil(tokens * (full.length / sample.length))
}

/**
 * 把上游 SSE 翻译成 OpenAI `chat.completion.chunk` 的**文本流**（ReadableStream<string>）。
 *
 * 为什么是字符串而不是字节：调用方拿到就能直接塞进 `Response`/SSE 写回，不需要再编码一次；
 * 解码的责任在这个文件里（多字节汉字切在字符中间只有这里看得见）。
 *
 * @param {any} upstreamBody 上游响应（`Response` / `ReadableStream` / 字符串都收）
 * @param {{ model?: string, includeUsage?: boolean, onAction?: (name: string) => void }} options
 */
export function translateSse(
  upstreamBody,
  { model, includeUsage = false, onAction, promptTokens = 0, includeReasoning = false, onError, idleMs = 90_000 } = {},
) {
  const modelName = String(model ?? "").trim() || DEFAULT_MODEL
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const state = { sentContent: "", sentReasoning: "" }
  /** 客户端断开时置位：让读循环在下一块就收手 */
  const control = { cancelled: false, cancelReader: null }
  /** 上游自己发的 usage（有就用它，别用估算值覆盖真值） */
  let upstreamUsage = null

  const frame = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    })}\n\n`

  // usage 帧的形状是固定的 `choices: []`：OpenAI 的客户端只在空 choices 的帧里读 usage
  const usageFrame = (usage) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: modelName,
      choices: [],
      usage,
    })}\n\n`

  return new ReadableStream({
    async start(controller) {
      let closed = false
      const push = (text) => {
        if (closed) return
        try {
          controller.enqueue(text)
        } catch {
          closed = true // 客户端已经走了
        }
      }

      try {
        // 意图头先透出：反问（ask/review）在正文开始前就该让调用方知道
        notifyAction(upstreamBody, onAction)

        // 第一帧带 role，客户端靠它初始化 message
        push(frame({ role: "assistant", content: "" }))

        // 边流边发，只在两种情况下刹车：
        //   ① 已经看到信封开口 {"action": → 从那里起一律不发（末尾统一砍掉）；
        //   ② 尾部正好是开口的前半截（跨帧断开，比如这帧末尾只有一个 `{`）→ 留到下一帧再判。
        // `sentVisible` 记录**实际发出去的正文**：收尾时按它算差集，而不是按原始累计串下标，
        // 否则整段信封被替换成 taskCompletion 后索引会错位（会丢第一个字）。
        let emitted = 0
        let sentVisible = ""
        let lastAction = ""
        const MARK = /\{\s*"action"\s*:/i
        const PARTIAL = /\{\s*(?:"(?:a(?:c(?:t(?:i(?:o(?:n)?)?)?)?)?)?)?\s*:?\s*$/i
        // 模型常把信封当代码块写：```json ⏎ {"action":…} ⏎ ```
        // 围栏开头时先按住最多 256 字符：确认是普通代码块就尽快恢复流式。
        const FENCE_START = /^\s*```/i
        const FENCE_HOLD_LIMIT = 256
        const flushPrefix = () => {
          const acc = state.sentContent ?? ""
          const m = MARK.exec(acc)
          let safeLen
          if (m) {
            safeLen = m.index
          } else if (FENCE_START.test(acc)) {
            safeLen = acc.length > FENCE_HOLD_LIMIT ? acc.length : 0
          } else {
            const p = PARTIAL.exec(acc)
            safeLen = p ? p.index : acc.length // 可能是开口的半截 → 先留着
          }
          // 围栏紧贴在信封前：不要把围栏先发出去（流式无法回撤）
          if (m) {
            const fence = /```(?:json)?\s*$/i.exec(acc.slice(0, safeLen))
            if (fence) safeLen = fence.index
          }
          if (safeLen > emitted) {
            const chunk = acc.slice(emitted, safeLen)
            emitted = safeLen
            sentVisible += chunk
            push(frame({ content: chunk }))
          }
        }

        const done = await readUpstream(
          upstreamBody,
          (obj) => {
            const inner = unwrapFrame(obj) ?? obj
            const action = String(inner?.action ?? inner?.Action ?? "").toLowerCase()
            if (action && action !== lastAction && /^(ask|review|done)$/.test(action)) {
              lastAction = action
              // 首帧之后才出现的意图：头已经发出去了，用自定义事件补一条，客户端可忽略
              push(`event: action\ndata: ${JSON.stringify({ action })}\n\n`)
            }
            const delta = parseDelta(obj, state)
            if (delta.reasoning && includeReasoning) push(frame({ reasoning_content: delta.reasoning }))
            if (delta.content) flushPrefix()
          },
          control,
          (usage) => {
            upstreamUsage = usage
          },
          { idleMs },
        )
        // 客户端已经走了：不要再补帧，也别把上游读下去
        if (control.cancelled || done.cancelled) {
          closed = true
          try {
            controller.close()
          } catch {
            /* 已被取消 */
          }
          return
        }

        // 收尾：处理信封，再按「实际已发正文」补齐差集
        let finalText = stripAnswerEnvelope(state.sentContent ?? "")
        // 只有思考没有正文：把思考当正文补发。否则客户端显示一个空白回答，
        // 而用户看到的「模型没说话」其实只是它想完了没说。
        if (!finalText.trim() && includeReasoning && state.sentReasoning) finalText = state.sentReasoning
        if (finalText.startsWith(sentVisible)) {
          const rest = finalText.slice(sentVisible.length)
          if (rest) push(frame({ content: rest }))
        } else if (!sentVisible.startsWith(finalText)) {
          // 信封把前面的内容改写了（例如整段只剩 taskCompletion）：只能整段补发
          push(frame({ content: finalText }))
        }
        state.sentContent = finalText

        // 有帧但一个字都没有 → 显式报错，不做静默空回复（SPEC 铁律 4）
        if (!state.sentContent.trim()) {
          throw emptyFailure("上游返回了空回复（有数据帧但没有正文）")
        }

        // 上游不发 [DONE] 就关流是常态：finish_reason 必须由我们补上。
        // [ABORTED] 不是正常结束，标 length 让客户端知道答案被截断。
        push(frame({}, done.aborted ? "length" : "stop"))
        if (includeUsage) {
          const completion = estimateTokens(state.sentContent)
          const usage = normalizeUsage(upstreamUsage) ?? {
            prompt_tokens: Math.max(0, Number(promptTokens) || 0),
            completion_tokens: completion,
            total_tokens: Math.max(0, Number(promptTokens) || 0) + completion,
          }
          push(usageFrame(usage))
        }
        push(DONE_FRAME)
        closed = true
        try {
          controller.close()
        } catch {
          /* 已经关闭 */
        }
      } catch (err) {
        try {
          onError?.(err)
        } catch {
          /* 回调问题不是协议问题 */
        }
        // 首字节已经发出去了，HTTP 状态码改不了。旧实现走 controller.error，
        // 客户端只看到断流；这里改成标准 SSE 错误帧 + [DONE]，至少把 401/429 的语义送到。
        const stalled = Boolean(control?.stalled)
        const message = stalled
          ? `上游超过 ${Math.round(Number(idleMs) / 1000)}s 没有发送任何数据（空闲超时）`
          : redactUrl(String(err?.message ?? err ?? "")).slice(0, 500) || "上游流在首字节后中断"
        const status = stalled ? 504 : Number(err?.statusCode) || 502
        const type = String(err?.type ?? (status === 429 ? "rate_limit_error" : status === 401 ? "authentication_error" : "upstream_error"))
        const code = err?.code ?? (status === 429 ? "rate_limited" : status === 401 ? "sign_in_expired" : "upstream_error")
        push(`event: error\ndata: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: modelName, choices: [], error: { message, type, code, status, ...(err?.signIn ? { signIn: err.signIn } : {}) } })}\n\n`)
        push(DONE_FRAME)
        closed = true
        try {
          controller.close()
        } catch {
          /* 已被取消 */
        }
      }
    },
    cancel() {
      // 客户端断开：标记取消，并立刻取消上游 reader（只置标志的话，
      // 读循环可能正卡在 reader.read()，永远执行不到下一轮检查）
      control.cancelled = true
      try {
        control.cancelReader?.()
      } catch {
        /* 已经断了 */
      }
    },
  })
}

/** JSON 字符串转义表（读信封里的答案用） */
const JSON_ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }
void JSON_ESCAPES

/**
 * 这个对象是不是上游的「动作信封」：`{action, taskCompletion}`（键名大小写都认）。
 *
 * 上游把回答包在自己的 ACP 消息里，网页端会 `JSON.parse` 后只显示 `taskCompletion`。
 * 原样透给 OpenAI 客户端，用户看到的就是一坨 JSON。
 *
 * ⚠ 必须要求 `taskCompletion` 是字符串：模型正常回答里也会出现
 * `{"action":"restart"}` 这类 JSON，只凭 action 就把尾部整段砍掉会误删用户要的内容。
 */
export function isActionEnvelope(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const completion = obj.taskCompletion ?? obj.TaskCompletion
  const action = obj.action ?? obj.Action
  return typeof completion === "string" && typeof action === "string" && action.trim() !== ""
}

/**
 * 整段回答就是信封 → 取出 `taskCompletion`；不是信封就原样返回。
 *
 * 前缀 ```json 围栏先剥掉（模型常把 JSON 当代码块写）。
 */
export function unwrapAnswer(text) {
  const raw = String(text ?? "")
  const s = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim()
  if (!s.startsWith("{")) return raw
  let obj
  try {
    obj = JSON.parse(s)
  } catch {
    return raw // 还在流、或模型自己写了花括号：不动它
  }
  if (isActionEnvelope(obj)) {
    const completion = obj.taskCompletion ?? obj.TaskCompletion
    return typeof completion === "string" ? completion : raw
  }
  // 反问/审查信封没有 taskCompletion：把问题/说明文本取出来，别让用户看到裸 JSON
  const action = String(obj.action ?? obj.Action ?? "").toLowerCase()
  if (action === "ask" || action === "review") {
    const text = obj.question ?? obj.Question ?? obj.message ?? obj.Message ?? obj.content
    if (typeof text === "string" && text.trim()) return text
  }
  return raw
}

/**
 * 信封缀在正文**后面**（流式最常见的形态）：从尾部把它砍掉。
 *
 * 从最后一个 `{"action"` 往前试：第一个尾部能整体 `JSON.parse` 成功且前面还有正文的位置就砍。
 * 围栏算信封的一部分，不留在正文里。
 */
export function stripTrailingEnvelope(text) {
  const raw = String(text ?? "")
  const opening = /\{\s*"action"\s*:/gi
  const starts = []
  let m
  while ((m = opening.exec(raw))) starts.push(m.index)
  for (let k = starts.length - 1; k >= 0; k--) {
    let idx = starts[k]
    const before = raw.slice(0, idx)
    const fence = before.match(/```(?:json)?\s*$/i)
    if (fence) idx = before.length - fence[0].length
    const tail = raw
      .slice(starts[k])
      .trim()
      .replace(/\s*```$/, "")
      .trim()
    try {
      const obj = JSON.parse(tail)
      const keep = raw.slice(0, idx).replace(/\s+$/, "")
      if (isActionEnvelope(obj) && keep.trim()) return keep
      // 尾部 ask/review 信封：保留正文，把问题文本接在后面，别把整段 JSON 透给用户
      const action = String(obj.action ?? obj.Action ?? "").toLowerCase()
      if ((action === "ask" || action === "review") && keep.trim()) {
        const question = obj.question ?? obj.Question ?? obj.message ?? obj.Message ?? obj.content
        if (typeof question === "string" && question.trim()) return `${keep}\n\n${question.trim()}`
      }
    } catch {
      /* 从这里解析不成一个完整对象：试更靠前的开口 */
    }
  }
  return raw
}

/** 统一入口：整段信封 → 取 taskCompletion；尾部信封 → 砍掉；都不是 → 原样 */
export function stripAnswerEnvelope(text) {
  const raw = String(text ?? "")
  const whole = unwrapAnswer(raw)
  if (whole !== raw) return whole
  return stripTrailingEnvelope(raw)
}

/**
 * 非流式：把 SSE 流聚合成一个完整的 `chat.completion` 对象。
 *
 * 与流式共用同一套帧语义（`parseDelta`），两条路径不会各自漂移。
 */
export async function collectCompletion(
  upstreamBody,
  { model, onAction, promptTokens = 0, includeReasoning = false } = {},
) {
  const modelName = String(model ?? "").trim() || DEFAULT_MODEL
  const state = { sentContent: "", sentReasoning: "" }
  let upstreamUsage = null

  notifyAction(upstreamBody, onAction)
  const done = await readUpstream(
    upstreamBody,
    (obj) => {
      parseDelta(obj, state) // 累积发生在 state 上
    },
    { cancelled: false },
    (usage) => {
      upstreamUsage = usage
    },
  )

  let content = state.sentContent
  if (!content && includeReasoning && state.sentReasoning) content = state.sentReasoning
  // 上游常把答案包进自己的动作信封：{"action":"completion","taskCompletion":"…"}
  // 直接透传用户会看到一堆带花括号的 JSON（实测 kimi-k3 就这样）
  content = stripAnswerEnvelope(content)
  if (!String(content).trim()) throw emptyFailure("上游返回了空回复（有数据帧但没有正文）")

  const message = { role: "assistant", content }
  if (includeReasoning && state.sentReasoning) message.reasoning_content = state.sentReasoning

  const completionTokens = estimateTokens(content)
  const usage = normalizeUsage(upstreamUsage) ?? {
    prompt_tokens: Math.max(0, Number(promptTokens) || 0),
    completion_tokens: completionTokens,
    total_tokens: Math.max(0, Number(promptTokens) || 0) + completionTokens,
  }

  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [{ index: 0, message, finish_reason: done.aborted ? "length" : "stop", logprobs: null }],
    usage,
  }
}
