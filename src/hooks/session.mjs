// 账号 + agent + 客户端 session → 上游 conversationId。
//
// 宿主可能每个请求冷启动插件，纯内存 Map 会让同一 sessionID 每次换一个新 cid。
// 这里在内存 LRU 之外加一层磁盘（<stateDir>/sessions.json，24h TTL、512 条上限），
// 冷启动也能复用同一个 cid；键是哈希（不落 sessionID 原文）。

import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { DEFAULT_AGENT, newConversationId } from "../context.mjs"
import { withFileLockSync } from "../lock.mjs"

/** 上游会话表上限：登录/会话多了不能无限涨 */
export const SESSION_CAP = 512
const SESSION_TTL_MS = 24 * 60 * 60 * 1000

function stateDir() {
  return String(process.env.LIGHTHOUSE_STATE_DIR ?? "").trim() || join(homedir(), ".magpie-lighthouse")
}

function storeFile() {
  return join(stateDir(), "sessions.json")
}

function shouldPersist() {
  if (process.env.LIGHTHOUSE_SESSION_PERSIST === "1") return true
  if (process.env.LIGHTHOUSE_SESSION_PERSIST === "0") return false
  // 测试进程默认不落盘，避免把临时会话写进用户目录
  return !process.env.NODE_TEST_CONTEXT
}

function loadStore() {
  try {
    if (!existsSync(storeFile())) return { entries: {} }
    const parsed = JSON.parse(readFileSync(storeFile(), "utf8"))
    return parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object"
      ? parsed
      : { entries: {} }
  } catch {
    return { entries: {} }
  }
}

function saveStore(store) {
  try {
    mkdirSync(stateDir(), { recursive: true })
    if (process.platform !== "win32") {
      try {
        chmodSync(stateDir(), 0o700)
      } catch {
        /* 文件系统不支持 */
      }
    }
    const target = storeFile()
    const tmp = `${target}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(store))
    if (process.platform !== "win32") {
      try {
        chmodSync(tmp, 0o600)
      } catch {
        /* 文件系统不支持 */
      }
    }
    renameSync(tmp, target)
  } catch {
    /* 落盘失败不影响本次会话 */
  }
}

function prune(entries, now = Date.now()) {
  const kept = Object.entries(entries).filter(([, entry]) => entry && now - Number(entry.at || 0) < SESSION_TTL_MS)
  kept.sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0))
  return Object.fromEntries(kept.slice(0, SESSION_CAP))
}

export function sessionFor(sessions, key, sessionId, agent = DEFAULT_AGENT) {
  // sessionID 是客户端给的任意字符串：哈希后再当键（不把原文留在内存表/磁盘里），并限长
  const raw = String(sessionId ?? "").trim()
  const safe = raw ? createHash("sha256").update(raw).digest("hex").slice(0, 16) : "default"
  const mapKey = `${key}:${String(agent)}:${safe}`
  let session = sessions.get(mapKey)
  if (session) {
    // LRU：命中的条目挪到队尾
    sessions.delete(mapKey)
    sessions.set(mapKey, session)
    return session
  }

  // 冷启动恢复：同一 session 沿用之前的 cid
  if (shouldPersist()) {
    const store = loadStore()
    const saved = store.entries[mapKey]
    if (saved && typeof saved.cid === "string" && Date.now() - Number(saved.at || 0) < SESSION_TTL_MS) {
      session = { conversationId: saved.cid }
      sessions.set(mapKey, session)
      return session
    }
  }

  // 只淘汰最老的一条，不能 sessions.clear() —— 那会把所有账号的 cid 一起重置
  if (sessions.size >= SESSION_CAP) {
    const oldest = sessions.keys().next().value
    if (oldest !== undefined) sessions.delete(oldest)
  }
  session = { conversationId: newConversationId(agent) }
  sessions.set(mapKey, session)

  if (shouldPersist()) {
    // 多个冷启动进程可能同时新建会话：read-modify-write 必须加锁，否则丢 cid
    withFileLockSync(stateDir(), "sessions.lock", () => {
      const store = loadStore()
      store.entries = prune({ ...store.entries, [mapKey]: { cid: session.conversationId, at: Date.now() } })
      saveStore(store)
    })
  }
  return session
}
