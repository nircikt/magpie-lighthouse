// 端到端：本地假上游 + 真实 httpFetch（node:http 直连），覆盖 loader 全链路。

import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loaderHook } from "../src/hooks/loader.mjs"

const dir = mkdtempSync(join(tmpdir(), "lighthouse-host-"))
const realFetch = globalThis.fetch

test.afterEach(() => {
  delete process.env.LIGHTHOUSE_CHAT_URL
  delete process.env.LIGHTHOUSE_STATE_DIR
  globalThis.fetch = realFetch
})

test("假上游 SSE：请求头、流式正文与非流式聚合都走真实 node:http", async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (c) => (body += c))
    req.on("end", () => {
      seen.push({ headers: req.headers, body })
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ content: "你" })}\n\n`)
      res.write(`data: ${JSON.stringify({ content: "好" })}\n\n`)
      res.end("data: [DONE]\n\n")
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()

  process.env.LIGHTHOUSE_STATE_DIR = dir
  process.env.LIGHTHOUSE_CHAT_URL = `http://127.0.0.1:${port}/chat?csrfCode=&sseresume=true`
  // 不让 DoH 打真网络：解析失败会退回直连 IP
  globalThis.fetch = async () => {
    throw new Error("doh disabled in test")
  }

  try {
    const creds = { type: "success", access: "uin=o1; skey=k", metadata: { kind: "cookie" } }
    const hook = loaderHook({}, { minIntervalMs: 0 })
    const descriptor = await hook(async () => creds)

    const streamed = await descriptor.fetch("https://ignored.example", {
      method: "POST",
      body: JSON.stringify({ model: "glm", messages: [{ role: "user", content: "hi" }], stream: true }),
    })
    assert.equal(streamed.status, 200)
    const streamedText = await streamed.text()
    assert.match(streamedText, /"content":"你"/)
    assert.match(streamedText, /"content":"好"/)

    const plain = await descriptor.fetch("https://ignored.example", {
      method: "POST",
      body: JSON.stringify({ model: "glm", messages: [{ role: "user", content: "hi" }], stream: false }),
    })
    assert.equal(plain.status, 200)
    const payload = await plain.json()
    assert.equal(payload.choices[0].message.content, "你好")

    assert.equal(seen.length, 2)
    assert.equal(seen[0].headers["accept-encoding"], "identity")
    assert.match(String(seen[0].headers.cookie), /uin=o1/)
    assert.equal(JSON.parse(seen[0].body).input.input, "hi")
  } finally {
    server.close()
  }
})
