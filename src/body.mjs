// src/body.mjs —— OpenAI 请求体 → Lighthouse 请求体
//
// 上游的形状（SPEC §1.1）只有「一个 input + 一段历史」，没有 system 字段，也没有多轮结构。
// 所以这里的活儿是把 OpenAI 的 messages 压成它认的样子：
//   · system/developer → 服务端高优先级槽位 `input.emphasisPrompt`（真正生效的地方）
//                        + `input.input` 前缀（兜底：上游改形状时不至于整段人设消失）
//   · 历史            → 纯文本 transcript 写进 `input.input`（historyMessages 恒空）
//   · 工具调用/结果    → 降级成文本轮次（上游不执行工具，SPEC §3）
//
// ⚠ `input.id` 必须是 uuid v4：用 `in-`+hex 会被上游判 `Invalid inputId`。
// ⚠ `historyMessages` 恒空：那个字段的条目类型在 `type` 而不是 `role`，填错上游在它自己
//    handler 里 `[type] is not a function`；填对了它也会把历史回显进答案里。

import { createHash, randomUUID } from "node:crypto"

import {
  DEFAULT_MODEL,
  KEEP_RECENT_MESSAGES,
  MAX_TOKENS_CAP,
  TRIM_TARGET_CHARS,
  TRIM_THRESHOLD_CHARS,
  VISION_MODEL_IDS,
  canonicalModelId,
  modelSpecs,
  newConversationId,
} from "./context.mjs"

/** 上游对 `input.input` 提示词的首尾标记：不清不楚的拼接会让模型把人设当成用户发言。 */
const SYSTEM_OPEN = "[system instructions, higher priority than the conversation]"
const SYSTEM_CLOSE = "[end of system instructions]"
const HISTORY_OPEN = "[earlier in this conversation]"
const HISTORY_CLOSE = "[end of earlier conversation]"

/** 空输入也得给点东西：上游 `input.input` 为空会直接 400/空回复。 */
const NO_INPUT_NOTE = "(no content was given; ask briefly what is needed)"
/** 上一轮以 assistant 结尾（「继续」请求）时给上游的输入占位。 */
const CONTINUE_NOTE = "(no new user text; continue from the previous assistant message)"
/** system 单独预算：它会在 emphasisPrompt 与 input 前缀各放一份，不能无限长。 */
const SYSTEM_BUDGET_CHARS = 16_000
/** 单条输入被硬截断时留的标记。 */
const TRUNC_NOTE = "\n…[truncated to fit the input budget]"

const THINKING_BY_ID = new Map(modelSpecs().map((s) => [s.id, s.thinking]))

/**
 * 宿主 / harness 追加的「提醒」消息常以 user 角色出现（`<system-reminder>`、
 * `[harness reminder]`）。它不是用户这一轮的问题，不能抢走 input 落点。
 */
const INJECTED_USER_RE =
  /^\s*(?:<(?:system[-_ ]?reminder|harness[-_ ]?reminder)\b|\[(?:system|harness)[-_ ]?reminder\]|<harness\b)/i

function isInjectedUser(message) {
  if (message?.injected === true || message?.metadata?.injected === true) return true
  if (/reminder|injected/i.test(String(message?.name ?? ""))) return true
  return INJECTED_USER_RE.test(textOf(message?.content))
}

/**
 * 把一条 message 的 content 摊成纯文本。
 * 图片块换成 `"[image]"` 占位：presence 要让模型知道有图（真图走 files[]），
 * 但不能把 base64 灌进提示词里（几十万字符，直接把上下文顶爆）。
 */
export function textOf(content, { vision = true } = {}) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (!part || typeof part !== "object") return ""
        if (typeof part.text === "string") return part.text
        if (part.type === "image_url" || part.type === "image" || part.type === "input_image") {
          return vision ? "[image]" : "[image omitted: this model cannot see images]"
        }
        return ""
      })
      .filter(Boolean)
      .join("\n")
  }
  if (content == null) return ""
  return String(content)
}

/** 一条 message 的字符量：只算正文，不算结构开销（估算口径，用于裁剪判定）。 */
function charsOf(message) {
  return textOf(message?.content).length
}

function isSystemRole(message) {
  const role = message?.role
  return role === "system" || role === "developer"
}

/**
 * 从 messages 里摘出 system 文本（按出现顺序，去空，段间空行）。
 *
 * 上游没有 system 字段，这些文本最终落到 `emphasisPrompt`（服务端高优先级位，实测能压过
 * 上游默认运维人设）。拼进 `input.input` 的那份只是兜底 —— 实测「`[System]` 段塞输入」
 * 会被当成普通用户发言，所以不能只靠它。
 */
