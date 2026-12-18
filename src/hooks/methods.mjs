// ② auth.methods —— 三条登录路
//
// ═══ 形状（SPEC §4，已用线上实现复核，别改） ═══════════════════════════
//   { type: "oauth" | "code" | "auto", label, async authorize() { … } }
//   `authorize()` **立刻**返回 { url, opened, method, instructions, callback() }，
//   真正等用户的地方全在 `callback()` 里。
//
//   为什么必须立刻返回：宿主拿到 url 才去开浏览器；在 authorize 里 await 用户动作，
//   会和宿主双向死锁 —— 「等用户 → 用户等浏览器 → 浏览器等 authorize 返回」，
//   界面永远停在「登录未完成」。
//
//   `callback()` 必须 resolve 成 { type:"success", access, refresh, expires, accountId, uid, metadata }。
//   **`refresh` 字段必须有**（没有就重复 access）：缺了宿主不会把账号写进 plugin-auth.json，
//   表现是「登录显示成功，但界面列不出账号」。
//
//   `opened: true` 的意思是「窗口我们自己开了，宿主不要再开系统默认浏览器」。
//   不给它，用户会在**那个**浏览器里扫码，而 cookie 在**我们这个**独立 profile 里 ——
//   于是「扫码成功但插件无反应」。
//
// ═══ 三条路（推荐度递减） ═════════════════════════════════════════════
//   1. `qr`     type=oauth：扫**腾讯云的码**（cloud.tencent.com/login）。
//      必须扫腾讯云的码：只在 OrcaTerm 自己那儿登录，拿到的是 `ot_session`/OAuth token，
//      当凭据直送 /assistant/chat 会被拒（NEED_UIN_AND_SKEY）。用腾讯云账号登录之后，
//      `orcaterm.ai` 才会为这个账号铸出 `__Secure-ot_session`，再由它换 JWT。
//      一次扫码 → 控制台会话 + `__Secure-ot_session` → `OAuthIssueAccessToken` → JWT(2h)。
//
//   2. `cookie` type=code：粘贴 `uin=…; skey=…`（或直接粘 `__Secure-ot_session`）。
//      ⚠ 控制台 cookie 是**整个腾讯云控制台**的登录态（CVM / 账单 / API 密钥都在里面），
//      权限面比扫码大得多，所以它在 UI 上排在扫码后面，提示里也写明「推荐扫码」。
//
//   3. `import` type=auto：不扫码，直接读本插件上次登录留下的独立 profile（CDP 读 HttpOnly）。
//
// 凭据一律只交给宿主落 `plugin-auth.json`：本文件不写盘、不打日志。

import {
  CookieError,
  SESSION_COOKIE_ALIASES,
  extractSession,
  normalizeCookieHeader,
  normalizeSessionValue,
  tryParseCookie,
} from "../login/cookie.mjs"
import {
  LoginError,
  OAUTH_BASE,
  OAUTH_BASE_LEGACY,
  SSO_LOGIN_URL,
  TERMINAL_URL,
  createQrCapturePage,
  wechatQrUrl,
  exchangeWechatCode,
  issueAccessToken,
  startWechatLogin,
} from "../login/wechat.mjs"
import { createHash } from "node:crypto"
import { findBrowser, profileDir, sleep, withBrowserSession } from "../login/cdp.mjs"

/** 扫码默认给 5 分钟（微信码本身 5 分钟过期）。 */
const DEFAULT_SCAN_TIMEOUT_MS = 5 * 60 * 1000

/** 「导入」只读一次现成登录态，等太久没意义。 */
const DEFAULT_IMPORT_TIMEOUT_MS = 20 * 1000

/** 轮询 cookie 的间隔。太密没必要（浏览器写 cookie 不会更快），太疏用户觉得卡。 */
const POLL_MS = 1200

/**
 * 拿到控制台会话后，最多再等多久去碰运气拿 `__Secure-ot_session`。
 *
 * 实测它铸不出来（见 consoleScan 里的注释），这 8 秒只是给"服务端改版后会铸了"留个口子；
 * 早先这里是干等满 300 秒才降级，用户体验是"扫完就没反应了"。可用
 * `options.mintGraceMs` 覆盖。
 */
