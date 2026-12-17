// src/tests/agent.test.mjs —— agent 维度（0.2.0）
//
// 4 个 agent 是 2026-12-02 真实凭据实测出来的（对照实验 + 92 名字扫描）：
// 「服务繁忙」是「查不到 agent」的通用回答，所以表里只放拿到过真实正文的名字。
// 这里的测试只验证**路由的纯函数语义**（前缀解析 / URL / cid / 分桶）与 mock 端到端，不打真网络。

import test from "node:test"
import assert from "node:assert/strict"

import {
  AGENTS,
  DEFAULT_AGENT,
  splitAgentModel,
  agentFor,
  chatUrlFor,
  newConversationId,
  CHAT_URL,
} from "../src/context.mjs"
import { prepareChat, credentialOf, loaderHook } from "../src/hooks/loader.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"

test("AGENTS：4 个实测命中的名字，lighthouse 是默认", () => {
  assert.deepEqual([...AGENTS], ["lighthouse", "orcaterm", "cvm", "ssl"])
  assert.equal(DEFAULT_AGENT, "lighthouse")
})

test("agentFor：模型前缀 > option > 环境变量 > 默认", () => {
  assert.equal(agentFor("cvm/glm-5.3", "ssl"), "cvm")
  assert.equal(agentFor("glm-5.3", "ssl"), "ssl")
  assert.equal(agentFor("glm-5.3", ""), "lighthouse")
  process.env.LIGHTHOUSE_AGENT = "orcaterm"
  try {
    assert.equal(agentFor("glm-5.3", ""), "orcaterm")
    assert.equal(agentFor("glm-5.3", "ssl"), "ssl")
  } finally {
    delete process.env.LIGHTHOUSE_AGENT
  }
})

test("splitAgentModel：agent 前缀 / 具名空间 / magpie 路由前缀 三种形态", () => {
  assert.deepEqual(splitAgentModel("cvm/kimi-k3"), { agent: "cvm", id: "kimi-k3" })
  assert.deepEqual(splitAgentModel("SSL/GLM-5.3"), { agent: "ssl", id: "GLM-5.3" })
  assert.deepEqual(splitAgentModel("TokenHub/glm-5.3"), { agent: "", id: "TokenHub/glm-5.3" })
  assert.deepEqual(splitAgentModel("Hunyuan3/hy3"), { agent: "", id: "Hunyuan3/hy3" })
  assert.deepEqual(splitAgentModel("lighthouse/TokenHub/glm-5.3"), {
    agent: "",
    id: "lighthouse/TokenHub/glm-5.3",
  })
  assert.deepEqual(splitAgentModel("glm"), { agent: "", id: "glm" })
  assert.deepEqual(splitAgentModel(""), { agent: "", id: "" })
  assert.deepEqual(splitAgentModel(undefined), { agent: "", id: "" })
})

test("agentFor：前缀优先，缺省回 DEFAULT_AGENT", () => {
  assert.equal(agentFor("cvm/kimi-k3"), "cvm")
  assert.equal(agentFor("TokenHub/glm-5.3"), "lighthouse")
  assert.equal(agentFor(""), "lighthouse")
})

test("agentFor：LIGHTHOUSE_AGENT 全局覆盖（非法值忽略）", () => {
  const old = process.env.LIGHTHOUSE_AGENT
  try {
    process.env.LIGHTHOUSE_AGENT = "ssl"
    assert.equal(agentFor("TokenHub/glm-5.3"), "ssl")
    assert.equal(agentFor("cvm/kimi-k3"), "cvm")
    process.env.LIGHTHOUSE_AGENT = "nope"
    assert.equal(agentFor("TokenHub/glm-5.3"), "lighthouse")
  } finally {
    if (old === undefined) delete process.env.LIGHTHOUSE_AGENT
    else process.env.LIGHTHOUSE_AGENT = old
  }
})

test("chatUrlFor：name= 段随 agent 变，未知回退默认", () => {
  for (const a of AGENTS) {
    assert.match(chatUrlFor(a), new RegExp("name=" + a + "&"))
  }
  assert.match(chatUrlFor("nope"), /name=lighthouse&/)
  assert.match(chatUrlFor("cvm"), /mode=0&csrfCode=&sseresume=true$/)
  assert.equal(CHAT_URL, chatUrlFor(DEFAULT_AGENT))
})

test("newConversationId：cid 尾缀随 agent 变，未知回退默认", () => {
  assert.match(newConversationId("cvm"), /^cid-[0-9a-f-]{36}-cvm$/)
  assert.match(newConversationId("ssl"), /-ssl$/)
  assert.match(newConversationId("nope"), /-lighthouse$/)
  assert.match(newConversationId(), /-lighthouse$/)
})

