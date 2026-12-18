// 直连网络 —— lightai.cloud.tencent.com / orcaterm.com 都是腾讯国内端点，直连才是正确路径。
//
// 移植自 cat-clash/magpie-marvis-final 的 src/marvis/directnet.mjs（同一作者、同一类问题）。
// 那份代码的结论在这里同样成立，并且被本插件实测复现过：
//   · magpie 宿主带着 HTTPS_PROXY 时，Bun 的 fetch 会把请求交给代理；
//   · 代理一旦抽风，插件所有外发请求在 ~5 秒后 ECONNRESET（2026-12-01 实测：
//     同样的代码、同样的 mtime，进程外打 18/18 全通，宿主内 30~70% 被重置）；
//   · 光删 env 不够（Bun 启动时已固化），必须走 node:https + 显式 agent。
//   这里在每次外发 fetch 前临时剥掉代理变量，完成后恢复 ——
//   只影响本插件自己的请求，宿主里其他 provider 照常走它们的代理。
//   LIGHTHOUSE_DIRECT_FETCH=0 可关（比如你的网络必须经代理才能到腾讯）。
//
// 0.5.3：剥 env 不是 100% 保险 —— Bun 可能在**启动时**就把代理解析固化进 fetch 的
//   配置里，运行时 delete process.env 对已固化的值无效。所以主补全路径默认改走
//   node:https（Node 原生 API，Bun 完整兼容实现）——它不走 Bun fetch 的那套代理解析，
//   在任何宿主环境下都**强制直连**腾讯国内端点。
//
//   LIGHTHOUSE_TRANSPORT 环境变量：
//     · 默认（或任何非 "fetch" 值）→ "https"：node:https 直连（directPost / directGet）
//     · "fetch"                    → 回退旧的 fetch + 剥 env 版本（directFetch）
//
// 0.5.4：directPost 重构为方法无关的 directRequest(method, url, opts)，新增
//   directGet(url, opts) 供 /models 探测、gatewayStatus 等非补全请求使用；
//   响应头到达后的 abort 不再提前摘监听，改为让响应流以 abort 错误收尾。

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import { homedir } from "node:os"
import { join } from "node:path"
import https from "node:https"
import { withFileLockSync } from "./lock.mjs"
import { Readable } from "node:stream"

const PROXY_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]

/** @type {Record<string, string | undefined> | null} */
let saved = null

export function stripProxyEnv() {
  if (saved) return
  saved = {}
  for (const k of PROXY_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
}

export function restoreProxyEnv() {
  if (!saved) return
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  saved = null
}

export function directFetchEnabled() {
  return process.env.LIGHTHOUSE_DIRECT_FETCH !== "0"
}

/**
 * 剥离代理环境后执行 fetch（异步安全：恢复发生在 await 之后）。
 * @param {RequestInfo | URL} input
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
export async function directFetch(input, init) {
  if (!directFetchEnabled()) return fetch(input, init)
  stripProxyEnv()
  try {
    return await fetch(input, init)
  } finally {
    restoreProxyEnv()
  }
}

// ── node:https 强制直连（0.5.3）────────────────────────────────────────
//
// 为什么它绕得开代理：node:https 是 Node 的原生 HTTP 客户端 API（Bun 按官方
// 兼容层实现），它**不读取 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY**——
// Bun 的代理解析只存在于全局 fetch（undici 风格）那一层。也就是说
// directPost 从根上就不给代理留入口，不需要剥 env，也不怕启动时固化。
//
// ⚠ 但只靠"不用 fetch"还不够：Node ≥24 在 NODE_USE_ENV_PROXY=1 时，
//   https.request 的**默认 agent** 也会吃代理 env（2026-11-24 死端口差分实测：
//   HTTPS_PROXY=死端口 → 默认 agent ECONNREFUSED，显式 agent 直连成功）。
//   所以这里**必须显式传 agent** —— 显式 agent 完全绕开 env 代理，
//   是两套运行时（Node / Bun）都成立的直连保证。

/** 本插件专属的直连 agent：keepAlive 复用连接，maxSockets 与 maxConcurrency(8) 对齐 */
// maxConcurrency 是 1：池子开到 8 只会留下空闲 socket，2 足够覆盖探测/重试
const DIRECT_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 2 })
const DIRECT_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 2 })

