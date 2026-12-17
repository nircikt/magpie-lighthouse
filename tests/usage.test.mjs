import { afterEach, test } from "node:test"
import assert from "node:assert/strict"
import { __setHttpFetchForTest } from "../src/net.mjs"
import { __resetUsageCache, parseQuota, QUOTA_URL, usageHook } from "../src/hooks/usage.mjs"

afterEach(() => {
  __setHttpFetchForTest(null)
  __resetUsageCache()
})

const AUTH = { access: "test-access", metadata: { kind: "oauth" } }
const COOKIE_AUTH = { access: "uin=o1; skey=test-key", metadata: { kind: "cookie" } }
const unmapped = { code: "10070100", message: "未找到agent对应的业务，请配置后使用" }
const quota = {
  usedInput: 230.6574,
  usedOutput: 2.6391,
  limitTotal: 1000,
  cycleType: "month",
  cycleStartTime: "2026-12-01 00:00:00",
  cycleEndTime: "2026-12-31 23:59:59",
  agentIds: ["lighthouse"],
}
const envelope = (entry = quota) => ({ code: 0, data: [entry], error: null })

test("quota preserves fractional credits and parses the Beijing monthly reset", () => {
  const result = parseQuota(envelope(), "lighthouse")
  assert.equal(result.used, 23.32965)
  assert.equal(result.amount, 233.2965)
  assert.equal(result.limit, 1000)
  assert.equal(result.unit, "积分")
  assert.equal(result.startsAt, Date.parse("2026-12-01T00:00:00+08:00"))
  assert.equal(result.resetsAt, Date.parse("2027-01-01T00:00:00+08:00"))
  assert.equal(result.aside, undefined)
})

test("missing, invalid or other-business quota never becomes a zero balance", () => {
  for (const payload of [null, {}, unmapped, { code: 500, data: [quota] }, { ...envelope(), error: {} }]) {
    assert.equal(parseQuota(payload, "lighthouse"), null)
  }
  assert.equal(parseQuota(envelope(), "orcaterm"), null)
  for (const key of ["limitTotal", "usedInput", "usedOutput"]) {
    for (const value of [undefined, null, "", "1000", -1, NaN, Infinity]) {
      assert.equal(parseQuota(envelope({ ...quota, [key]: value }), "lighthouse"), null)
    }
  }
})

test("spent credits and unpublished cycle dates are handled without invented dates", () => {
  const result = parseQuota(envelope({ ...quota, limitTotal: 1, cycleEndTime: "invalid", cycleStartTime: null }), "lighthouse")
  assert.equal(result.used, 23329.65)
  assert.equal(result.amount, 233.2965)
  assert.equal(result.resetsAt, undefined)
  assert.equal(result.startsAt, undefined)
})

test("limitTotal=0 never becomes used:0 — the percentage is omitted, live usage is kept", () => {
  const result = parseQuota(envelope({ ...quota, limitTotal: 0 }), "lighthouse")
  assert.equal(result.used, undefined)
  assert.equal(result.limit, undefined)
  assert.equal(result.amount, 233.2965)
})

test("usage reads its exact agent and sends the official OAuth header", async () => {
  __setHttpFetchForTest(async (url, init) => {
    assert.equal(url, QUOTA_URL)
    assert.deepEqual(JSON.parse(init.body), { agentId: ["lighthouse"] })
    assert.equal(init.headers.authorization, "Bearer test-access")
    assert.equal(init.headers["x-product"], "orcaterm")
    assert.equal(init.headers.cookie, undefined)
    assert.ok(init.signal instanceof AbortSignal)
    return Response.json(envelope())
  })
  assert.deepEqual(await usageHook()(async () => AUTH), { windows: [parseQuota(envelope(), "lighthouse")] })
})

test("an unmapped Lighthouse business shows OrcaTerm only as a reference, never a routing limit", async () => {
  const agents = []
  __setHttpFetchForTest(async (_url, init) => {
    const agent = JSON.parse(init.body).agentId[0]
    agents.push(agent)
    return Response.json(agent === "lighthouse" ? unmapped : envelope({ ...quota, agentIds: ["orcaterm"] }))
  })
  const result = await usageHook()(AUTH)
  assert.deepEqual(agents, ["lighthouse", "orcaterm"])
  assert.equal(result.windows[0].display, "未公布独立额度")
  assert.equal(result.windows[0].limit, undefined)
  assert.equal(result.windows[1].name, "OrcaTerm 月度积分（参考）")
  assert.equal(result.windows[1].amount, 233.2965)
  assert.equal(result.windows[1].used, 23.32965)
  assert.ok(result.windows.every((window) => window.aside === true))
})

test("cookie credentials keep cookie auth on the quota endpoint", async () => {
  __setHttpFetchForTest(async (_url, init) => {
    assert.equal(init.headers.cookie, "uin=o1; skey=test-key")
    assert.equal(init.headers.authorization, undefined)
    return Response.json(envelope())
  })
  assert.equal((await usageHook()(COOKIE_AUTH)).windows[0].limit, 1000)
})

test("network failures, partial bodies, malformed JSON and vendor errors stay unknown", async () => {
  for (const response of [
    () => { throw new Error("socket hang up") },
    () => new Response(new ReadableStream({ start(controller) { controller.error(new Error("body reset")) } })),
    () => new Response("not JSON"),
    () => Response.json(envelope(), { status: 503 }),
    () => Response.json({ code: 500, message: "NEED_UIN_AND_SKEY" }),
    () => Response.json({ ...unmapped, message: "额度不足" }),
  ]) {
    let requests = 0
    __resetUsageCache()
    __setHttpFetchForTest(async () => { requests += 1; return response() })
    const result = await usageHook()(AUTH)
    assert.deepEqual(result, {
      windows: [{ name: "Lighthouse 积分", display: "额度未知", aside: true }],
      signIn: "kept",
    })
    assert.equal(requests, 1)
  }
})

test("a failed reference read preserves the independently unpublished Lighthouse status", async () => {
  __setHttpFetchForTest(async (_url, init) => {
    if (JSON.parse(init.body).agentId[0] === "lighthouse") return Response.json(unmapped)
    throw new Error("network unavailable")
  })
  const result = await usageHook()(AUTH)
  assert.equal(result.windows.length, 1)
  assert.equal(result.windows[0].display, "未公布独立额度")
})

test("missing credentials and a rejected getter do not send requests", async () => {
  __setHttpFetchForTest(async () => assert.fail("must not send a request"))
  for (const input of [null, undefined, {}, () => { throw new Error("not signed in") }]) {
    assert.equal((await usageHook()(input)).windows[0].display, "未登录")
  }
})

test("usage caches success for 60s and failure for 5s, and dedupes in-flight reads", async () => {
  let ok = 0
  __setHttpFetchForTest(async () => {
    ok += 1
    return Response.json(envelope())
  })
  await usageHook()(AUTH)
  await usageHook()(AUTH)
  assert.equal(ok, 1)

  __resetUsageCache()
  let failed = 0
  __setHttpFetchForTest(async () => {
    failed += 1
    throw new Error("socket hang up")
  })
  await usageHook()(AUTH)
  await usageHook()(AUTH)
  assert.equal(failed, 1)

  __resetUsageCache()
  let inflight = 0
  __setHttpFetchForTest(async () => {
    inflight += 1
    await new Promise((resolve) => setTimeout(resolve, 10))
    return Response.json(envelope())
  })
  await Promise.all([usageHook()(AUTH), usageHook()(AUTH)])
  assert.equal(inflight, 1)
})
