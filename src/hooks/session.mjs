// 账号 + agent + 客户端 session → 上游 conversationId（LRU，不清空全表）。

import { createHash } from "node:crypto"

import { DEFAULT_AGENT, newConversationId } from "../context.mjs"

/** 上游会话表上限：登录/会话多了不能无限涨 */
export const SESSION_CAP = 512

export function sessionFor(sessions, key, sessionId, agent = DEFAULT_AGENT) {
  // sessionID 是客户端给的任意字符串：哈希后再当键（不把原文留在内存表里），并限长
  const raw = String(sessionId ?? "").trim()
  const safe = raw ? createHash("sha256").update(raw).digest("hex").slice(0, 16) : "default"
  const mapKey = `${key}:${String(agent)}:${safe}`
  let session = sessions.get(mapKey)
  if (session) {
    // LRU：命中的条目挪到队尾
    sessions.delete(mapKey)
    sessions.set(mapKey, session)
  } else {
    // 只淘汰最老的一条，不能 sessions.clear() —— 那会把所有账号的 cid 一起重置
    if (sessions.size >= SESSION_CAP) {
      const oldest = sessions.keys().next().value
      if (oldest !== undefined) sessions.delete(oldest)
    }
    session = { conversationId: newConversationId(agent) }
    sessions.set(mapKey, session)
  }
  return session
}