/** 传输通道开关：默认 "https"（node:https 直连）；显式设 "fetch" 回退 directFetch */
export function directTransport() {
  const t = String(process.env.LIGHTHOUSE_TRANSPORT ?? "").trim().toLowerCase()
  return t === "fetch" ? "fetch" : "https"
}

/**
 * Headers 实例 / `[key, value]` 数组 / 普通对象 → 普通对象。
 * 键保留原大小写（node 的 header 处理不区分大小写），值一律转成字符串。
 * @param {unknown} headers
 * @returns {Record<string, string>}
 */
function flattenHeaders(headers) {
  const out = {}
  if (headers && typeof headers.forEach === "function" && !Array.isArray(headers)) {
    // Headers 实例（含 Bun/Node 的全局 Headers）
    headers.forEach((value, key) => {
      out[String(key)] = String(value)
    })
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) out[String(key)] = String(value)
  } else if (headers && typeof headers === "object") {
    for (const [key, value] of Object.entries(headers)) out[String(key)] = String(value)
  }
  return out
}

/**
 * node:https 直连的 POST —— 主补全路径的强制直连通道。
 * 保持原对外签名与行为，内部委托给 directRequest。
 *
 * @param {string | URL} url
 * @param {{ headers?: unknown, body?: string | Buffer | Uint8Array | null, signal?: AbortSignal, timeoutMs?: number }} [opts]
 */
export function directPost(url, opts = {}) {
  return directRequest("POST", url, opts)
}

/**
 * node:https/http 直连的 GET —— /models 探测、gatewayStatus 等非补全请求使用。
 *
 * 为什么探测也要走这条链路：localGatewayEnabled() 的探测与 gatewayStatus() 之前
 * 走 directFetch（fetch，受宿主代理环境变量影响），而主补全路径默认 node:https
 * 强制直连 —— fetch 撞上没开的代理时 ECONNRESET，网关明明活着也会被判
 * "不可达"。改用 directGet 后：**探测看到的链路 = 主路径链路**。
 *
 * @param {string | URL} url
 * @param {{ headers?: unknown, signal?: AbortSignal, timeoutMs?: number }} [opts]
 */
export function directGet(url, opts = {}) {
  return directRequest("GET", url, opts)
}

/**
 * 方法无关的 node:https/http 强制直连请求 —— directPost / directGet 的公共实现。
 *
 * 与 fetch 版（directFetch）的差异：
 *   · **无条件直连**：不读代理环境变量、不剥 env、不受 Bun fetch 代理解析影响；
 *   · 响应对象是**类 Response 的最小实现**（loader 只用这些字段）：
 *       ok / status / headers.get(name) / text() / json() / clone().text()
 *       以及真实 ReadableStream 的 `body` —— loader 的 normalizeStreaming 会把
 *       res.body 交给宿主流式消费（`Readable.toWeb(res)` 包装，Bun 支持）；
 *       Content-Type 的 SSE 归一化仍由 loader 的 normalizeStreaming 负责；
 *   · 主动**不发送 accept-encoding**：node 不会像 fetch 那样自动解压，
 *     要了 gzip 就得自己解 —— 不要，上游回 identity，SSE/JSON 原样可读；
 *   · 主动丢弃入站 content-length：node 按**本次真实 body** 重算
 *     （loader 改写 body 后旧值必错，长一个字节都是 400）；
 *   · `signal`（AbortSignal）→ `request.destroy()`，对齐 fetch 的取消语义；
 *     ⚠ 0.5.4 修复：abort 监听保留到**响应流真正结束**（end/close/error）才移除。
 *     旧版在响应头一到就摘监听，宿主在流式 body 中途 abort 时监听已经没了，
 *     连接会一直挂到 600s 空闲超时。现在：响应头到达 → Promise 照常 resolve、
 *     abort 监听**保留**；abort 触发时 `req.destroy()` + `response.destroy()`，
 *     让正在读的 web 流以 abort 错误收尾（text()/aggregate() 立即 reject，
 *     不会挂死），已 resolve 的 Promise 绝不二次 reject（double-settle 防护）；
 *   · `timeoutMs` 是**socket 空闲超时**（连接阶段 + 响应间隔都算），
 *     默认 600000ms（与 X-Stainless-Read-Timeout: 600.0 对齐）。
 *
 * @param {"POST" | "GET" | string} method 请求方法（大写化后原样发给上游）
 * @param {string | URL} url 只会是 https（http: 也兼容，走 node:http）
 * @param {{ headers?: unknown, body?: string | Buffer | Uint8Array | null, signal?: AbortSignal, timeoutMs?: number }} [opts]
 * @returns {Promise<{
 *   ok: boolean, status: number, headers: Headers,
 *   body: ReadableStream, text(): Promise<string>, json(): Promise<any>, clone(): object,
 * }>}
 */
