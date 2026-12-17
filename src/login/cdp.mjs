// 用 CDP 读 HttpOnly cookie —— 为什么会存在这个文件，以及它必须绕开哪三个坑。
//
// ═══ 为什么只能用 CDP ═════════════════════════════════════════════════
//   `__Secure-ot_session` / `uin` / `skey` 全是 HttpOnly，`document.cookie` 读不到；
//   新版 Chrome/Edge（127+）的 cookie 库是 v20（App-Bound）加密，密钥绑在浏览器进程身份上，
//   第三方进程**解不开**。唯一能拿到明文的通道，是浏览器自己的调试协议。
//
// ═══ 坑 1：默认 profile 禁止开调试端口 ══════════════════════════════════
//   新版 Chrome/Edge 对「用户日常那个 profile」直接拒绝 `--remote-debugging-port`，
//   端口永远起不来（表现为等 30 秒后超时）。所以必须给一个独立的 `--user-data-dir`。
//   独立 profile 还有个好处：用户在里面登录一次，cookie 留在该目录，下次免扫码。
//
// ═══ 坑 2：端口被残留进程占用 ═══════════════════════════════════════════
//   上一次登录被强杀会留下浏览器进程，端口仍被它占着。此时再起新实例：
//   `--remote-debugging-port` 直接失败（Chrome 只在第一个实例上开调试口），
//   而我们探到的 `/json/version` 是**旧实例**在答 —— 旧 profile、没有刚才的登录态，
//   现象是「扫码成功了却读不到 cookie」。
//   对策：端口不用固定值，而是用 `node:net` 现 bind 一个 0 端口拿到空闲端口再释放；
//   并且在 spawn 前后各探一次，一旦发现已有人在答 `/json/version` 就换端口（见 reservePort）。
//
// ═══ 坑 3：全局代理把 127.0.0.1 也送进代理 ══════════════════════════════
//   magpie 打开全局代理时会写 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY。插件宿主用 Bun 时，
//   Bun 的 `fetch` 会读这些变量，于是连 `http://127.0.0.1:<port>/json/list` 也被送去代理，
//   结果是「调试端口没起来」——端口其实好好的，只是探测请求被代理挡了。
//   光删环境变量不够（运行时可能在启动时就缓存了代理配置），所以本文件的**所有回环请求**
//   都用 `node:net` 手写 HTTP/1.1（见 httpGetLocal），完全不经过 fetch。
//
// 本文件不读凭据内容、不写日志。

import { execFileSync, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync } from "node:fs"
import net from "node:net"
import { homedir } from "node:os"
import { join } from "node:path"

/** 等调试端口就绪 / 等用户扫码的默认上限。 */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 30_000

/** CDP 单次调用的默认超时。 */
const CALL_TIMEOUT_MS = 20_000

