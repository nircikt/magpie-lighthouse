// 传输层单元测试：重试次数、per-host 偏好、取消不翻转偏好。
// 全部离线：直连与代理都打桩，DoH 返回假 A 记录。

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "lighthouse-net-"))
process.env.LIGHTHOUSE_STATE_DIR = dir
const { __setDirectRequestForTest, httpFetch } = await import("../src/net.mjs")

const realFetch = globalThis.fetch
const stateFile = join(dir, "net-state.json")

function stubProxy(mode = "fail") {
  let calls = 0
  globalThis.fetch = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("doh.pub")) {
      return Response.json({ Answer: [{ type: 1, data: "127.0.0.1" }] })
    }
    calls += 1
    if (mode === "fail") throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" })
    return new Response("ok", { status: 200 })
  }
  return () => calls
}

test.afterEach(() => {
  globalThis.fetch = realFetch
  __setDirectRequestForTest(null)
  rmSync(stateFile, { force: true })
})

test("聊天 POST retry:0 → 只尝试一次直连 + 一次代理", async () => {
  let direct = 0
  __setDirectRequestForTest(async () => {
    direct += 1
    throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" })
  })
  const proxyCalls = stubProxy("fail")

  await assert.rejects(() =>
    httpFetch("https://lightai.example/chat", { method: "POST", body: "{}", retry: 0, ttfbMs: 50 }),
  )
  assert.equal(direct, 1, "计费 POST 不允许自动重放")
  assert.equal(proxyCalls(), 1)
})

test("默认 GET 仍保留 3 次尝试（直连 + 代理）", async () => {
  let direct = 0
  __setDirectRequestForTest(async () => {
    direct += 1
    throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" })
  })
  stubProxy("fail")

  await assert.rejects(() => httpFetch("https://lightai.example/models", { ttfbMs: 50 }))
  assert.equal(direct, 3)
})

test("传输偏好按 host 隔离：A 站失败不翻转 B 站", async () => {
  __setDirectRequestForTest(async () => {
    throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" })
  })
  stubProxy("fail")

  await assert.rejects(() => httpFetch("https://a.example/x", { retry: 2, ttfbMs: 50 }))
  const state = JSON.parse(readFileSync(stateFile, "utf8"))
  assert.ok(state.prefs["a.example"], "A 站应记录过失败偏好")
  assert.equal(state.prefs["b.example"], undefined)

  // B 站第一次请求必须仍从 direct 开始（没有继承 A 的 sticky 偏好）
  let directB = 0
  __setDirectRequestForTest(async () => {
    directB += 1
    throw Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" })
  })
  await assert.rejects(() => httpFetch("https://b.example/x", { retry: 0, ttfbMs: 50 }))
  assert.equal(directB, 1)
})

test("取消（AbortError）不写偏好、不再重试", async () => {
  let direct = 0
  __setDirectRequestForTest(async () => {
    direct += 1
    throw Object.assign(new Error("aborted"), { name: "AbortError" })
  })
  stubProxy("fail")

  await assert.rejects(() => httpFetch("https://c.example/x", { retry: 2, ttfbMs: 50 }), /aborted/)
  assert.equal(direct, 1)
  const exists = (() => {
    try {
      return JSON.parse(readFileSync(stateFile, "utf8")).prefs?.["c.example"]
    } catch {
      return undefined
    }
  })()
  assert.equal(exists, undefined)
})