export function directRequest(method, url, { headers, body, signal, timeoutMs, connectHost, idleMs } = {}) {
  return new Promise((resolve, reject) => {
    let target
    try {
      target = url instanceof URL ? url : new URL(String(url))
    } catch (err) {
      reject(new Error(`directRequest: 非法 URL：${err?.message ?? err}`))
      return
    }
    const verb = String(method ?? "GET").toUpperCase()
    const secure = target.protocol !== "http:"
    const transport = secure ? https : http

    const outgoing = flattenHeaders(headers)
    // node 不自动解压 —— 明确要 identity，别让上游回 gzip
    outgoing["accept-encoding"] = "identity"
    delete outgoing["Accept-Encoding"]
    // content-length 交给 node 按真实 body 重算
    delete outgoing["content-length"]
    delete outgoing["Content-Length"]
    // ⚠ 连 IP 时必须显式给 Host：否则 node 会发 `Host: <ip>`，上游 CDN 直接回 418
    if (connectHost) outgoing["Host"] = target.host

    const payload =
      body == null
        ? null
        : typeof body === "string" || Buffer.isBuffer(body) || body instanceof Uint8Array
          ? body
          : Buffer.from(String(body))

    let settled = false
    /** 响应头是否已到达（到达后 Promise 即 resolve，abort 不再走 reject 路径） */
    let responded = false
    /** 响应流（IncomingMessage），响应回调里赋值；onAbort 在它销毁时要用 */
    let response = null
    /** @param {unknown} err */
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanupSignal()
      reject(err instanceof Error ? err : new Error(String(err)))
    }

    let req
    try {
      req = transport.request(
        {
          method: verb,
          // 宿主里本地 DNS 解析不出域名 → 允许连 IP，但 TLS SNI / Host 仍是域名
          hostname: connectHost || target.hostname,
          ...(connectHost && secure ? { servername: target.hostname } : {}),
          port: target.port || (secure ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          headers: outgoing,
          // ⚠ 显式 agent 是直连的硬保证：Node ≥24 的 NODE_USE_ENV_PROXY=1 会把
          //   默认 agent 换成吃 env 代理的实现（死端口差分实测），只有显式 agent
          //   能完全无视 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY 强制直连。
          agent: secure ? DIRECT_HTTPS_AGENT : DIRECT_HTTP_AGENT,
        },
        (res) => {
          response = res
          const status = res.statusCode ?? 0
          const ok = status >= 200 && status < 300
          // 用真 Headers 实例：loader 里 new Headers(res.headers) /
          // new Response(body, { headers }) 都要能直接吃这个对象
          const resHeaders = new Headers()
          for (const [key, value] of Object.entries(res.headers)) {
            resHeaders.set(key, Array.isArray(value) ? value.join(", ") : String(value))
          }

          // Readable.toWeb 一条 node 流只能包一次 —— 缓存，body / text / clone 共用
          let web = null
          const toWeb = () => {
            if (web) return web
            if (res.destroyed || res.errored) {
              // 响应流已经带错销毁（典型：流式中途 abort / 空闲超时先于消费 body）：
              // 直接造一个已 error 的流，保证 text()/aggregate() 以该错误收尾而不是挂死
              const err = res.errored
              web = new ReadableStream({
                start(controller) {
                  try {
                    if (err) controller.error(err instanceof Error ? err : new Error(String(err)))
                    else controller.close()
                  } catch {
                    /* 已关闭 */
                  }
                },
              })
              return web
            }
            if (typeof Readable.toWeb === "function") {
              web = Readable.toWeb(res)
            } else {
              // 极老运行时的兜底桥：node 流 → web ReadableStream
              web = new ReadableStream({
                start(controller) {
                  res.on("data", (chunk) => {
                    try {
                      controller.enqueue(new Uint8Array(chunk))
                    } catch {
                      /* 消费端已关闭 */
                    }
                  })
                  res.on("end", () => {
                    try {
                      controller.close()
                    } catch {
                      /* 已关闭 */
                    }
                  })
                  res.on("error", (err) => {
                    try {
                      controller.error(err)
                    } catch {
                      /* 已关闭 */
                    }
                  })
                },
                cancel() {
                  res.destroy()
                },
              })
            }
            return web
          }

          let textPromise = null
          const aggregate = () => {
            textPromise ??= (async () => {
              const reader = toWeb().getReader()
              const chunks = []
              try {
                for (;;) {
                  const { done, value } = await reader.read()
                  if (done) break
                  chunks.push(Buffer.from(value))
                }
              } finally {
                try {
                  reader.releaseLock()
                } catch {
                  /* 已释放 */
                }
              }
              return Buffer.concat(chunks).toString("utf8")
            })()
            // 没人 await 也不能让错误变成 unhandled rejection
            textPromise.catch(() => {})
            return textPromise
          }

          const json = async () => JSON.parse(await aggregate())

          // 响应头已到：Promise 就此 resolve。⚠ abort 监听**不在这里摘** ——
          // 必须保留到响应流真正结束（end/close/error），否则宿主在流式 body
          // 中途 abort 时监听已经没了，连接会一直挂到 600s 空闲超时。
          responded = true
          settled = true
          // 响应流结束（正常 end、断开 close、出错 error）才移除 abort 监听；
          // cleanupSignal 幂等，三个事件里先到的负责摘。
          const onStreamDone = () => cleanupSignal()
          res.once("end", onStreamDone)
          res.once("close", onStreamDone)
          res.once("error", onStreamDone)
          // body 没人读时（比如只看 status），abort/超时触发的响应流 error
          // 也不能变成 unhandled 'error' 崩进程 —— 挂个静默兜底监听。
          res.on("error", () => {})
          resolve({
            ok,
            status,
            headers: resHeaders,
            /** 真实 ReadableStream —— normalizeStreaming 后交给宿主流式消费 */
            get body() {
              return toWeb()
            },
            text: aggregate,
            json,
            /** loader 的错误路径只用 clone().text() —— 与主对象共享同一份聚合 */
            clone() {
              return { ok, status, headers: resHeaders, text: aggregate, json }
            },
          })
        },
      )
    } catch (err) {
      fail(err)
      return
    }

    // AbortSignal → request.destroy()（对齐 fetch 取消语义）
    // ⚠ 用函数声明（提升）：`transport.request` 同步抛错时 catch → fail() → cleanupSignal()
    //   会先于 const 定义执行，箭头函数常量会踩 TDZ
    function onAbort() {
      const err = new Error("This operation was aborted")
      // 先销毁响应流再销毁请求：保证 res.errored 是 abort 错误（而不是 socket
      // 断开的 ECONNRESET），正在读的 web 流 / 后续的 text() 都能拿到准确语义。
      if (responded && response) {
        // 响应头已到：Promise 已 resolve，不能再次 reject（double-settle 防护）。
        // 只销毁响应流 —— req.destroy 已经断了 socket，这里让 res 以 abort 错误
        // 收尾：正在读的 web 流收到 error（Readable.toWeb 与兜底桥都监听 res 的
        // error 并 controller.error），还没开始读的 text()/aggregate() 走 toWeb()
        // 的 destroyed/errored 守卫，同样立即以 abort 错误结束，不会挂死。
        try {
          response.destroy(err)
        } catch {
          /* 已销毁 */
        }
      }
      req?.destroy(err)
      // abort 监听由响应流的 end/close/error 事件（onStreamDone）负责摘除
    }
    function cleanupSignal() {
      if (signal) {
        try {
          signal.removeEventListener("abort", onAbort)
        } catch {
          /* 老 EventTarget 实现 */
        }
      }
    }
    if (signal) {
      if (signal.aborted) {
        req.destroy()
        fail(new Error("This operation was aborted"))
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
    req.on("error", fail)

    // socket 空闲超时（对齐 X-Stainless-Read-Timeout: 600.0 的语义）。
    // 与 abort 对称：响应头已到时也把响应流一起销毁，text()/正在读的流
    // 以超时错误收尾，而不是等 600s 后才发现连接早死了。
    const idle = Number(timeoutMs) > 0 ? Number(timeoutMs) : Number(idleMs) > 0 ? Number(idleMs) : 60_000
    req.setTimeout(idle, () => {
      const err = new Error(`上游 ${idle}ms 无数据（空闲超时）`)
      if (responded && response && !response.readableEnded) {
        try {
          response.destroy(err)
        } catch {
          /* 已销毁 */
        }
      }
      req.destroy(err)
    })

    if (payload == null) req.end()
    else req.end(payload)
  })
}

// ── fetch 兼容适配层 ─────────────────────────────────────────────────────
//
// 本插件里按 fetch 签名注入的模块（wechat / usage）默认都走这里：
// 能直连就直连（node:https + 显式 agent），只有显式设 LIGHTHOUSE_TRANSPORT=fetch
// 才退回 fetch + 剥 env 的旧路。
//
// 单元测试用 `__setHttpFetchForTest` 换掉实现 —— 测试不该碰真网络。

/** @type {null | ((input: any, init?: any) => Promise<any>)} */
let testOverride = null
/** @type {null | ((method: string, url: string, opts: any) => Promise<any>)} */
let directOverride = null

/** 仅供测试：替换 httpFetch 的实现（传 null 恢复） */
export function __setHttpFetchForTest(fn) {
  testOverride = typeof fn === "function" ? fn : null
}

/** 仅供测试：替换直连传输（不碰真网络） */
export function __setDirectRequestForTest(fn) {
  directOverride = typeof fn === "function" ? fn : null
}

/**
 * @param {string | URL | { url?: string, method?: string }} input
 * @param {{ method?: string, headers?: unknown, body?: unknown, signal?: AbortSignal }} [init]
 * @returns {Promise<any>}
 */
// ── 域名 → IP 缓存（DoH 经代理解析一次，之后直连 IP）────────────────────────
//
// 宿主里本地 DNS 解析不出来，只能走代理；但每请求新建代理隧道要 ~3 秒。
// 折中：用 DoH（顺便也是 HTTPS，走现有代理）解析一次，把 IP 缓存起来，
// 之后直连 IP + SNI 域名 —— 既不需要本地 DNS，也不用付代理握手。
const DNS_TTL_MS = 30 * 60 * 1000
const DOH_URL = "https://doh.pub/dns-query"

function readHostCache() {
  const s = readState()
  return s.hosts && typeof s.hosts === "object" ? s.hosts : {}
}

function writeHostCache(hosts) {
  withFileLockSync(STATE_DIR, "net-state.lock", () => {
    const s = readState()
    writeState({ ...s, hosts })
  })
}

function cachedIp(hostname) {
  const rec = readHostCache()[hostname]
  if (!rec || typeof rec.ip !== "string") return ""
  if (Number(rec.until) < Date.now()) return ""
  return rec.ip
}

/** 用 DoH 解析 A 记录（走 globalThis.fetch，会走宿主代理） */
async function resolveViaDoH(hostname, signal) {
  const hit = cachedIp(hostname)
  if (hit) return hit
  const url = DOH_URL + "?name=" + encodeURIComponent(hostname) + "&type=A"
  const res = await globalThis.fetch(url, {
    headers: { accept: "application/dns-json" },
    // DoH 也必须受预算约束：宿主里 DNS 解析不出来时不能无限挂
    ...(signal ? { signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(DIRECT_BUDGET_MS)]) : signal } : { signal: AbortSignal.timeout(DIRECT_BUDGET_MS) }),
  })
  if (!res || !res.ok) throw new Error("DoH 查询失败：" + (res ? res.status : "no response"))
  const json = await res.json()
  const answers = Array.isArray(json?.Answer) ? json.Answer : []
  const a = answers.find((x) => Number(x?.type) === 1 && typeof x?.data === "string")
  if (!a) throw new Error("DoH 没有返回 A 记录：" + hostname)
  const hosts = readHostCache()
  hosts[hostname] = { ip: a.data, until: Date.now() + DNS_TTL_MS }
  writeHostCache(hosts)
  return a.data
}

