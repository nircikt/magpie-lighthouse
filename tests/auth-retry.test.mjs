// 一次性认证 POST 不允许自动重试。

import test from "node:test"
import assert from "node:assert/strict"

import { exchangeWechatCode, refreshOAuthToken } from "../src/login/wechat.mjs"

test("refreshOAuthToken 显式 retry:0", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(init)
    return Response.json({ data: { Response: { AccessToken: "next-access" } } })
  }
  await refreshOAuthToken("old", { fetchImpl, refreshToken: "rt", base: "https://example.test" })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].retry, 0)
})

test("exchangeWechatCode 显式 retry:0", async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push(init)
    return Response.json({ code: 0, data: { accessToken: "a", userId: "u" } })
  }
  await exchangeWechatCode({ code: "c", state: "s", fetchImpl, base: "https://example.test" })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].retry, 0)
})