test("prepareChat 归一会剥掉 agent 前缀 —— loader 必须在归一**前**解析 agent（0.2.0 修的顺序 bug）", () => {
  const p = prepareChat({ model: "cvm/kimi-k3", messages: [{ role: "user", content: "hi" }] })
  assert.equal(p.model, "TokenHub/kimi-k3")
  assert.notEqual(agentFor(p.model), "cvm")
})

test("credentialOf：cookie 凭据归一不受 agent 影响（同一账号打所有入口）", () => {
  const skey = "Ab3xY9qL2mN8pR5tW7vZ0cE1fG4hJ6kM"
  const cred = credentialOf({
    type: "success",
    access: "uin=o123; skey=" + skey,
    metadata: { kind: "cookie", uin: "o123", skey },
  })
  assert.equal(cred.kind, "cookie")
  assert.equal(cred.uin, "o123")
  assert.equal(cred.skey, skey)
})

const SSE_OK = 'data: {"id":"x","content":"hao","reasoningContent":"","reasoning":false,"type":"ai","code":0}\n\ndata: [DONE]\n\n'

async function withMockFetch(fn) {
  const calls = []
  __setHttpFetchForTest(async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(SSE_OK, { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  const oldMin = process.env.LIGHTHOUSE_MIN_INTERVAL_MS
  process.env.LIGHTHOUSE_MIN_INTERVAL_MS = "0"
  try {
    const skey = "Ab3xY9qL2mN8pR5tW7vZ0cE1fG4hJ6kM"
    const authObj = {
      type: "success",
      access: "uin=o123; skey=" + skey,
      refresh: "uin=o123; skey=" + skey,
      expires: 0,
      accountId: "t",
      uid: "t:u:o123",
      metadata: { kind: "cookie", uin: "o123", skey },
    }
    const auth = await loaderHook({}, {})(async () => authObj)
    await fn(auth, calls)
  } finally {
    if (oldMin === undefined) delete process.env.LIGHTHOUSE_MIN_INTERVAL_MS
    else process.env.LIGHTHOUSE_MIN_INTERVAL_MS = oldMin
    __setHttpFetchForTest(null)
  }
}

test("端到端（mock fetch）：4 个前缀各自路由到正确的 name= / cid 尾缀 / 归一模型", async () => {
  await withMockFetch(async (auth, calls) => {
    for (const m of ["cvm/kimi-k3", "ssl/glm-5.3", "TokenHub/deepseek-v4-flash", "orcaterm/hy3"]) {
      const res = await auth.fetch("t", {
        body: JSON.stringify({ model: m, stream: false, messages: [{ role: "user", content: "hi" }] }),
      })
      await res.text()
    }
    assert.equal(calls.length, 4)
    const expected = [
      { name: "cvm", model: "TokenHub/kimi-k3", tail: "cvm" },
      { name: "ssl", model: "TokenHub/glm-5.3", tail: "ssl" },
      { name: "lighthouse", model: "TokenHub/deepseek-v4-flash", tail: "lighthouse" },
      { name: "orcaterm", model: "Hunyuan3/hy3", tail: "orcaterm" },
    ]
    calls.forEach((c, i) => {
      const name = (/[?&]name=([^&]+)/.exec(c.url) || [])[1]
      assert.equal(name, expected[i].name, "name= 段 #" + i)
      assert.equal(c.body.user?.setting?.model, expected[i].model, "归一模型 #" + i)
      assert.equal(String(c.body.conversationId).split("-").pop(), expected[i].tail, "cid 尾缀 #" + i)
    })
  })
})

test("会话分桶：同账号同 agent 复用 session；换 agent 必换 cid（上下文不串）", async () => {
  await withMockFetch(async (auth, calls) => {
    const req = (m) =>
      auth.fetch("t", { body: JSON.stringify({ model: m, stream: false, messages: [{ role: "user", content: "hi" }] }) })
    await (await req("cvm/kimi-k3")).text()
    await (await req("cvm/kimi-k3")).text()
    await (await req("ssl/kimi-k3")).text()
    const cids = calls.map((c) => c.body.conversationId)
    assert.equal(cids.length, 3)
    assert.equal(cids[0], cids[1], "同 agent 同 session 应复用 cid")
    assert.notEqual(cids[2], cids[0], "换 agent 必须换 cid")
    assert.match(cids[2], /-ssl$/)
  })
})