// ── 传输选择：磁盘持久化偏好 + 短预算 ─────────────────────────────────────
//
// 2026-12-02 实测两次教训：
//   ① 每次请求先试直连、等满 3 秒预算 → 用户侧「很久不出字」；
//   ② 把偏好放在**内存**里没用 —— magpie 每个请求会冷启动插件宿主
//      （KNOWN_ISSUES 陷阱 #23），模块级状态每次都被重置，
//      所以 TTFB 稳定卡在 3.00 秒整。
//
// 现在：偏好落盘（稳定资产目录，冷启动也读得到），并且**有代理 env 时代理优先**
// —— 宿主里只有代理能解析 DNS，直连留着兜底。
// 宿主里直连基本连不出去：预算给大了就是每个请求白等。800ms 足够判定「这条路不通」
const DIRECT_BUDGET_MS = 800
const FAILS_TO_FLIP = 2
const STICK_MS = 10 * 60 * 1000

const STATE_DIR = process.env.LIGHTHOUSE_STATE_DIR || join(homedir(), ".magpie-lighthouse")
const STATE_FILE = join(STATE_DIR, "net-state.json")

/** @returns {{prefer?: "proxy"|"direct", until?: number, fails?: number}} */
function readState() {
  try {
    if (!existsSync(STATE_FILE)) return {}
    const j = JSON.parse(readFileSync(STATE_FILE, "utf8"))
    return j && typeof j === "object" ? j : {}
  } catch {
    return {}
  }
}