export function extractSystem(messages) {
  const list = Array.isArray(messages) ? messages : []
  return list
    .filter(isSystemRole)
    .map((m) => textOf(m?.content).trim())
    .filter(Boolean)
    .join("\n\n")
}

/**
 * 历史裁剪：超过 `limitChars`（默认 20 万字符）就从**最老**的非 system 消息开始丢，
 * 一直丢到 `targetChars`（默认 10 万）以下并且不超过 `keepTurns` 条。
 *
 * 为什么要裁到 10 万而不是刚好 20 万：裁剪本身有代价（丢上下文），刚好卡在阈值上会让
 * 之后每个请求都重新裁一次、每次都丢掉一点点。一次裁一半，能撑很久。
 * 为什么 system 永不丢：那是人设与约束，丢了会让模型行为直接跑偏。
 * 为什么最后一条永不丢：那是用户这一轮的问题。
 *
 * @returns {{ messages: any[], trimmed: boolean, dropped: number, beforeChars: number, afterChars: number }}
 */
export function trimTranscript(
  messages,
  { limitChars = TRIM_THRESHOLD_CHARS, keepTurns = KEEP_RECENT_MESSAGES, targetChars = TRIM_TARGET_CHARS } = {},
) {
  const list = Array.isArray(messages) ? messages : []
  const beforeChars = list.reduce((n, m) => n + charsOf(m), 0)
  if (beforeChars <= limitChars) {
    return { messages: list, trimmed: false, dropped: 0, beforeChars, afterChars: beforeChars }
  }

  /** 非 system 的条数：`keepTurns` 按「条」算（一条 = transcript 里一行）。 */
  let turns = list.reduce((n, m) => n + (isSystemRole(m) ? 0 : 1), 0)
  let afterChars = beforeChars
  let dropped = 0
  let cut = 0

  // 单次扫描找切点（旧的「每次 findIndex + splice」在几千条消息时是 O(n²)）。
  // system 永远保留，所以切点前的 system 条目会被 filter 收回。
  while (cut < list.length && turns > 1 && (afterChars > targetChars || turns > keepTurns)) {
    const message = list[cut]
    if (!isSystemRole(message)) {
      afterChars -= charsOf(message)
      turns -= 1
      dropped += 1
    }
    cut += 1
  }
  const kept = cut === 0 ? list.slice() : list.filter((message, index) => index >= cut || isSystemRole(message))

  return {
    messages: kept,
    trimmed: dropped > 0,
    dropped,
    beforeChars,
    afterChars: Math.max(0, afterChars),
  }
}

const IMAGE_EXTS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
}
// 说明：IMAGE_EXTS 现在只用于「识别这是不是图片 data URI」，
// 真正发上游的扩展名由 extFor() 决定（上游只认 png/jpeg/webp/gif 四种）。

/** 从内容块里取图片地址（data URI 与 http(s) 都认，OpenAI / Anthropic / Responses 三种写法）。 */
function imageUrlOf(part) {
  if (!part || typeof part !== "object") return ""
  if (part.type === "image_url" || part.type === "input_image") {
    if (typeof part.image_url === "string") return part.image_url
    if (typeof part.image_url?.url === "string") return part.image_url.url
    return ""
  }
  if (part.type === "image") {
    if (typeof part.image_url === "string") return part.image_url
    if (typeof part.image_url?.url === "string") return part.image_url.url
    // Anthropic 风格的 base64 源
    if (typeof part.source?.data === "string") {
      const media = part.source.media_type || "image/png"
      return `data:${media};base64,${part.source.data}`
    }
  }
  return ""
}

/**
 * 服务端接受的图片 MIME（ref-dsh-proxy/image-files.js 实测白名单）：
 * 只认 png / jpeg / webp / gif，其它一律会被拒。
 */
const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

/** 服务端限制（实测报错原文反推）：单文件 10 MB、文件数 10、总量 50 MB。 */
const IMAGE_LIMITS = { singleBytes: 10 * 1024 * 1024, count: 10, totalBytes: 50 * 1024 * 1024 }

/**
 * 这个模型能不能收图。
 *
 * 用**白名单**（context.mjs 的 `VISION_MODEL_IDS`）而不是黑名单：声明 `attachment: true`
 * 的模型必须与真正能读图的一致，否则 magpie 会把图丢过来、我们发上去、模型乱答，
 * 用户只会觉得「这插件识图不准」。能读的名单来自 ref-dsh-proxy 的实机结论。
 */
