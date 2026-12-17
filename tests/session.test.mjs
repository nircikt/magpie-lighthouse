// 会话 cid：内存 LRU + 跨冷启动落盘复用。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { sessionFor } from "../src/hooks/session.mjs"

const dir = mkdtempSync(join(tmpdir(), "lighthouse-session-"))

test.afterEach(() => {
  delete process.env.LIGHTHOUSE_STATE_DIR
  delete process.env.LIGHTHOUSE_SESSION_PERSIST
})

test("同一 lane+agent+session 在冷启动后复用同一个 cid；换 session 换 cid", () => {
  process.env.LIGHTHOUSE_STATE_DIR = dir
  process.env.LIGHTHOUSE_SESSION_PERSIST = "1"

  const first = sessionFor(new Map(), "lane-a", "session-1", "lighthouse").conversationId
  const second = sessionFor(new Map(), "lane-a", "session-1", "lighthouse").conversationId
  assert.equal(second, first, "新实例（模拟冷启动）必须从磁盘恢复 cid")

  const other = sessionFor(new Map(), "lane-a", "session-2", "lighthouse").conversationId
  assert.notEqual(other, first)

  const file = readFileSync(join(dir, "sessions.json"), "utf8")
  assert.ok(!file.includes("session-1"), "磁盘只存哈希，不存 sessionID 原文")
})

test("关掉落盘时只在内存复用", () => {
  process.env.LIGHTHOUSE_STATE_DIR = dir
  process.env.LIGHTHOUSE_SESSION_PERSIST = "0"
  const a = sessionFor(new Map(), "lane-b", "s", "lighthouse").conversationId
  const b = sessionFor(new Map(), "lane-b", "s", "lighthouse").conversationId
  assert.notEqual(b, a)
})

test.after(() => rmSync(dir, { recursive: true, force: true }))