function writeState(s) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    if (process.platform !== "win32") {
      try {
        chmodSync(STATE_DIR, 0o700)
      } catch {
        /* 文件系统不支持 */
      }
    }
    writeFileSync(STATE_FILE, JSON.stringify(s), "utf8")
    if (process.platform !== "win32") {
      try {
        chmodSync(STATE_FILE, 0o600)
      } catch {
        /* 文件系统不支持 */
      }
    }
  } catch {
    /* 状态写不进去也不影响请求 */
  }
}

function hasProxyEnv() {
  for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    if (String(process.env[k] ?? "").trim()) return true
  }
  return false
}

/** 仅测试用 */
export function resetTransportState() {
  writeState({})
}

/** 诊断用 */
export function transportStats() {
  const s = readState()
  const until = Number(s.until) || 0
  return {
    prefer: until > Date.now() ? s.prefer ?? "?" : hasProxyEnv() ? "proxy(默认，有代理 env)" : "direct(默认，无代理)",
    stickyUntilInMs: Math.max(0, until - Date.now()),
    fails: Number(s.fails) || 0,
    stateFile: STATE_FILE,
  }
}

/** 每个 host 一套传输偏好：dnspod 的失败不该把 lightai 的聊天翻到 proxy。 */
function prefOf(state, host) {
  const prefs = state?.prefs && typeof state.prefs === "object" ? state.prefs : {}
  if (prefs[host]) return prefs[host]
  // 兼容旧状态文件：顶层 prefer/until/fails 视为 default 作用域
  return host === "default" ? { prefer: state?.prefer, until: state?.until, fails: state?.fails } : {}
}