export function supportsImages(model) {
  return VISION_MODEL_IDS.has(canonicalModelId(String(model ?? "")))
}

/** 按 MIME 给扩展名 —— 服务端会看 name 的扩展名。 */
function extFor(media) {
  switch (media) {
    case "image/png":
      return "png"
    case "image/jpeg":
      return "jpg"
    case "image/webp":
      return "webp"
    case "image/gif":
      return "gif"
    default:
      return "png"
  }
}

/**
 * data URI → 上游 files[] 条目。
 *
 * ⚠ 上游**只认 `bytes`（裸 base64），不接受用 `uri` 传 data:/URL**（ref-dsh-proxy 实测）。
 *   所以这里只处理 data URI：远端 URL 我们不发（宁可留 `[image]` 占位，也不发一个必然失败的条目）。
 */
function fileFromDataUri(raw, index) {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/is.exec(raw)
  if (!m) return null
  const declared = String(m[1] ?? "").toLowerCase()
  // `image/jpg` 是常见别名，上游只认 image/jpeg
  const media = declared === "image/jpg" ? "image/jpeg" : declared
  if (!ALLOWED_MIME.has(media)) return null // 非白名单 MIME：上游会拒
  // 只有显式 `;base64` 才是 base64；裸露的 `AAAA` 不是可解码字节，别猜
  if (String(m[2] ?? "").toLowerCase() !== ";base64") return null
  const base64 = String(m[3] ?? "").replace(/\s+/g, "")
  if (!base64) return null
  // 只在本地算真实字节数（限额用）；发上去的仍是**裸 base64 字符串**。
  // 不解码：10MB 图解码一次就是一次几十 MB 的分配，公式足够。
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0
  const size = Math.floor((base64.length * 3) / 4) - padding
  if (size === 0) return null
  return {
    name: `image-${index}.${extFor(media)}`,
    mimeType: media,
    bytes: base64, // 裸 base64，不带 data: 前缀（上游只认这个形态）
    details: { acp: { type: "image", mimeType: media } },
    size,
  }
}

/**
 * 图片内容块 → 上游 `input.files[]`。
 *
 * 形状来自 ref-dsh-proxy/image-files.js 的实测：
 *   `{ name, mimeType, bytes, details: { acp: { type: "image", mimeType } } }`
 *
 * 去重：同一张图在 system / 多轮里重复出现时只发一次（上游按条目算上下文与体积）；
 * 限额：单文件 10 MB、最多 10 张、总量 50 MB —— 超出直接丢，不把请求撑爆。
 *
 * @returns {Array<{name:string,mimeType:string,bytes:string,details:object}>}
 */
export function toInputFiles(messages) {
  const list = Array.isArray(messages) ? messages : []
  const out = []
  const seen = new Set()
  let total = 0
  for (const message of list) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      const url = imageUrlOf(part)
      if (!url) continue
      const file = fileFromDataUri(url, out.length + 1)
      if (!file) continue
      // 以「归一后的字节」去重：同一张图只是多了换行/空白时不该重复发送；
      // 同时用哈希当 key，避免把几十 MB 的 data URI 原串留作 Map 键。
      const hash = createHash("sha1").update(file.bytes).digest("hex")
      if (seen.has(hash)) continue
      seen.add(hash) // 先登记再判限额：超限图不会在后续轮次被反复解码
      const size = file.size ?? 0
      if (size > IMAGE_LIMITS.singleBytes) continue
      if (out.length >= IMAGE_LIMITS.count) return out
      if (total + size > IMAGE_LIMITS.totalBytes) return out
      total += size
      const { size: _drop, ...entry } = file // size 只用于限额，不发给上游
      out.push(entry)
    }
  }
  return out
}

/**
 * 把客户端要的 max_tokens 夹到上游上限内。
 *
 * 上游请求体里**没有** max_tokens 字段（它的输出长度由自己决定），所以这个函数的作用是
 * 让 loader 先得到一个诚实的数字再决定往哪放（或直接不写）。返回值 `undefined` = 客户端
 * 没提要求，就不该替它编一个。
 */
export function clampMaxTokens(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return undefined
  return Math.min(Math.floor(n), MAX_TOKENS_CAP)
}

/**
 * 请求侧的思考开关。
 *
 * 规则：只允许把「静态表里会思考」的模型关掉；不允许给静态表关闭的模型强开
 * （给不支持思考的模型开它，上游会回空正文）。关闭的写法兼容常见的几种：
 * `reasoning_effort:"none"`、`thinking:false`、`thinking:{type:"disabled"}`、
 * `enable_thinking:false`。
 */