// 控制台 SSO 实测铸不出 __Secure-ot_session，默认不再导航/空等。
// 需要复测时设 options.mintGraceMs（或环境变量调用方传参）> 0。
const MINT_GRACE_MS = 0

/** `__Secure-ot_session` 的名字集合（小写比较，两种大小写拼法都认）。 */
const SESSION_NAMES = new Set(SESSION_COOKIE_ALIASES.map((n) => n.toLowerCase()))

/**
 * 三条登录方法。
 *
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   browser?: { name: string, exe: string } | null,
 *   base?: string,
 *   scanTimeoutMs?: number,
 *   importTimeoutMs?: number,
 *   mode?: "console" | "capture",
 * }} [options] 仅测试/探针注入用；宿主调用时传空。
 *   `browser` 显式给 null 表示「假装没有浏览器」，用来走本地扫码页兜底分支。
 * @returns {Array<{ id: string, type: string, label: string, authorize: (inputs?: unknown) => Promise<object> }>}
 */
export function methods(options = {}) {
  // 顺序 = 推荐顺序：微信 OAuth（权限面最小）→ 手贴 cookie → 控制台扫码导入 → 本机浏览器导入
  return [wechatMethod(options), cookieMethod(options), qrMethod(options), importMethod(options)]
}

// ── 0. OrcaTerm 自己的微信 OAuth（新一代链路，推荐） ───────────────────────
//
// 与下面 QR 方法（扫腾讯云的码拿控制台会话）不是一条路：
//   · 这条只对 OrcaTerm 生效，**不含** CVM / 账单 / API 密钥权限
//   · 产物是 ot_session（2 小时）→ 再换 JWT，可自动续期，不用重扫
function wechatMethod(options) {
  return {
    id: "wechat",
    type: "oauth",
    label: "微信扫码登录（推荐 · 权限面仅 OrcaTerm，可自动续期）",
    async authorize() {
      // 没有可驱动的浏览器就只能靠本地页（自己渲染二维码 + postMessage 回传）。
      // LIGHTHOUSE_LOGIN_MODE=capture 可强制走本地页：CDP 那条在某些环境下窗口里
      // 渲染不出二维码（2026-12-01 实测），本地页反而稳。
      const mode = String(process.env.LIGHTHOUSE_LOGIN_MODE ?? "").trim().toLowerCase()
      // LIGHTHOUSE_LOGIN_MODE=console：整条委派给控制台会话链路（uin+skey，有效期数天）。
      // 为什么挂在 oauth 这个方法上：magpie CLI 的 `login <provider> <method>` 只认
      // type === "oauth" 的那一条，控制台方法本身是 auto，命令行喂不进去。
      if (mode === "console") return qrMethod(options).authorize()
      const forceCapture = mode === "capture"
      const browser = forceCapture ? null : pickBrowser(options)
      if (!browser) return captureAuthorize(options)

      // 默认走 CDP：直接开微信扫码页，在**请求出网之前**把回跳里的 code 截下来。
      // 比 postMessage 那套少两层不确定（origin 校验、iframe 生命周期）。
      const started = await startWechatLogin({ fetchImpl: options.fetchImpl, base: options.base })
      return {
        url: wechatQrUrl({
          appid: started.appid,
          redirectUri: started.redirectUri,
          state: started.state,
          scope: started.scope,
        }),
        opened: true, // 窗口我们自己开，宿主别再开一个
        method: "auto",
        instructions:
          "1) 会弹出微信扫码页（独立窗口，不带你的书签/扩展）\n" +
          "2) 用手机微信扫码并在手机上确认\n" +
          "3) 扫完窗口自己关闭，回到这里即可",
        async callback(_url, _input, signal) {
          return wechatScanCdp(started, options, signal)
        },
      }
    },
  }
}

/**
 * CDP 版微信扫码：开窗口 → 拦 `oauth/wechat` 回跳 → code 换 ot_session → 换 JWT。
 *
 * 为什么在 `Fetch.requestPaused` 拦：微信的 code 只能用一次，
 * 让浏览器把回跳真发出去，code 就被消费了，我们只能拿到一个失败页。
 */