/** CDP 相关失败的统一错误类型（登录层据此给可操作提示）。 */
export class CdpError extends Error {
  /**
   * @param {string} code NO_BROWSER / PORT_BUSY / LAUNCH_FAILED / NO_TARGET / CLOSED / …
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = "CdpError"
    this.code = code
  }
}

/**
 * 带 signal 的 sleep。用户取消登录时立刻返回，不再傻等。
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener?.("abort", finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener?.("abort", finish, { once: true })
  })
}

/**
 * 找可用的 Chromium 内核浏览器。
 *
 * 优先 Edge：Windows 上它基本一定存在，而且用户日常就在里面登录过腾讯云。
 * 只做 `existsSync`，不查注册表 —— 这个函数会被 `authorize()` 调用，
 * 那里必须**立刻**返回（查注册表实测 1.4 秒，会让宿主以为登录卡死）。
 *
 * @param {{ want?: string }} [opts] want: "edge" | "chrome" | 具体 exe 路径
 * @returns {{ name: string, exe: string } | null}
 */
export function findBrowser({ want = "" } = {}) {
  const local = process.env.LOCALAPPDATA ?? ""
  const defs = {
    edge: [
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      local && join(local, "Microsoft\\Edge\\Application\\msedge.exe"),
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
    ],
    chrome: [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      local && join(local, "Google\\Chrome\\Application\\chrome.exe"),
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
    ],
  }

  const pick = (name) => {
    const hit = (defs[name] ?? []).find((p) => p && existsSync(p))
    return hit ? { name, exe: hit } : null
  }

  const wanted = String(want ?? "").trim()
  if (wanted) {
    if (wanted === "edge" || wanted === "chrome") {
      const hit = pick(wanted)
      if (hit) return hit
    } else if (existsSync(wanted)) {
      return { name: "custom", exe: wanted }
    }
  }

  return pick("edge") ?? pick("chrome")
}

/**
 * 独立 profile 目录。
 *
 * 绝不指向用户日常 profile：见文件头「坑 1」。
 * 持久目录的意义：用户在里面登录一次，`__Secure-ot_session` 就留在那里，下次免扫码。
 * 没有「临时 profile」这个选项 —— 每次登录都换目录等于每次都要求重新扫码，
 * 而换账号的需求由用户在窗口里退出登录即可满足。
 *
 * @param {{ base?: string }} [opts] base: 覆盖根目录（测试/便携版用）
 * @returns {string}
 */
const securedProfileDirs = new Set()

export function profileDir({ base } = {}) {
  const root = base ?? process.env.LOCALAPPDATA ?? process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
  const dir = join(root, "lighthouse-magpie", "browser-profile")
  mkdirSync(dir, { recursive: true })
  if (securedProfileDirs.has(dir)) return dir
  // profile 里有 HttpOnly cookie：目录只给当前用户
  if (process.platform === "win32") {
    try {
      const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME
      execFileSync("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], { stdio: "ignore" })
    } catch {
      /* 没有 icacls 或权限不足：至少还在用户目录下 */
    }
  } else {
    try {
      chmodSync(dir, 0o700)
    } catch {
      /* 文件系统不支持 */
    }
  }
  securedProfileDirs.add(dir)
  return dir
}

/**
 * 现取一个空闲端口。
 *
 * 为什么不用固定值（比如 9333）：固定端口一旦被上次残留的浏览器进程占着，
 * 新实例就开不了调试口，而探测到的还是旧实例 —— 见文件头「坑 2」。
 * bind 到 0 让内核挑一个，拿到号牌后立刻释放，紧接着交给浏览器。
 *
 * @returns {Promise<number>}
 */
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref?.()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => (port ? resolve(port) : reject(new CdpError("NO_PORT", "拿不到空闲端口。"))))
    })
  })
}

/**
 * 发一个到 **本机回环** 的 HTTP 请求。
 *
 * ⚠ 这里刻意不用 `fetch`：见文件头「坑 3」。用 `node:net` 直接写 HTTP/1.1，
 *   `HTTP_PROXY` 之类环境变量对它完全无效。
 *
 * ⚠⚠ 另一个实测坑：**Chrome/Edge 的 DevTools HTTP 服务不遵守 `Connection: close`** ——
 *   它照常回 `Content-Length`，然后把连接挂着。所以不能「等 socket close 再解析」，
 *   那样每次探测都必然超时（实测：端口明明在答，探针却一直报「没起来」）。
 *   正确做法：每收到一段数据就尝试按 `Content-Length` / `chunked` 判完整，完整就立刻返回。
 *
 * @param {number} port
 * @param {string} path
 * @param {{ timeoutMs?: number, method?: string, body?: string, headers?: Record<string, string> }} [opts]
 * @returns {Promise<{ status: number, headers: string, body: string }>}
 */