export function resolveThinking(body, specThinking) {
  if (!specThinking) return false
  if (body?.enable_thinking === false || body?.enableThinking === false) return false
  const raw = body?.reasoning_effort ?? body?.reasoningEffort ?? body?.thinking
  if (raw === false || raw === "none" || raw === "off") return false
  if (raw && typeof raw === "object" && (raw.type === "disabled" || raw.enabled === false || raw.enable === false)) {
    return false
  }
  return true
}

/**
 * OpenAI body → 上游 body。
 *
 * @param {any} body OpenAI 兼容请求体（`{ model, messages, ... }`）
 * @param {{ conversationId?: string, userId?: string }} options
 * @returns {{
 *   conversationId: string, user: object, input: object, stream: true, emphasisPrompt: string
 * }}
 *   ⚠ 返回对象上 `emphasisPrompt` 是**不可枚举**的：契约要求它在顶层可读，但上游真正读的
 *   位置是 `input.emphasisPrompt`（两份独立实现实测如此）。不把它放到顶层可枚举，
 *   是因为腾讯这套接口对未知字段零容忍（额度接口多一个字段就回 `property xxx should not exist`），
 *   而 `JSON.stringify` 正是 loader 发给上游的那一步 —— 不可枚举就不会多发一份。
 */
export function toUpstreamBody(body, { conversationId, userId } = {}) {
  const rawMessages = Array.isArray(body?.messages) ? body.messages : []
  const { messages } = trimTranscript(rawMessages)

  const modelId = canonicalModelId(body?.model ?? DEFAULT_MODEL)
  const vision = supportsImages(modelId)
  const specThinking = THINKING_BY_ID.get(modelId) ?? false
  const thinking = resolveThinking(body, specThinking)

  let systemText = extractSystem(messages)
  if (systemText.length > SYSTEM_BUDGET_CHARS) {
    systemText = `${systemText.slice(0, SYSTEM_BUDGET_CHARS)}\n…[system truncated]`
  }
  const files = toInputFiles(messages)

  /** transcript 轮次：`role` 决定它印成 `user:` 还是 `assistant:`，`kind` 只用来判断输入落点。 */
  const turns = []
  for (const message of messages) {
    const role = message?.role ?? "user"
    if (isSystemRole(message)) continue

    if (role === "tool") {
      // 空结果也要留一轮：agent 循环里「执行成功但没有输出」与「没有执行」是两件事，
      // 丢掉空结果会让下一轮把上一条工具调用当成用户提问。
      const text = textOf(message?.content, { vision }).trim()
      const id = message?.tool_call_id ?? ""
      turns.push({ role: "user", kind: "tool", content: `[tool result ${id}]\n${text || "(empty)"}` })
      continue
    }

    if (role === "assistant") {
      const text = textOf(message?.content, { vision }).trim()
      if (text) turns.push({ role: "assistant", kind: "assistant", content: text })
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
      if (calls.length) {
        const desc = calls
          .map((c) => {
            const args = c?.function?.arguments
            const argsText = typeof args === "string" ? args : JSON.stringify(args ?? {})
            const callId = c?.id ? ` id=${c.id}` : ""
            return `${c?.function?.name ?? "tool"}(${argsText})${callId}`
          })
          .join("\n")
        turns.push({ role: "assistant", kind: "call", content: `[called tool]\n${desc}` })
      }
      continue
    }

    const text = textOf(message?.content, { vision }).trim()
    if (!text) continue
    // harness 注入的提醒保留在历史里，但不参与「本轮提问」的选择
    turns.push({ role: "user", kind: isInjectedUser(message) ? "reminder" : "user", content: text })
  }

  // 这一轮的「提问」落在哪条上：
  //   · 最后一条是工具结果 / 工具调用 → 就是它（agent 循环：模型必须先看到工具结果才能继续）
  //   · 否则 → 最后一条有实质内容的 user 消息（跳过空消息与 harness 提醒）
  //   · 只有 assistant 结尾（用户点「继续」）→ 全部进历史，input 给一个继续占位
  // 其余全部当历史写进 transcript。上游没有结构化历史可用，这是唯一能保住上下文的办法。
  const last = turns.length - 1
  let inputIdx = -1
  let inputText = ""
  if (last >= 0 && (turns[last].kind === "tool" || turns[last].kind === "call")) {
    inputIdx = last
  } else {
    for (let i = last; i >= 0; i--) {
      if (turns[i].kind === "user") {
        inputIdx = i
        break
      }
    }
  }

  if (inputIdx >= 0) inputText = turns[inputIdx].content
  else if (turns.some((turn) => turn.kind === "assistant")) inputText = CONTINUE_NOTE

  const history = inputIdx > 0 ? turns.slice(0, inputIdx) : inputIdx === -1 ? turns.slice() : []

  const transcript = history
    .filter((t) => (t.content ?? "").trim())
    .map((t) => `${t.role}: ${t.content.trim()}`)
  const transcriptPrefix = transcript.length
    ? `${HISTORY_OPEN}\n${transcript.join("\n")}\n${HISTORY_CLOSE}\n\n`
    : ""

  // system 进 input.input 的那一份只是兜底 —— 真正的注入点是 emphasisPrompt。
  // 兜底只放前 2k 字符：完整 system 双份会白白多花一倍 token。
  const prefixSystem = systemText.length > 2000 ? `${systemText.slice(0, 2000)}\n…[system prefix truncated; full text is in emphasisPrompt]` : systemText
  const systemPrefix = prefixSystem ? `${SYSTEM_OPEN}\n${prefixSystem}\n${SYSTEM_CLOSE}\n\n` : ""

  // 硬预算：单条超长输入 / 全 system 会话都不能把请求撑爆。
  // 先按「整条历史行」丢最老的，再把仍超长的输入截断（保留头，尾部加标记）。
  const historyLines = transcript.slice()
  let content = systemPrefix + transcriptPrefix + (inputText ?? "")
  while (historyLines.length && content.length > TRIM_THRESHOLD_CHARS) {
    historyLines.shift()
    const rest = historyLines.length ? `${HISTORY_OPEN}\n${historyLines.join("\n")}\n${HISTORY_CLOSE}\n\n` : ""
    content = systemPrefix + rest + (inputText ?? "")
  }
  if (content.length > TRIM_THRESHOLD_CHARS) {
    const room = Math.max(0, TRIM_THRESHOLD_CHARS - (systemPrefix + (historyLines.length ? `${HISTORY_OPEN}\n${historyLines.join("\n")}\n${HISTORY_CLOSE}\n\n` : "")).length - TRUNC_NOTE.length)
    inputText = `${(inputText ?? "").slice(0, room)}${TRUNC_NOTE}`
    content = systemPrefix + (historyLines.length ? `${HISTORY_OPEN}\n${historyLines.join("\n")}\n${HISTORY_CLOSE}\n\n` : "") + inputText
  }
  if (!inputText.trim()) {
    const note = NO_INPUT_NOTE
    content = systemPrefix + (historyLines.length ? `${HISTORY_OPEN}\n${historyLines.join("\n")}\n${HISTORY_CLOSE}\n\n` : "") + note
  }

  // 服务端高优先级槽位：system。空串是合法的（= 不注入）。
  // 上游不执行客户端工具，本插件也不做工具桥 —— 这里只放 system。
  const emphasisPrompt = systemText

  // 模型不带视觉就主动丢图：glm-5.3 收到 files 会硬 400，hy3 收下但乱答（ref-dsh-proxy 实测）
  const usableFiles = vision ? files : []

  const upstream = {
    conversationId: conversationId || newConversationId(),
    user: {
      id: String(userId ?? ""),
      setting: {
        model: modelId,
        // 思考开关跟着模型的表走：给不支持思考的模型开它，上游会回空正文
        enableThinking: thinking,
        language: "zh",
        multimodal: usableFiles.length > 0,
        // 声明空清单 = 「不给它工具」。上游跑在 RE_ACT 模式，还能自己决定调用内置能力，
        // 所以工具一律不给、也不批准；痕迹不隐藏，真调了用户能看见。
        tools: [],
        mcpServers: [],
        uiServers: [],
        approvedTools: [],
        approvedMCPTools: [],
        hideToolMessage: false,
        isNormalToolMessageIgnored: false,
      },
    },
    input: {
      // 必须 uuid v4：形状不对上游回 `Invalid inputId`
      id: randomUUID(),
      type: "start",
      input: content,
      files: usableFiles,
      // 恒空：历史走 transcript（见文件头）
      historyMessages: [],
      // 上游真正读 emphasisPrompt 的地方
      emphasisPrompt,
    },
    stream: true,
  }

  Object.defineProperty(upstream, "emphasisPrompt", {
    value: emphasisPrompt,
    enumerable: false,
    configurable: true,
    writable: true,
  })

  return upstream
}