async function wechatScanCdp(started, options, signal) {
  const browser = pickBrowser(options)
  if (!browser) throw new LoginError("NO_BROWSER", "没有可用的 Chromium 浏览器（Edge / Chrome）。")
  const timeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS
  const qr = wechatQrUrl({
    appid: started.appid,
    redirectUri: started.redirectUri,
    state: started.state,
    scope: started.scope,
  })

  return withBrowserSession({ browser, url: qr, profile: profileDir(), signal }, async (session) => {
    let found = null
    const off = session.on("Fetch.requestPaused", (params) => {
      const u = String(params?.request?.url ?? "")
      const code = /[?&]code=([^&#]+)/.exec(u)?.[1]
      if (code && !found) {
        const state = /[?&]state=([^&#]+)/.exec(u)?.[1] ?? started.state
        found = { code: decodeURIComponent(code), state: decodeURIComponent(state) }
      }
      session.call("Fetch.continueRequest", { requestId: params.requestId }).catch(() => {})
    })
    await session.call("Fetch.enable", { patterns: [{ urlPattern: "*oauth/wechat*" }, { urlPattern: "*wechat*bridge*" }] }).catch(() => {})

    try {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (signal?.aborted) throw new LoginError("ABORTED", "已取消登录。")
        if (found) break
        // 兜底：有些路径直接把 ot_session 落 cookie，不给看 URL
        const sessionValue = pickSessionValue(await session.cookies().catch(() => []))
        if (sessionValue) return await oauthFromSession(sessionValue, options, null, signal)
        if (!(await session.alive())) {
          throw new LoginError("BROWSER_CLOSED", "浏览器窗口被关掉了，登录没完成。请重新点一次登录。")
        }
        await sleep(POLL_MS, signal)
      }
    } finally {
      off()
    }

    if (!found) {
      throw new LoginError(
        "SCAN_TIMEOUT",
        `等了 ${Math.round(timeoutMs / 1000)} 秒没读到微信回跳。\n` +
          "请确认：① 扫的是弹出窗口里那张码；② 扫完在手机上点了确认；③ 窗口没被关掉。",
      )
    }
        const r = await exchangeWechatCode({
          code: found.code,
          state: found.state,
          fetchImpl: options.fetchImpl,
          base: options.base,
          signal,
        })
    // ⚠ 微信 OAuth 拿到的 accessToken **本身就是 Bearer**（参考实现 bearerOf(auth) 直接用它）。
    //   别再换 OAuthIssueAccessToken —— 那个接口只认 __Secure-ot_session cookie 链路，
    //   拿 OAuth token 去换会得到 `VERIFY_USER_FAILED | OAUTH_SESSION_REQUIRED`
    //   （2026-12-01 实测两次，白扫两遍码）。
    // ⚠ 绝不能把 accessToken 当 session 传进来：它会被写进 metadata.ot_session，续期时
    //   被当成 `__Secure-ot_session` 打 OAuthIssueAccessToken → VERIFY_USER_FAILED
    //   → 表现为「登录 2 小时就掉」。这里只传 exchange 真正给的两样东西。
    return oauthCreds({
      accessToken: r.accessToken,
      refreshToken: r.refreshToken,
      expiresAt: r.expiresAt,
      userId: r.userId,
      nickname: r.nickname,
    })
  })
}

// ── 1. 控制台扫码（扫腾讯云的码 → uin/skey，权限面更大，兜底用） ───────────

function qrMethod(options) {
  return {
    // `id` 不参与宿主契约，只给测试/日志定位用
    id: "console",
    // 不再是 `oauth`：宿主/CLI 的 `login <provider> oauth` 应该落到上面那条更安全的链路
    type: "auto",
    label: "从控制台会话导入（扫腾讯云的码，权限面是整个腾讯云控制台）",
    async authorize() {
      const browser = pickBrowser(options)
      if (!browser) {
        throw new LoginError(
          "NO_BROWSER",
          "这条要驱动一个 Chromium 浏览器（Edge / Chrome）去读控制台会话。\n" +
            "没有的话改用「微信扫码登录」—— 那条不需要浏览器。",
        )
      }

      return {
        // 授权页只作展示：真正的窗口我们在 callback 里用独立 profile 打开
        url: SSO_LOGIN_URL,
        opened: true,
        method: "auto",
        instructions:
          "1) 会弹出一个**独立的**浏览器窗口（不带你的书签/扩展），停在腾讯云登录页\n" +
          "2) 选「微信扫码」，用手机微信扫那**张**码（⚠ 扫腾讯云的码，不要扫 OrcaTerm 自己的码）\n" +
          "3) 扫完等它自己跳转，窗口会自动关闭，回到这里即可\n" +
          "（登录态会存在插件自己的 profile 里，下次不用再扫）",
        async callback(_url, _input, signal) {
          return consoleScan(options, signal)
        },
      }
    },
  }
}

/**
 * 控制台扫码主流程。
 *
 * 顺序很重要：先等**控制台会话**（uin+skey），拿到之后才导航到终端页去铸
 * `__Secure-ot_session`。反过来做的话，页面会停在登录页，永远没有 session 可读。
 *
 * @param {object} options
 * @param {AbortSignal} [signal]
 */
async function consoleScan(options, signal) {
  const browser = pickBrowser(options)
  const timeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS

  return withBrowserSession(
    {
      browser,
      url: SSO_LOGIN_URL,
      profile: profileDir(),
      signal,
      onProgress: options.onProgress,
    },
    async (session) => {
      const deadline = Date.now() + timeoutMs
      let consoleCreds = null
      let navigated = false

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new LoginError("ABORTED", "已取消登录。")

        const cookies = await session.cookies().catch(() => [])
        const sessionValue = pickSessionValue(cookies)
        if (sessionValue) {
          // 已经有了：可能是 profile 里本来就登录着（免扫码）
      return await oauthFromSession(sessionValue, options, consoleCreds, signal)
        }

        if (!consoleCreds) consoleCreds = pickConsoleCreds(cookies)

        // 控制台会话到手 → 去终端页看看能不能顺带铸出 __Secure-ot_session
        //
        // ⚠ 2026-11-30 实测：**铸不出来**。导航到 `orcaterm.ai/terminal` 只会拿到
        //   `ot_sid`（站点自己的会话 id），不会有 `__Secure-ot_session` ——
        //   那条新链路要的是 OrcaTerm 自己的微信 OAuth，跟控制台 SSO 不是一条线。
        //   所以这里只给一小段宽限期（默认 8 秒）看一眼，拿不到就立刻用控制台 cookie
        //   返回，不要像早先那样干等满 300 秒再降级 —— 用户以为卡死。
        if (consoleCreds) {
          const graceMs = Number(options.mintGraceMs ?? MINT_GRACE_MS) || 0
          if (graceMs > 0 && !navigated) {
            navigated = true
            await session.navigate(TERMINAL_URL).catch(() => {})
            const graceUntil = Date.now() + graceMs
            while (Date.now() < graceUntil) {
              if (signal?.aborted) break
              await sleep(POLL_MS, signal)
              const late = pickSessionValue(await session.cookies().catch(() => []))
              if (late) return await oauthFromSession(late, options, consoleCreds, signal)
            }
          }
          return cookieCreds(consoleCreds, {
            note:
              "已用控制台会话登录。OrcaTerm 的 `__Secure-ot_session` 只有走它自己的微信 OAuth 才会有，" +
              "控制台扫码铸不出来，所以这里走的是控制台 cookie 链路。",
          })
        }

        if (!(await session.alive())) {
          throw new LoginError(
            "BROWSER_CLOSED",
            "浏览器窗口被关掉了，登录没完成。请重新点一次登录，并在扫码后让窗口自己跳转完。",
          )
        }
        await sleep(POLL_MS, signal)
      }

      // 超时：能拿到控制台会话也算有收获 —— 换成旧链路兜底，总比让用户白扫一次好
      if (consoleCreds) {
        return cookieCreds(consoleCreds, {
          note: "扫码拿到了控制台会话，但没能铸出 __Secure-ot_session，已降级为控制台 cookie 登录。",
        })
      }
      throw new LoginError(
        "SCAN_TIMEOUT",
        `等了 ${Math.round(timeoutMs / 1000)} 秒仍没读到登录态。\n` +
          "请确认：① 扫的是腾讯云登录页上的码；② 扫码后在手机上点了确认；③ 窗口没有被提前关掉。",
      )
    },
  )
}

// ── 2. 粘贴 Cookie（uin+skey 或 __Secure-ot_session） ─────────────────────

function cookieMethod(options) {
  return {
    id: "cookie",
    type: "code",
    label: "粘贴 Cookie（uin=…; skey=…，权限面更大）",
    async authorize() {
      return {
        url: SSO_LOGIN_URL,
        // 不设 opened：让宿主把这个 URL 交给用户自己的浏览器（他去登录、去复制 cookie）
        opened: false,
        method: "code",
        instructions:
          "推荐用它只在扫码不可用时使用 —— 控制台 cookie 是**整个腾讯云控制台**的登录态" +
          "（含 CVM / 账单 / API 密钥权限），权限面比扫码大得多。\n" +
          "两种可粘贴的形态：\n" +
          "  A. 控制台 Cookie：F12 → Application → Cookies → `cloud.tencent.com`，" +
          "把名字正好是 `uin` 和 `skey` 的两行复制成 `uin=o…; skey=…`\n" +
          "  B. 新链路凭证：`orcaterm.ai` 域名下的 `__Secure-ot_session`（值或整行都行）",
        /**
         * @param {unknown} pasted 宿主把用户粘贴的内容作为第一个参数传进来
         * @param {unknown} maybeInput 某些宿主版本是 `callback(url, input)`
         */
        async callback(pasted, maybeInput, signal) {
          const raw = pastedCredential(pasted, maybeInput)
          if (!raw) {
            throw new CookieError(
              "EMPTY",
              "没有收到粘贴内容。请粘贴 `uin=o…; skey=…`，或 `__Secure-ot_session` 的值。",
            )
          }
          return credsFromPasted(raw, options, signal)
        },
      }
    },
  }
}

/**
 * 把用户粘贴的东西翻成 creds。
 *
 * 分流规则（顺序有讲究）：
 *   1. 能解析出控制台 uin+skey → 走旧链路（用户明确粘的是控制台 cookie）；
 *   2. 否则能认出 `__Secure-ot_session` → 换 JWT，走新链路（权限面更小）；
 *   3. 都不像 → 抛出**可操作**的错误，而不是让请求带着垃圾凭据去打上游。
 *
 * @param {string} raw
 * @param {object} options
 */
async function credsFromPasted(raw, options, signal) {
  const parsed = tryParseCookie(raw)
  if (parsed.ok) return cookieCreds(parsed.creds)

  const sessionValue = extractSession(raw)
      if (sessionValue) return oauthFromSession(sessionValue, options, null, signal ?? options.signal)

  throw new CookieError(
    parsed.code,
    `${parsed.message}\n\n支持两种形态：\n` +
      "  1. `uin=o1234567890; skey=AbCd…`（cloud.tencent.com 的 Cookie）\n" +
      "  2. `__Secure-ot_session=<uuid>.<43 字符>`（orcaterm.ai 的 Cookie）",
  )
}

// ── 3. 从已登录的 profile 导入（CDP 读 HttpOnly cookie） ──────────────────

function importMethod(options) {
  return {
    id: "import",
    type: "auto",
    label: "从已登录的浏览器导入（CDP 读 HttpOnly cookie）",
    async authorize() {
      return {
        // url 留空 + opened: true：不打开任何页面，直接进 callback 读本地 profile
        url: "",
        opened: true,
        method: "auto",
        instructions:
          "正在读取本插件上次登录留下的独立浏览器 profile。\n" +
          "如果这里还没有登录态，窗口里会显示登录页 —— 在那个窗口里扫码也能完成（最多等 20 秒）。",
        async callback(_url, _input, signal) {
          return importScan(options, signal)
        },
      }
    },
  }
}

/**
 * 「导入」= 打开我们自己的独立 profile，**立刻**读一次 cookie。
 *
 * 为什么还要开浏览器：cookie 是 HttpOnly、且新版浏览器用 v20 加密存盘，
 * 只有浏览器自己能给出明文（见 src/login/cdp.mjs 文件头）。所以「导入」不是读文件，
 * 而是起一个短命的浏览器实例去问它要。
 *
 * @param {object} options
 * @param {AbortSignal} [signal]
 */
async function importScan(options, signal) {
  const browser = pickBrowser(options)
  const timeoutMs = options.importTimeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS

  return withBrowserSession(
    {
      browser,
      // 只是读 profile cookie，不需要加载远端页面
      url: "about:blank",
      profile: profileDir(),
      signal,
      onProgress: options.onProgress,
    },
    async (session) => {
      const deadline = Date.now() + timeoutMs
      let consoleCreds = null

      while (Date.now() < deadline) {
        if (signal?.aborted) throw new LoginError("ABORTED", "已取消导入。")
        const cookies = await session.cookies().catch(() => [])
        const sessionValue = pickSessionValue(cookies)
        if (sessionValue) return await oauthFromSession(sessionValue, options, consoleCreds, signal)
        if (!consoleCreds) consoleCreds = pickConsoleCreds(cookies)
        if (!(await session.alive())) break
        await sleep(POLL_MS, signal)
      }

      if (consoleCreds) {
        return cookieCreds(consoleCreds, {
          note: "导入到了控制台会话，但没读到 __Secure-ot_session，已降级为控制台 cookie 登录。",
        })
      }
      throw new LoginError(
        "NO_SESSION",
        "这个 profile 里没有登录态。\n" +
          "请先点「微信扫码登录」（扫一次之后，登录态就存在这个 profile 里，以后用「导入」即可免扫码）。" +
          "或者改用「粘贴 Cookie」。",
      )
    },
  )
}

// ── 本地扫码页兜底（没有 Chromium 可驱动时） ──────────────────────────────

/**
 * 没有 Chromium：用 OrcaTerm 自己的微信 OAuth。
 *
 * 产物是第二代凭据（JWT，2 小时，可续），不是 `__Secure-ot_session`；
 * 权限面只有 OrcaTerm，对用户来说是安全的。它只是「装不上任何 Chromium 内核浏览器」时的出口。
 *
 * @param {object} options
 */
async function captureAuthorize(options) {
  // authorize() 必须立刻返回：config 由扫码页打开后通过 /config 懒加载。
  const cap = createQrCapturePage({
    timeoutMs: options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS,
    loadConfig: () =>
      startWechatLogin({ fetchImpl: options.fetchImpl, base: options.base, timeoutMs: 8_000 }),
  })

  let pageUrl
  try {
    pageUrl = await cap.ready
  } catch (err) {
    cap.close()
    throw new LoginError(
      "CAPTURE_FAILED",
      `本地扫码页起不来（${err?.code ?? err?.message ?? err}）。\n` +
        "可以改用「粘贴 Cookie」那条路。",
    )
  }

  return {
    url: pageUrl,
    // 这个页面由宿主交给系统浏览器打开 —— 我们自己没有开窗口
    opened: false,
    method: "auto",
    instructions:
      "请在打开的页面上用微信扫码（那个页面自带二维码）。\n" +
      "（远程/无界面环境：先 `ssh -L <端口>:127.0.0.1:<端口>` 再在本机浏览器打开该地址）",
    // 只给测试/取消用；宿主忽略未知字段
    __capture: cap,
    async callback(_url, _input, signal) {
      if (signal) {
        try {
          signal.addEventListener("abort", () => cap.close(), { once: true })
        } catch {
          /* 没有 addEventListener 的桩 */
        }
      }
      try {
        const { code, state } = await cap.wait
        // code → token。**微信 OAuth 的 accessToken 本身就是 Bearer**，不需要再换 JWT
        // （换 JWT 是给 __Secure-ot_session cookie 链路用的接口，拿 OAuth token 去换会失败）。
        const r = await exchangeWechatCode({ code, state, fetchImpl: options.fetchImpl, base: options.base, signal })
        return oauthCreds({
          accessToken: r.accessToken,
          refreshToken: r.refreshToken,
          expiresAt: r.expiresAt,
          userId: r.userId,
          nickname: r.nickname,
        })
      } finally {
        cap.close()
      }
    },
  }
}

// ── creds 组装 ───────────────────────────────────────────────────────────

/**
 * OAuth 链路 creds。
 *
 * `access` 放**当前可用的 JWT**（loader 直接 `Authorization: Bearer`）；
 * `refresh` 放能真正续期的凭据，优先级：
 *   ① 官方长效 `refreshToken`（桌面客户端那枚，唯一过了 2 小时还能续的）
 *   ② `__Secure-ot_session`（拿它再换一次 JWT）
 *   ③ 都没有就重复 access（老账号，只在临期窗口内能续）
 *
 * 这样 `expires` 到点时宿主调 refresh，能真的换出新 token，而不是重新扫码。
 *
 * @param {{ accessToken: string, session?: string, refreshToken?: string, expiresAt: number, userId?: string, nickname?: string }} o
 */
function oauthCreds({ accessToken, session = "", refreshToken = "", expiresAt, userId = "", nickname = "" }) {
  const explicit = String(userId ?? "").trim()
  // 没有 userId 时不能固定成 "lighthouse-oauth"：两个账号会互相覆盖。
  // 用 refreshToken/session/accessToken 的稳定哈希兜底（同一凭据 → 同一 uid）。
  const material = String(refreshToken || session || accessToken || "").trim()
  const uid =
    explicit || `oauth-${createHash("sha256").update(material || String(Date.now())).digest("hex").slice(0, 16)}`
  const label = nickname ? `Lighthouse AI·${nickname}` : `Lighthouse AI·${uid.slice(0, 8)}`
  const expires = Number(expiresAt) || 0
  const rt = String(refreshToken ?? "").trim()
  return {
    type: "success",
    access: String(accessToken),
    // ⚠ 必须有 refresh：没有它宿主不会落盘。
    //   长效 refreshToken 优先（它能过 2 小时），其次 ot_session，最后重复 access。
    refresh: rt || session || String(accessToken),
    expires,
    accountId: label,
    uid,
    metadata: {
      kind: "oauth",
      ...(session ? { ot_session: session } : {}),
      ...(rt ? { refreshToken: rt } : {}),
      openid: String(userId || ""),
      userId: String(userId || ""),
      ...(nickname ? { nickname } : {}),
      expires,
    },
  }
}

/**
 * 旧链路 creds（控制台 uin+skey）。
 *
 * `expires: 0` 是诚实的写法：控制台会话没有固定的到期时间戳（用户登出才失效），
 * 编一个假时间会让宿主以为能续。
 *
 * @param {{ uin: string, skey: string, p_uin?: string, p_skey?: string }} creds
 * @param {{ note?: string }} [extra]
 */
function cookieCreds(creds, extra = {}) {
  const header = normalizeCookieHeader(creds)
  return {
    type: "success",
    access: header,
    // 控制台会话没有续期接口 —— 按契约「没有就重复 access」
    refresh: header,
    expires: 0,
    accountId: `Lighthouse AI·控制台 ${creds.uin}`,
    // uid 要稳定：宿主按它去重账号，不稳定会导致每次登录多出一张卡片
    uid: `lighthouse:uin:${creds.uin}`,
    metadata: {
      kind: "cookie",
      uin: creds.uin,
      ...(extra.note ? { note: extra.note } : {}),
      ...(extra.fallback ? { fallback: extra.fallback } : {}),
    },
  }
}

/**
 * `__Secure-ot_session` → JWT → creds。
 *
 * 换不到 JWT 时的处理：如果扫码那次顺手拿到了控制台会话，就降级成旧链路 ——
 * 让用户白扫一次比让他重来一遍更糟。这个降级**只降不伪**：降级后的 creds 就是真实的控制台凭据。
 *
 * @param {string} sessionValue
 * @param {object} options
 * @param {{ uin: string, skey: string, p_uin?: string, p_skey?: string } | null} fallbackConsole
 */
async function oauthFromSession(sessionValue, options, fallbackConsole, signal) {
  try {
    const issued = await issueAccessToken({
      session: sessionValue,
      base: options.base ?? OAUTH_BASE_LEGACY,
      fetchImpl: options.fetchImpl,
      signal,
    })
    return oauthCreds({
      accessToken: issued.accessToken,
      session: sessionValue,
      expiresAt: issued.expiresAt,
      userId: issued.userId || issued.claims?.userId || "",
      nickname: issued.claims?.nickname ?? "",
    })
  } catch (err) {
    // 用户取消不是“换 JWT 失败”：不能借机降级成 cookie 并返回 success
    if (err?.name === "AbortError" || err?.code === "ABORTED" || signal?.aborted) throw err
    if (fallbackConsole) {
      return cookieCreds(fallbackConsole, {
        note: `换 JWT 失败（${err?.code ?? "ERROR"}），已降级为控制台 cookie 登录。`,
        fallback: "cookie",
      })
    }
    throw err
  }
}

// ── 小工具 ───────────────────────────────────────────────────────────────

/** 取浏览器：显式注入优先（测试），否则现场探测。 */
function pickBrowser(options) {
  if (Object.prototype.hasOwnProperty.call(options, "browser")) return options.browser
  return findBrowser()
}

/**
 * 从 CDP 的 cookie 数组里挑出 `__Secure-ot_session` 的值。
 * @param {Array<{ name?: string, value?: string }>} cookies
 * @returns {string} 取不到返回空串
 */
export function pickSessionValue(cookies) {
  const nowSec = Date.now() / 1000
  const candidates = []
  for (const c of cookies ?? []) {
    if (!SESSION_NAMES.has(String(c?.name ?? "").toLowerCase())) continue
    // 过期 cookie 不能导入（profile 里常留着旧账号的会话）
    const expires = Number(c?.expires)
    if (Number.isFinite(expires) && expires > 0 && expires < nowSec) continue
    // 有 domain 时必须属于 orcaterm；没有 domain 的测试桩按最低优先级收下
    const domain = String(c?.domain ?? "").toLowerCase()
    if (domain && !/(^|\.)orcaterm\.(ai|com)$/.test(domain)) continue
    const value = normalizeSessionValue(c?.value)
    if (!value) continue
    const rank = domain.endsWith("orcaterm.ai") ? 2 : domain.endsWith("orcaterm.com") ? 1 : 0
    candidates.push({ value, rank })
  }
  candidates.sort((a, b) => b.rank - a.rank)
  return candidates[0]?.value ?? ""
}

/**
 * 从 CDP 的 cookie 数组里解析控制台凭据。
 * 复用 `parseCookie` 的严格校验 —— CDP 读到的也是 cookie，没理由放宽。
 *
 * ⚠ 先筛 `.tencent` 域的 cookie：`Network.getCookies` 不带 urls 时返回**全浏览器**的
 *   cookie，机器上同时登着两个腾讯账号时，不筛域就可能把 A 的 uin 配 B 的 skey ——
 *   那不是「凭据不全」，是**别人的账号**，比报错危险得多。
 *
 * @param {Array<{ name?: string, value?: string, domain?: string }>} cookies
 */
export function pickConsoleCreds(cookies) {
  const nowSec = Date.now() / 1000
  const all = (cookies ?? []).filter((c) => {
    if (!c || !c.name || c.value == null) return false
    // 过期 cookie 不能导入（-1/0 表示 session cookie，保留）
    const expires = Number(c.expires)
    return !(Number.isFinite(expires) && expires > 0 && expires < nowSec)
  })
  if (!all.length) return null

  // ⚠ 不能把整个 cookie 罐拼成一条串再解析：实测本机同时存在
  //   `.cloud.tencent.com` 与 `.cloud.tencent.cn` 两份 `uin` / `skey`（共 30 个腾讯域 cookie），
  //   拼起来就有**重复键**，严格解析器直接判废 → 表现为「明明登录了却说没读到」。
  //   所以按名字精确取，再按域名优先级挑那一份。
  const rank = (c) => {
    const d = String(c.domain ?? "")
    if (d === ".cloud.tencent.com" || d === "cloud.tencent.com") return 3
    if (/cloud\.tencent\.com$/.test(d)) return 2
    if (/tencent/i.test(d)) return 1
    return 0
  }
  const best = (name) =>
    all
      .filter((c) => c.name === name && String(c.value ?? "") !== "")
      .sort((a, b) => rank(b) - rank(a))[0]

  const uin = best("uin")
  const skey = best("skey")
  if (!uin || !skey) return null

  const parsed = tryParseCookie(`uin=${uin.value}; skey=${skey.value}`)
  return parsed.ok ? parsed.creds : null
}

/**
 * 从宿主给的回调参数里找出「用户粘贴的内容」。
 *
 * 宿主对 `type: "code"` 的调用形态不统一：老写法 `callback(url, input)`，
 * 社区插件实测是 `callback(粘贴内容)`。两种都认，优先取**看起来像凭据**的那个。
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {string}
 */
export function pastedCredential(a, b) {
  const cands = [a, b].filter((v) => typeof v === "string" && v.trim())
  if (!cands.length) return ""
  for (const c of cands) {
    if (c.includes("=") || extractSession(c)) return c
  }
  return cands[cands.length - 1]
}