export function httpGetLocal(port, path, { timeoutMs = 2500, method = "GET", body = "", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    let sock = null

    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        sock?.destroy()
      } catch {
        /* ignore */
      }
      fn(value)
    }

    try {
      sock = net.connect(port, "127.0.0.1", () => {
        const head = [`${method} ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Connection: close"]
        for (const [k, v] of Object.entries(headers)) head.push(`${k}: ${v}`)
        if (body) head.push(`Content-Length: ${Buffer.byteLength(body)}`)
        sock.write(`${head.join("\r\n")}\r\n\r\n${body}`)
      })
    } catch (err) {
      finish(reject, err)
      return
    }

    let buf = ""
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8")
      // 正常响应远小于这个数；超过说明对端在灌垃圾
      if (buf.length > 8 * 1024 * 1024) {
        finish(reject, new CdpError("BAD_RESPONSE", "回环响应过大。"))
        return
      }
      const parsed = parseLoopbackHttp(buf)
      if (parsed) finish(resolve, parsed)
    })
    sock.on("error", (err) => finish(reject, err))
    sock.on("close", () => {
      // 少数服务端确实会关连接：那种情况在这里收尾
      const parsed = parseLoopbackHttp(buf)
      if (parsed) finish(resolve, parsed)
      else finish(reject, new CdpError("BAD_RESPONSE", "回环响应不完整。"))
    })

    timer = setTimeout(() => {
      finish(reject, new CdpError("LOCAL_TIMEOUT", "回环请求超时。"))
    }, timeoutMs)
    timer.unref?.()
  })
}

/**
 * 判「已收到的字节是不是一个完整响应」。
 *
 * 三种收尾方式都认：`Content-Length`、`chunked` 的 0 结束块、以及（兜底）连接关闭。
 *
 * @param {string} buf 已收到的原始文本
 * @returns {{ status: number, headers: string, body: string } | null}
 */
function parseLoopbackHttp(buf) {
  const idx = buf.indexOf("\r\n\r\n")
  if (idx < 0) return null
  const head = buf.slice(0, idx)
  const status = Number((head.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1] ?? 0)
  if (!status) return null
  const rest = buf.slice(idx + 4)

  if (/transfer-encoding:\s*chunked/i.test(head)) {
    const body = dechunk(rest)
    return body === null ? null : { status, headers: head, body }
  }

  const lenMatch = /content-length:\s*(\d+)/i.exec(head)
  if (lenMatch) {
    const want = Number(lenMatch[1])
    // 回环上我们只读 JSON/文本（ASCII 为主），按字符长度比较足够；
    // 真正的二进制体不会出现在这里（探测的都是 /json/*）
    if (rest.length < want) return null
    return { status, headers: head, body: rest.slice(0, want) }
  }

  // 既无长度也不是 chunked：只能等连接关闭，交给调用方处理
  return null
}

/**
 * 这个端口上是不是已经有个 CDP 实例在应答。
 *
 * 用来区分「端口被残留浏览器占着」和「端口空着」—— 这两种情况的处理完全相反。
 *
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export async function portAnswersCdp(port, timeoutMs = 1200) {
  try {
    const r = await httpGetLocal(port, "/json/version", { timeoutMs })
    if (r.status !== 200) return false
    const j = JSON.parse(r.body)
    return Boolean(j?.webSocketDebuggerUrl || j?.Browser)
  } catch {
    return false
  }
}

/**
 * 预留一个确认没人在用的端口。
 *
 * 为什么不能只 `pickFreePort()`：内核刚释放的端口可能立刻被别的进程抢走，
 * 也可能残留浏览器正好占着同一个号（端口复用窗口）。所以取到号之后**再探一次**，
 * 有人在答就换一个，最多试 8 次。
 *
 * @param {(msg: string) => void} [onProgress]
 * @returns {Promise<number>}
 */
export async function reservePort(onProgress = () => {}) {
  for (let i = 0; i < 8; i++) {
    const port = await pickFreePort()
    if (!(await portAnswersCdp(port))) return port
    onProgress(`端口 ${port} 上已有残留的调试实例，换一个端口`)
  }
  throw new CdpError(
    "PORT_BUSY",
    "找不到可用的调试端口：8 次候选端口上都已有残留的浏览器调试实例。\n" +
      "请关闭残留的 Edge / Chrome 窗口（尤其是本插件之前弹出的那个），再重试。",
  )
}

/**
 * 等 `/json/version` 就绪。
 *
 * @param {number} port
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
 * @returns {Promise<{ webSocketDebuggerUrl: string } | null>}
 */
export async function waitForCdp(port, { timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS, signal } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) return null
    try {
      const r = await httpGetLocal(port, "/json/version", { timeoutMs: 1500 })
      if (r.status === 200) {
        const j = JSON.parse(r.body)
        if (j?.webSocketDebuggerUrl) return j
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(250, signal)
  }
  return null
}

/**
 * 一个极小的 CDP 客户端（浏览器级连接 + flatten 会话）。
 *
 * 为什么挂在**浏览器级** ws 上而不是页面级：登录要跨站跳转
 * （cloud.tencent.com 扫码 → orcaterm.ai 铸 session），跨站导航可能换渲染进程，
 * 页面级 ws 会随之断掉；浏览器级连接不受影响。
 */
class CdpClient {
  /** @param {string} wsUrl */
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.nextId = 1
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
    this.pending = new Map()
    this.closed = false
    this.ws = null
  }

  ready() {
    return new Promise((resolve, reject) => {
      if (typeof globalThis.WebSocket !== "function") {
        reject(new CdpError("NO_WEBSOCKET", "当前运行时没有 WebSocket，无法连接调试端口。"))
        return
      }
      let ws
      try {
        ws = new globalThis.WebSocket(this.wsUrl)
      } catch (err) {
        reject(new CdpError("WS_FAILED", `连接调试端口失败：${err?.message ?? err}`))
        return
      }
      this.ws = ws
      ws.addEventListener("open", () => resolve(this), { once: true })
      ws.addEventListener("error", () => reject(new CdpError("WS_FAILED", "调试端口 WebSocket 连接失败。")), {
        once: true,
      })
      ws.addEventListener("message", (ev) => {
        let msg
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data))
        } catch {
          return
        }
        // 事件帧（没有 id，但有 method）：分发给 on() 注册的处理器。
        // 微信回跳的 code 就是靠 Fetch.requestPaused 这样拿到的 —— 请求还没出网就被拦下，
        // code 不会被浏览器消费掉。
        if (!msg?.id && msg?.method) {
          const handlers = this.handlers?.get(msg.method)
          if (handlers) {
            for (const h of handlers) {
              try {
                h(msg.params, msg.sessionId)
              } catch {
                /* 处理器自己抛错不该打断连接 */
              }
            }
          }
          return
        }
        if (!msg?.id) return
        const slot = this.pending.get(msg.id)
        if (!slot) return
        this.pending.delete(msg.id)
        if (msg.error) slot.reject(new CdpError("CDP_ERROR", `${msg.error.message ?? "CDP 错误"} (${msg.error.code})`))
        else slot.resolve(msg.result)
      })
      ws.addEventListener("close", () => {
        this.closed = true
        for (const [, slot] of this.pending) slot.reject(new CdpError("CLOSED", "调试连接已关闭。"))
        this.pending.clear()
      })
    })
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {string} [sessionId]
   */
  call(method, params = {}, sessionId) {    if (this.closed) return Promise.reject(new CdpError("CLOSED", "调试连接已关闭。"))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      } catch (err) {
        this.pending.delete(id)
        reject(new CdpError("WS_FAILED", `调试请求发不出去：${err?.message ?? err}`))
        return
      }
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        reject(new CdpError("CALL_TIMEOUT", `${method} 超时。`))
      }, CALL_TIMEOUT_MS)
      timer.unref?.()
    })
  }

  close() {
    try {
      this.ws?.close()
    } catch {
      /* ignore */
    }
    this.closed = true
  }

  /**
   * 订阅 CDP 事件（`Fetch.requestPaused` / `Network.*` 这类没有 id 的帧）。
   *
   * ⚠ 返回取消订阅函数：登录流程结束后必须调用，否则事件会一直往已关闭的会话里塞。
   *
   * @param {string} method
   * @param {(params: any, sessionId?: string) => void} handler
   * @returns {() => void}
   */
  on(method, handler) {
    if (!this.handlers) this.handlers = new Map()
    const key = String(method)
    if (!this.handlers.has(key)) this.handlers.set(key, new Set())
    this.handlers.get(key).add(handler)
    return () => {
      this.handlers?.get(key)?.delete(handler)
    }
  }
}

/**
 * 起一个**独立 profile** 的浏览器并接上 CDP。
 *
 * @param {object} opts
 * @param {{ name: string, exe: string }} opts.browser
 * @param {string} [opts.url] 首屏地址
 * @param {string} [opts.profile] 独立 profile 目录（默认 profileDir()）
 * @param {boolean} [opts.headless]
 * @param {number} [opts.port] 固定端口（测试用；默认自动预留）
 * @param {AbortSignal} [opts.signal]
 * @param {(msg: string) => void} [opts.onProgress]
 * @returns {Promise<{
 *   port: number,
 *   child: import("node:child_process").ChildProcess,
 *   call: (method: string, params?: Record<string, unknown>) => Promise<any>,
 *   cookies: () => Promise<Array<{ name: string, value: string, domain?: string, expires?: number }>>,
 *   navigate: (url: string) => Promise<void>,
 *   bringToFront: () => Promise<void>,
 *   alive: () => Promise<boolean>,
 *   close: () => void,
 * }>}
 */
export async function openBrowserSession({
  browser,
  url = "",
  profile,
  headless = false,
  port,
  signal,
  onProgress = () => {},
} = {}) {
  if (!browser?.exe) {
    throw new CdpError(
      "NO_BROWSER",
      "没有找到 Chromium 内核浏览器（Edge / Chrome）。\n" +
        "请装一个，或改用「粘贴控制台 Cookie」——那条路不需要浏览器。",
    )
  }

  const userDir = profile ?? profileDir()
  const debugPort = port ?? (await reservePort(onProgress))

  const args = [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-popup-blocking",
    // 浏览器会对带 Origin 头的调试连接做来源校验（111+）：显式放开，
    // 否则某些运行时的 WebSocket 实现会被 403 掉
    "--remote-allow-origins=*",
    "--disable-features=Translate,MediaRouter",
  ]
  if (headless) args.push("--headless=new")
  if (url) args.push(url)

  onProgress(`启动 ${browser.name}（独立 profile，调试端口 ${debugPort}）`)
  let child
  try {
    child = spawn(browser.exe, args, { stdio: "ignore", windowsHide: false })
  } catch (err) {
    throw new CdpError("LAUNCH_FAILED", `浏览器启动失败：${err?.message ?? err}`)
  }

  let exited = false
  child.on("exit", () => {
    exited = true
  })
  child.on("error", () => {
    exited = true
  })

  const version = await waitForCdp(debugPort, { timeoutMs: DEFAULT_LAUNCH_TIMEOUT_MS, signal })
  if (!version) {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
    if (signal?.aborted) throw new CdpError("ABORTED", "已取消。")
    throw new CdpError(
      "LAUNCH_FAILED",
      "浏览器调试端口没起来。\n" +
        "常见原因：① 端口被残留的浏览器进程占着（关掉所有本插件弹出过的窗口再试）；" +
        "② 安全软件拦截了对回环端口的监听；③ 浏览器版本过旧。\n" +
        `手动核实：用浏览器打开 http://127.0.0.1:${debugPort}/json/version`,
    )
  }

  const client = new CdpClient(version.webSocketDebuggerUrl)
  await client.ready()

  // 拿到一个 page target 并 flatten 附着上去
  let sessionId = ""
  try {
    const targets = await client.call("Target.getTargets")
    const pages = (targets?.targetInfos ?? []).filter((t) => t?.type === "page")
    const page = pages.find((t) => t.attached === false) ?? pages[0]
    if (page) {
      const attached = await client.call("Target.attachToTarget", { targetId: page.targetId, flatten: true })
      sessionId = attached?.sessionId ?? ""
    } else {
      const created = await client.call("Target.createTarget", { url: "about:blank" })
      const attached = await client.call("Target.attachToTarget", { targetId: created.targetId, flatten: true })
      sessionId = attached?.sessionId ?? ""
    }
  } catch (err) {
    client.close()
    try {
      child.kill()
    } catch {
      /* ignore */
    }
    throw new CdpError("NO_TARGET", `接不上浏览器页面：${err?.message ?? err}`)
  }

  if (!sessionId) {
    client.close()
    try {
      child.kill()
    } catch {
      /* ignore */
    }
    throw new CdpError("NO_TARGET", "浏览器里没有可以附着的页面。")
  }

  const call = (method, params = {}) => client.call(method, params, sessionId)

  // Network 必须开，否则 Network.getCookies 直接报错
  await call("Network.enable").catch(() => {})

  const session = {
    port: debugPort,
    child,
    call,
    /** 订阅 CDP 事件（透传 client.on，返回取消订阅函数） */
    on: (method, handler) => client.on(method, handler),
    /**
     * 读**当前浏览器上下文里所有** cookie。
     *
     * ⚠ 2026-11-30 实测（本机 Chrome，同一个 profile）：
     *   · `Storage.getCookies`（浏览器级，不带 sessionId）→ 59 条，含 `uin`/`skey` ✅
     *   · `Network.getCookies {}`（页面会话级）→ **0 条** ❌
     *   两者读的是同一个 profile，差别只在层级。参考实现（ref-orcaterm/login.mjs、
     *   ref-dsh-proxy/auto-login.js）用的是 Network 版，但它们是在**导航之后**才读；
     *   我们是在登录页轮询，页面会话的 Network 域拿不到别的域名的 cookie。
     *   所以先走浏览器级，再把 Network 版留作兜底 —— 不能只留一种。
     *
     * 故意不传 `urls`：登录过程跨 cloud.tencent.com / orcaterm.ai / orcaterm.com
     * 好几个域，按 url 过滤极容易漏（漏一次就是「登录成功但读不到」）。
     */
    async cookies() {
      // ① 浏览器级：最全
      try {
        const all = await client.call("Storage.getCookies", {})
        const list = Array.isArray(all?.cookies) ? all.cookies : []
        if (list.length > 0) return list
      } catch {
        /* 老版本浏览器可能没有 Storage 域，落到下面的兜底 */
      }
      // ② 页面会话级：兜底
      const r = await call("Network.getCookies", {})
      return Array.isArray(r?.cookies) ? r.cookies : []
    },
    async navigate(target) {
      await call("Page.navigate", { url: target })
    },
    async bringToFront() {
      // 把窗口拉到前台：用户很可能去用自己已经开着的浏览器登录，
      // 而那个浏览器的 cookie 我们读不到 —— 表现为「扫码成功但插件无反应」。
      await call("Page.enable").catch(() => {})
      await call("Page.bringToFront").catch(() => {})
    },
    async alive() {
      // 子进程 exit 不等于浏览器没了：Windows 上首个进程常把活交给别的实例后立刻退出
      if (await portAnswersCdp(debugPort, 1200)) return true
      return !exited
    },
    close() {
      client.close()
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    },
  }

  await session.bringToFront().catch(() => {})
  return session
}

/**
 * 「开浏览器 → 交给回调 → 一定收尾」的包装。
 *
 * 收尾必须无条件：登录失败/取消/超时都要把浏览器关掉，
 * 否则下一次登录会撞上自己留下的残留进程（文件头「坑 2」）。
 *
 * @template T
 * @param {Parameters<typeof openBrowserSession>[0]} opts
 * @param {(session: Awaited<ReturnType<typeof openBrowserSession>>) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withBrowserSession(opts, fn) {
  const session = await openBrowserSession(opts)
  try {
    return await fn(session)
  } finally {
    session.close()
  }
}

/**
 * HTTP chunked 解码（回环调试端口也用 chunked）。
 *
 * 返回 `null` 表示「还没收完」—— 调用方据此决定继续等，而不是把半包当完整响应。
 *
 * @param {string} payload 头部之后的正文
 * @returns {string | null}
 */
function dechunk(payload) {
  let out = ""
  let rest = payload
  for (;;) {
    const nl = rest.indexOf("\r\n")
    if (nl < 0) return null // 长度行还没到齐
    const size = parseInt(rest.slice(0, nl).trim(), 16)
    if (!Number.isFinite(size)) return null
    if (size === 0) return out // 终止块
    if (rest.length < nl + 2 + size + 2) return null // 这一块还没收全
    out += rest.slice(nl + 2, nl + 2 + size)
    rest = rest.slice(nl + 2 + size + 2)
  }
}