function noteResult(via, ok, host = "default") {
  withFileLockSync(STATE_DIR, "net-state.lock", () => {
    const s = readState()
    const now = Date.now()
    const current = prefOf(s, host)
    const setPref = (pref) => {
      writeState({ ...s, prefs: { ...(s.prefs ?? {}), [host]: pref } })
    }
    if (ok) {
      if (current.prefer !== via || current.fails) setPref({ prefer: via, until: 0, fails: 0 })
      return
    }
    const fails = Number(current.fails) || 0
    const nextFails = fails + 1
    if (nextFails >= FAILS_TO_FLIP) {
      // 翻转偏好：谁挂了就换另一条，10 分钟后再探
      setPref({ prefer: via === "proxy" ? "direct" : "proxy", until: now + STICK_MS, fails: 0 })
    } else {
      setPref({ prefer: current.prefer, until: current.until ?? 0, fails: nextFails })
    }
  })
}

/**
 * @param {string | URL | { url?: string, method?: string }} input
 * @param {{ method?: string, headers?: unknown, body?: unknown, signal?: AbortSignal }} [init]
 * @returns {Promise<any>}
 */
export async function httpFetch(input, init = {}) {
  if (testOverride) return testOverride(input, init)
  if (directTransport() === "fetch") return directFetch(input, init)
  const url = typeof input === "string" ? input : input?.url ?? String(input)
  const method = String(init?.method ?? input?.method ?? "GET").toUpperCase()
  // 默认 3 次尝试；计费 POST 由调用方显式传 retry: 0
  const retries = init?.retry === undefined ? 2 : Math.max(0, Math.floor(Number(init.retry) || 0))

  let host = "default"
  try {
    host = new URL(url).hostname || "default"
  } catch {
    /* 非绝对 URL：使用默认作用域 */
  }
  const s = readState()
  const pref = prefOf(s, host)
  const sticky = Number(pref.until) > Date.now() ? pref.prefer : ""
  // 直连能解析（DoH 缓存）时它比代理快 3 倍；只有直连确实挂过才用代理
  const first = sticky || "direct"
  const order = first === "proxy" ? ["proxy", "direct"] : ["direct", "proxy"]

  let lastErr = null
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError")

    for (const via of order) {
      if (via === "proxy") {
        // 代理链路也要有「到响应头」的预算：只计时到 headers，拿到 Response 后立刻清除，
        // 不会把正在生成的长回答一起 abort。
        const headerBudget = Number(init?.ttfbMs) > 0 ? Number(init.ttfbMs) : DIRECT_BUDGET_MS
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), headerBudget)
        timer.unref?.()
        const proxySignal =
          init?.signal && typeof AbortSignal.any === "function"
            ? AbortSignal.any([init.signal, controller.signal])
            : controller.signal
        try {
          const r = await globalThis.fetch(input, { ...init, signal: proxySignal })
          clearTimeout(timer)
          noteResult("proxy", true, host)
          return r
        } catch (err) {
          clearTimeout(timer)
          lastErr = err
          // 取消不是「链路坏了」：不参与偏好翻转
          if (init?.signal?.aborted || err?.name === "AbortError") throw err
          noteResult("proxy", false, host)
          continue
        }
      }

      const budgetMs = Number(init?.ttfbMs) > 0 ? Number(init.ttfbMs) : DIRECT_BUDGET_MS
      const budget = new AbortController()
      const timer = setTimeout(() => budget.abort(), budgetMs)
      timer.unref?.()
      const signal =
        init?.signal && typeof AbortSignal.any === "function"
          ? AbortSignal.any([init.signal, budget.signal])
          : budget.signal
      try {
        // 先解析出 IP（缓存命中就不发请求），再直连 IP + SNI 域名
        let ip = ""
        try {
          ip = await resolveViaDoH(new URL(url).hostname, signal)
        } catch {
          ip = ""
        }
        const directOpts = {
          headers: init?.headers,
          body: init?.body ?? null,
          signal,
          connectHost: ip || undefined,
          idleMs: init?.idleMs,
        }
        const r = directOverride ? await directOverride(method, url, directOpts) : await directRequest(method, url, directOpts)
        noteResult("direct", true, host)
        return r
      } catch (err) {
        lastErr = err
        if (init?.signal?.aborted || err?.name === "AbortError") throw err
        noteResult("direct", false, host)
      } finally {
        clearTimeout(timer)
      }
    }

    await new Promise((r) => setTimeout(r, 200 * attempt))
  }
  throw lastErr ?? new Error("httpFetch: 所有链路都失败了")
}

/** 只在「解析不出域名」时回退：连接被重置/超时交给上层重试逻辑，不要静默换链路 */
function isDnsError(err) {
  const code = String(err?.code ?? "")
  const msg = String(err?.message ?? err ?? "")
  return code === "ENOTFOUND" || code === "EAI_AGAIN" || /getaddrinfo|ENOTFOUND|EAI_AGAIN/.test(msg)
}
