#!/usr/bin/env node
// magpie-lighthouse 的交付面自检 —— 可执行版的规定
//
//   node scripts/check.mjs                 # 检查本插件，退出码 0 = 通过 / 1 = 失败
//   node scripts/check.mjs --write         # 按 src/context.mjs 重写 README 的两个生成块
//   node scripts/check.mjs ../别的插件      # 检查另一份目录
//
// 为什么要有它：协议纪律写在 md 里只有认真的人会看；写成断言，谁都绕不过去。
// 它是给**作者自己**用的自查表，也是 CI 卡门用的那个东西：绿了说明这份插件符合 magpie 的
// 插件契约、文档也没跟代码脱节，可以放心装。
//
// 两条设计约束（别在改这个文件时破掉）：
//   1. 零依赖、单文件 —— 插件运行时零依赖，自检不该先要求 npm install。只用 node: 内置模块。
//   2. **抽不到就 fail，不许静默兜底** —— 文档停在旧值的唯一原因，就是「抽不到时给了个默认值」。
//      宁可红一条让人来看，也不要绿着糊过去。
//
// 退出码只有两种语义：0 = 没有 ✗（警告不算），1 = 至少一条 ✗。

import { readFileSync, writeFileSync, existsSync, statSync, readdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ARGS = process.argv.slice(2)
const WRITE = ARGS.includes("--write")
const SCRIPT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const EXPLICIT_ROOT = ARGS.find((a) => !a.startsWith("--"))
/**
 * 目标插件根。优先级：显式参数 > 本脚本所属的插件根 > cwd。
 *
 * 为什么脚本自身位置优先于 cwd：从仓库外 `node <repo>/scripts/check.mjs` 调用时 cwd 不是插件根，
 * 只认 cwd 会对着外层目录报一串假失败（基线 check.mjs 就踩过这个坑，加的是反方向的兜底）。
 * 要检查别的目录，永远显式传参数。
 */
const ROOT = EXPLICIT_ROOT
  ? resolve(EXPLICIT_ROOT)
  : existsSync(join(SCRIPT_ROOT, "package.json"))
    ? SCRIPT_ROOT
    : resolve(".")

// ── 结果收集 ─────────────────────────────────────────────────────────

const results = []
let GROUP = ""
function grp(name) {
  GROUP = name
}
function ok(cond, name, note, fix) {
  const pass = Boolean(cond)
  results.push({ level: pass ? "pass" : "fail", group: GROUP, name, note, fix })
  return pass
}
function warn(cond, name, note, fix) {
  const pass = Boolean(cond)
  results.push({ level: pass ? "pass" : "warn", group: GROUP, name, note, fix })
  return pass
}

const rel = (p) => String(p).slice(ROOT.length).replace(/^[\\/]/, "")
const readText = (p) => (existsSync(p) ? readFileSync(p, "utf8") : null)
const parseJson = (p) => {
  try {
    return { value: JSON.parse(readText(p).replace(/^\uFEFF/, "")), error: "" }
  } catch (e) {
    return { value: null, error: String(e?.message ?? e) }
  }
}
function walk(dir) {
  const out = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}

// ── ① 文件与骨架 ─────────────────────────────────────────────────────

grp("① 文件与骨架")

const REQUIRED_FILES = [
  "package.json",
  "index.mjs",
  "README.md",
  "CHANGELOG.md",
  "LICENSE",
  "registry-entry.json",
  ".gitignore",
  ".github/workflows/ci.yml",
  "scripts/check.mjs",
]
{
  const missing = REQUIRED_FILES.filter((f) => !existsSync(join(ROOT, f)))
  ok(missing.length === 0, `${REQUIRED_FILES.length} 份交付文件齐全`, `缺：${missing.join("、") || "(无)"}`)
}

const pkgPath = join(ROOT, "package.json")
let pkg = null
if (ok(existsSync(pkgPath), "package.json 存在", "插件必须是一个 npm 包")) {
  const parsed = parseJson(pkgPath)
  if (ok(!parsed.error, "package.json 可解析", parsed.error)) pkg = parsed.value
}

// LICENSE：GitHub 靠它认许可，卡片才有「许可」那一格
const licText = readText(join(ROOT, "LICENSE"))
if (licText !== null) {
  ok(/Permission is hereby granted,\s*free of charge/i.test(licText),
    "LICENSE 是 MIT 正文",
    "归属说明别插进正文，否则 GitHub 返回 NOASSERTION")
  warn(!/^Portions of this/im.test(licText),
    "归属说明没有夹在 LICENSE 里",
    "夹了 GitHub 认不出 MIT",
    "挪到 NOTICE.md")
}

// .gitignore：插件目录常被 `magpie plugin add ./` 直接指过去，node_modules 别进库
const gitignore = readText(join(ROOT, ".gitignore"))
if (gitignore !== null) {
  ok(/^\s*node_modules\/?\s*$/m.test(gitignore),
    ".gitignore 忽略 node_modules",
    "有人会在插件目录里 npm i 之后 commit")
}

// ── ② package.json 身份 ──────────────────────────────────────────────

grp("② package.json 身份")

/** bun 用包名当依赖键：空格、中文、大写都不合法（`magpie plugin update` 会报
 *  `unrecognised dependency format: <名字>`）。形状对齐 magpie internal/plugin/store.go 的 pkgName。 */
const NPM_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
/**
 * 卡片显示名规则：`<中文> <English>`（用户按另一种语言搜得到），或者**故意只写一个 slug**。
 *
 * 0.2.2 起本插件的显示名就是 `lighthouse`（与 provider id 完全一致）—— 用户明确要这个名字：
 * 卡片上少一行噪音，而且和 `lighthouse/<model>` 的写法对得上。所以这里除了中英双语，
 * 也接受「全小写、无空格、与 provider id 相同」的短名，避免为了过检查而把名字改回去。
 */
const isDisplayName = (v) =>
  typeof v === "string" &&
  ((/[\u3400-\u9fff]/.test(v) && /[A-Za-z]/.test(v)) || /^[a-z][a-z0-9-]{2,31}$/.test(v))

const pkgName = typeof pkg?.name === "string" ? pkg.name : ""
if (pkg) {
  ok(pkgName.length > 0, "package.json 的 name 非空", "它同时是卡片标题、git 依赖键与 npm 包名")
  ok(NPM_NAME.test(pkgName), "package.json 的 name 是合法依赖键（slug）",
    `当前是 ${pkgName || "(空)"}`, "只允许小写字母、数字、. _ -（可带 @scope/）")
  ok(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.version ?? ""),
    "version 是语义化版本", "更新检测靠比版本号；不合法就一直显示「有新版」", `现在是 ${pkg.version}`)
  ok(typeof pkg.description === "string" && pkg.description.length >= 20,
    "description 说清楚了签入什么", "发现页只显示这一行")
  ok(pkg.type === "module", "type 是 module", "magpie 用 import() 加载，commonjs 会失败")
  ok(pkg.license === "MIT", "license 是 MIT", "社区默认许可", `现在是 ${pkg.license}`)

  const kw = Array.isArray(pkg.keywords) ? pkg.keywords.map((k) => String(k).toLowerCase()) : []
  ok(kw.includes("magpie"), "keywords 含 magpie", "社区按这个收")
  ok(kw.some((k) => k === "plugin" || k === "auth" || k === "provider"),
    "keywords 含 plugin / auth / provider 之一", `现在是 ${kw.join(",") || "(空)"}`)

  const entryDecl = pkg.main ?? (typeof pkg.exports === "string" ? pkg.exports : pkg.exports?.["."]?.import ?? pkg.exports?.["."])
  ok(Boolean(entryDecl), "声明了入口（main 或 exports）", "否则 magpie 猜不到从哪加载")
  ok(Array.isArray(pkg.files) && pkg.files.length > 0,
    "files 白名单非空", "不写就把整个仓库（含测试、截图）发到 npm")
}

// ── ③ magpie 元数据 ──────────────────────────────────────────────────

grp("③ magpie 元数据")

if (pkg) {
  const meta = pkg.magpie ?? {}
  ok(isDisplayName(meta.name), "magpie.name 是 <中文> <English> 显示名，或与 provider id 相同的短名",
    "缺中文/English/空格：用户搜另一种语言找不到，或标题读成一串",
    `现在是「${meta.name ?? "(未设置)"}」，例：lighthouse（短名）或 某某云 某某 AI（中英双语）`)

  // 图标两个位置各管一块：magpie.icon 决定插件卡片，auth.icon 到不了那里（最常漏的一条）
  const icon = meta.icon
  if (icon) {
    ok(/^(https:\/\/|data:image\/)/i.test(icon),
      "magpie.icon 以 https:// 或 data:image/ 开头", "magpie 只认这两种（ownIcon）",
      `现在是 ${String(icon).slice(0, 40)}…`)
    // 1 MiB；超了会被静默丢掉，卡片回退成灰方块
    ok(String(icon).length <= 1_048_576, "magpie.icon ≤ 1 MB",
      `现在是 ${Math.round(String(icon).length / 1024)} KB`)
  } else {
    warn(false, "magpie.icon 已设置",
      "插件卡片（列表那一行、详情页左上角）只认它",
      "把 auth.icon 那份 data URI 抄进 package.json 的 magpie.icon")
  }

  const mc = meta.maxConcurrency
  ok(mc === undefined || (Number.isInteger(mc) && mc >= 1 && mc <= 1000),
    "magpie.maxConcurrency 是 1-1000 的整数或未设置", "超出范围会被忽略", `现在是 ${mc}`)

  // 卡片上的「承载」徽章由注册的 provider 名派生（magpie ≥ 0.1.1744），这个字段宿主从不读
  warn(meta.carries === undefined, "没有已作废的 magpie.carries",
    "徽章由注册的 provider 名派生，这个字段宿主不读", "删掉 magpie.carries")
}

// ── ④ 入口形状 ───────────────────────────────────────────────────────
//
// 官方原话：模块导出的**每个函数**都会被当作插件调用。所以入口里不许有辅助函数 —— 这条不查出来，
// 装上去会多出一堆假供应商（基线插件的历史事故）。

grp("④ 入口形状")

const entryDecl = pkg
  ? pkg.main ?? (typeof pkg.exports === "string" ? pkg.exports : pkg.exports?.["."]?.import ?? pkg.exports?.["."])
  : null
const entryFile = entryDecl ? join(ROOT, String(entryDecl)) : null
let mod = null
let modErr = ""

if (ok(Boolean(entryFile) && existsSync(entryFile), `入口文件存在：${entryDecl ?? "(未声明)"}`)) {
  try {
    mod = await import(pathToFileURL(entryFile).href)
  } catch (e) {
    modErr = String(e?.message ?? e)
  }
  if (ok(!modErr, "入口能被 import", "加载失败 = 插件完全不工作", modErr.slice(0, 400))) {
    const fns = Object.entries(mod).filter(([, v]) => typeof v === "function")
    const others = Object.entries(mod).filter(([k, v]) => k !== "default" && typeof v !== "function")

    ok(fns.length === 1, "入口只导出一个函数（其余只能是对象）",
      `导出了 ${fns.length} 个函数：${fns.map(([k]) => k).join(", ") || "(无)"}；`
      + "每个导出函数都会被 magpie 当成一个插件",
      "把辅助函数挂到 _internal 这类对象上再导出")

    const notObject = others.filter(([, v]) => v === null || typeof v !== "object")
    ok(notObject.length === 0, "其余导出都是对象（不会被当成插件）",
      `非对象导出：${notObject.map(([k, v]) => `${k}=${typeof v}`).join(", ") || "(无)"}`)

    const [fnName, fn] = fns[0] ?? ["(无)", null]
    let hooks = null
    if (fn) {
      try {
        hooks = await fn({ client: {}, directory: ROOT }, undefined)
      } catch (e) {
        ok(false, `导出函数 ${fnName} 能被调起来`, "加载时抛错会让整个插件宿主起不来",
          String(e?.message ?? e).slice(0, 300))
      }
    }
    if (hooks && typeof hooks === "object") {
      const keys = Object.keys(hooks)
      const known = keys.filter((k) => ["config", "auth", "provider", "chat.headers"].includes(k))
      ok(known.length > 0, `导出函数 ${fnName} 返回了钩子`, `拿到的键：${keys.join(",") || "(空)"}`)
      ok(keys.includes("config") && keys.includes("auth") && keys.includes("provider"),
        "config / auth / provider 三个钩子都在", `拿到的键：${keys.join(",")}`)

      ok(hooks.provider?.id === "lighthouse", "provider id = lighthouse",
        "id 一改，已有账号与路由组全部失联", `现在是 ${hooks.provider?.id ?? "(无)"}`)

      ok(typeof hooks.auth?.methods === "function" || Array.isArray(hooks.auth?.methods),
        "auth.methods 存在", "没有登录方式 = 用户没法签入")

      // README 第 3 节承诺「三种登录方式」。这里按 id + label 认，不绑死 id 拼写。
      {
        const list = Array.isArray(hooks.auth?.methods) ? hooks.auth.methods : []
        const text = (m) => `${m?.id ?? ""} ${m?.label ?? ""}`
        const wanted = [
          [/扫码|qr/i, "扫码"],
          [/cookie|粘贴/i, "粘 cookie"],
          [/import|导入/i, "从浏览器导入"],
        ]
        const missing = wanted.filter(([re]) => !list.some((m) => re.test(text(m)))).map(([, what]) => what)
        ok(list.length >= 3 && missing.length === 0,
          "auth.methods 覆盖三种登录方式（扫码 / 粘 cookie / 从浏览器导入）",
          `现在 ${list.length} 种，缺：${missing.join("、") || "(无)"}`,
          "README 第 3 节承诺的三种方式必须真的存在")
      }

      if (typeof hooks.config === "function") {
        const cfg = {}
        let cfgErr = ""
        try {
          await hooks.config(cfg)
        } catch (e) {
          cfgErr = String(e?.message ?? e)
        }
        if (ok(!cfgErr, "config 钩子能在空配置上执行", cfgErr.slice(0, 300),
          "未登录时 magpie 就是用空配置调它列模型")) {
          const declared = cfg.provider && typeof cfg.provider === "object" ? cfg.provider : {}
          const ids = Object.keys(declared)
          ok(ids.includes("lighthouse"), "config 里声明了 lighthouse 这一段",
            `声明了：${ids.join(", ") || "(空)"}`)

          const models = declared.lighthouse?.models
          const modelIds = models && typeof models === "object" ? Object.keys(models) : []
          // 铁律 1：config.models 必须有内容 —— 未登录时它决定 provider list 显示几个模型
          ok(modelIds.length > 0, "config.models 非空（未登录也有模型）",
            "空 = 界面上显示 0 models，用户以为插件坏了")
          ok(modelIds.length === 9, "模型数 = 9", `现在是 ${modelIds.length} 个：${modelIds.join(", ")}`)
          ok(isDisplayName(declared.lighthouse?.name), "config 的 provider 名是 <中文> <English>",
            `现在是「${declared.lighthouse?.name ?? "(无)"}」`)
        }
      }
    }
  } else {
    // 入口加载不了时，上面那十几条「入口形状」一条都执行不到 —— 明说一句，
    // 免得「通过数很高」被读成「大部分都对」。
    warn(false, "入口相关检查被跳过（入口 import 失败）",
      "插件契约、provider id、config.models、模型数这几条都依赖入口能加载",
      "先把入口与 src/ 修好，这些断言才会真的跑起来")
  }
}

// ── ⑤ 源码常量（正则抽值，抽不到就 fail） ────────────────────────────
//
// README 里的数字写在 src/context.mjs 里。人手同步必然漂移，所以这里全部从源码抽。

grp("⑤ 源码常量")

const CTX_REL = "src/context.mjs"
const ctxPath = join(ROOT, CTX_REL)
const ctxSrc = readText(ctxPath)

/** 常量清单：need=true 的一条抽不到就 fail（README 的上游/硬限制表要用它们）。 */
const CONST_SPECS = [
  { key: "PROVIDER", kind: "string", need: true, what: "provider id" },
  { key: "CHAT_URL", kind: "string", need: true, what: "对话端点" },
  { key: "CAPI_URL", kind: "string", need: true, what: "额度端点（cookie 链路）" },
  { key: "DEFAULT_MODEL", kind: "string", need: true, what: "默认模型" },
  { key: "MAX_TOKENS_CAP", kind: "number", need: true, what: "单次输出上限" },
  { key: "CONTEXT_CHARS_LIMIT", kind: "number", need: true, what: "有效上下文字符数" },
  { key: "MIN_REQUEST_INTERVAL_MS", kind: "number", need: true, what: "同账号最小间隔" },
]

/**
 * 去掉全部注释。
 *
 * 为什么必须先去注释：`//` 注释里出现过的旧端点（例如「只写 name+mode 是残缺的形状」那段）
 * 会被后面的正则原样抓出来，于是 README 里出现一个源码里根本不存在的值 —— 这类假绿最难查。
 * 字符串里的 `//`（`https://…`）要保住，所以只在 `//` 前面不是 `:` / 引号时才当注释切。
 */
function stripAllComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => (line.trimStart().startsWith("//") ? "" : line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1")))
    .join("\n")
}

/**
 * 扫出所有 `const NAME = <字面量>`（字符串含跨行写法，数字含 `200_000` / `a * b` 写法）。
 *
 * ⚠ `const X =` 换行再接字符串（本仓库的 `CHAT_URL` 就是这么写的）必须能认，
 *   否则「抽不到」会被误判成「源码没这个常量」。
 * @returns {Map<string, {kind: "string"|"number", value: string|number, raw: string}>}
 */
function constLiterals(src) {
  const out = new Map()
  const head = /^[\t ]*(?:export[\t ]+)?const[\t ]+([A-Za-z_$][\w$]*)[\t ]*(?::[^=\n]+)?=[\t ]*/gm
  for (const m of src.matchAll(head)) {
    const name = m[1]
    if (out.has(name)) continue
    const rest = src.slice(m.index + m[0].length)

    const str = rest.match(/^\s*(["'`])([\s\S]*?)\1/)
    if (str) {
      out.set(name, { kind: "string", value: str[2], raw: str[0].trim() })
      continue
    }

    const num = rest.match(/^[\d_]+(?:\s*[*\/+\-]\s*[\d_]+)*/)
    if (!num) continue
    const tail = rest.slice(num[0].length).split("\n")[0].trim()
    // 后面还挂着别的运算/调用（例如 `8096 .toFixed()`）就不认，别猜
    if (tail && !/^[)\]};,]/.test(tail)) continue
    const value = evalArith(num[0])
    if (!Number.isFinite(value) || value <= 0) continue
    out.set(name, { kind: "number", value, raw: num[0].trim() })
  }
  return out
}

/** 只求值 + - * / 与数字字面量（含 200_000 这种下划线写法）；不 eval，避免把源码当代码跑。 */
function evalArith(expr) {
  const tokens = expr.replace(/_/g, "").replace(/\s+/g, "").match(/[\d.]+|[*/+-]/g) ?? []
  if (tokens.length === 0) return NaN
  let acc = Number(tokens[0])
  for (let i = 1; i + 1 < tokens.length; i += 2) {
    const v = Number(tokens[i + 1])
    if (tokens[i] === "*") acc *= v
    else if (tokens[i] === "/") acc /= v
    else if (tokens[i] === "+") acc += v
    else if (tokens[i] === "-") acc -= v
    else return NaN
  }
  return acc
}

/** 取一个常量。抽不到返回 ok:false —— **绝不返回默认值**，这是整份自检唯一的价值。 */
function pickConst(key, kind) {
  const hit = CTX_LITERALS.get(key)
  if (!hit) {
    return { ok: false, why: `在 ${CTX_REL} 里找不到 ${key} 的字面量定义（改名了？正则要跟着改）` }
  }
  if (hit.kind !== kind) {
    return { ok: false, why: `${key} 的类型变了：期望 ${kind}，实际是 ${hit.kind}（${hit.raw.slice(0, 40)}）` }
  }
  return { ok: true, value: hit.value, raw: hit.raw }
}

const CTX_CLEAN = ctxSrc === null ? null : stripAllComments(ctxSrc)
const CTX_LITERALS = CTX_CLEAN === null ? new Map() : constLiterals(CTX_CLEAN)

const C = {}
if (ctxSrc !== null) {
  ok(true, `${CTX_REL} 存在`, "README 的端点表与硬限制表都从这里抽值")
  const bad = []
  for (const spec of CONST_SPECS) {
    const got = pickConst(spec.key, spec.kind)
    if (got.ok) C[spec.key] = got.value
    else if (spec.need) bad.push(`${spec.what}（${spec.key}）：${got.why}`)
  }
  ok(bad.length === 0, `${CONST_SPECS.length} 个必需常量都能从源码抽出`, bad.join("\n      "))
} else {
  ok(false, `${CTX_REL} 存在`, "README 的端点表与硬限制表都从这里抽值")
}

// 正则抽出来的值必须等于运行时导出的值 —— 这能抓出正则抓错行（例如抓到注释里的旧值）
if (ctxSrc !== null && Object.keys(C).length > 0) {
  let ctxMod = null
  let importErr = ""
  try {
    ctxMod = await import(pathToFileURL(ctxPath).href)
  } catch (e) {
    importErr = String(e?.message ?? e)
  }
  if (ok(!importErr, `${CTX_REL} 能被 import`, "常量文件自身加载失败", importErr.slice(0, 300))) {
    const mismatched = []
    for (const spec of CONST_SPECS) {
      if (!(spec.key in C)) continue
      const runtime = spec.kind === "number" ? Number(ctxMod?.[spec.key]) : String(ctxMod?.[spec.key])
      if (runtime !== C[spec.key]) {
        mismatched.push(`${spec.key}：正则抽到 ${C[spec.key]}，运行时是 ${runtime}`)
      }
    }
    ok(mismatched.length === 0, "正则抽出的常量值 = 运行时导出值", mismatched.join("\n      "))
  }

  if (typeof C.CHAT_URL === "string") {
    const missing = ["csrfCode=", "sseresume=true"].filter((p) => !C.CHAT_URL.includes(p))
    ok(missing.length === 0, "CHAT_URL 带全参数（csrfCode= 与 sseresume=true）",
      `缺 ${missing.join(" 与 ")}；只写 name+mode 是残缺的（实测结论 §1.1）`,
      `现在是 ${C.CHAT_URL}`)
  }
}

// 换 token 与额度两个 action 必须真的存在于 src/ 里（可能拼在调用处，不一定是一个 URL 常量）
{
  const srcFiles = existsSync(join(ROOT, "src")) ? walk(join(ROOT, "src")).filter((f) => /\.m?js$/.test(f)) : []
  const blob = srcFiles.map((f) => readText(f) ?? "").join("\n")
  const ACTIONS = [
    ["OAuthIssueAccessToken", "换 access token（新链路续期也走它）"],
    ["/quota/getQuota", "官方积分额度"],
  ]
  for (const [action, what] of ACTIONS) {
    ok(blob.includes(action), `src/ 里出现 ${action}`, `${what} —— 丢了就是协议理解退步`)
  }
}

// 9 个 wire id：命名空间前缀是全部差别（`glm-5.3` 会被拒成 LLM(x) is not loaded）。
// 只抽 SPECS 表那一段 —— 注释里举例出现过 `TokenHub/glm-5.3`，整文件扫会把它算成一条。
const WIRE_RE = /["'`]((?:TokenHub|Hunyuan3)\/[A-Za-z0-9._-]+)["'`]/g

/** 截出 `const SPECS = [ … ]` 那一段（按方括号配平；别名数组也是方括号，会自然配平）。 */
function specsRegion(src) {
  const at = src.search(/\bconst\s+SPECS\s*=/)
  if (at < 0) return null
  const open = src.indexOf("[", at)
  if (open < 0) return null
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === "[") depth++
    else if (src[i] === "]") {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  return null
}

let wireIds = []
if (CTX_CLEAN !== null) {
  const region = specsRegion(CTX_CLEAN)
  const seen = new Set()
  for (const m of (region ?? "").matchAll(WIRE_RE)) {
    if (seen.has(m[1])) continue
    seen.add(m[1])
    wireIds.push(m[1])
  }
  ok(wireIds.length === 9, "从源码的 SPECS 表抽出 9 个带命名空间的 wire id",
    `抽到 ${wireIds.length} 个：${wireIds.join(", ") || "(无)"}；`
    + "只认 TokenHub/ 与 Hunyuan3/ 两种前缀")
}

// 运行时 modelSpecs()：README 的模型表用它渲染（展示名/思考/上下文只有运行时才知道）
let specs = null
{
  const ctxModExists = existsSync(ctxPath)
  if (ctxModExists) {
    try {
      const ctxMod = await import(pathToFileURL(ctxPath).href)
      if (typeof ctxMod.modelSpecs === "function") specs = ctxMod.modelSpecs()
    } catch {
      // 上面已经报过了
    }
  }
  ok(Array.isArray(specs) && specs.length === 9, "modelSpecs() 返回 9 条",
    `现在是 ${Array.isArray(specs) ? specs.length : "(不可用)"} 条`)
  if (Array.isArray(specs) && wireIds.length === 9) {
    const runtimeIds = specs.map((s) => String(s.id))
    ok(runtimeIds.join("|") === wireIds.join("|"),
      "modelSpecs() 的 id 顺序 = 正则抽出的 wire id 顺序",
      `运行时：${runtimeIds.join(", ")}\n      正则：${wireIds.join(", ")}`)
  }
}

// ── README 生成块：上游端点 / 硬限制 ─────────────────────────────────
//
// 端点表整张从 src/context.mjs 的 URL 常量渲染，硬限制表从数字常量渲染。
// `--write` 重写块内容；check 模式只比对，不一致就 fail 并给出修复命令。

const MARK = (id) => ({
  begin: `<!-- BEGIN GENERATED:${id} 由 scripts/check.mjs 生成，勿手改 -->`,
  end: `<!-- END GENERATED:${id} -->`,
})

function blockBody(text, id) {
  const { begin, end } = MARK(id)
  const b = text.indexOf(begin)
  const e = text.indexOf(end)
  if (b < 0 || e < 0) return { error: `README 里缺少标记块 ${id}（BEGIN / END 必须成对出现）` }
  if (e < b) return { error: `标记块 ${id} 的 END 在 BEGIN 之前` }
  return { body: text.slice(b + begin.length, e).replace(/^\n+/, "").replace(/\n+$/, "") }
}

function replaceBlock(text, id, body) {
  const { begin, end } = MARK(id)
  const b = text.indexOf(begin)
  const e = text.indexOf(end)
  if (b < 0 || e < 0) throw new Error(`README 里缺少标记块 ${id}（BEGIN / END 必须成对出现）`)
  if (e < b) throw new Error(`标记块 ${id} 的 END 在 BEGIN 之前`)
  return text.slice(0, b + begin.length) + "\n" + body + "\n" + text.slice(e)
}

/** 取源码里所有 URL 形式的字符串常量（含 `${OTHER}` 拼接），引用递归解析成实际值。 */
function scanUrlConsts() {
  const list = []
  for (const [name, lit] of CTX_LITERALS) {
    if (lit.kind !== "string") continue
    if (!/^(https?:\/\/|\$\{)/.test(lit.value)) continue
    list.push({ name, raw: lit.value })
  }
  for (const c of list) {
    let v = c.raw
    for (let i = 0; i < 6; i++) {
      const next = v.replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (all, k) => {
        const ref = CTX_LITERALS.get(k)
        return ref && ref.kind === "string" ? ref.value : all
      })
      if (next === v) break
      v = next
    }
    c.value = v
  }
  return list
}

/** 语义槽：标签用文档语言写，值一律来自常量。 */
const URL_SLOTS = [
  { label: "对话端点", test: (v) => /lightai\.cloud\.tencent\.com\/assistant\/chat/.test(v) },
  { label: "换 access token", test: (v) => v.includes("OAuthIssueAccessToken") },
  { label: "额度（cookie 链路）", test: (v) => /api\.orcaterm\.cloud\.tencent\.com/.test(v) },
  { label: "额度（OAuth 链路）", test: (v) => /^https?:\/\/orcaterm\.com\b/.test(v) },
]

function renderUpstreamTable() {
  const urls = scanUrlConsts()
  const lines = ["| 项 | 值 | 常量 |", "|---|---|---|"]
  const used = new Set()
  for (const slot of URL_SLOTS) {
    const hit = urls.find((c) => !used.has(c.name) && slot.test(c.value))
    if (!hit) continue
    used.add(hit.name)
    lines.push(`| ${slot.label} | \`${hit.value}\` | \`${hit.name}\` |`)
  }
  if (typeof C.PROVIDER === "string") lines.push(`| provider id | \`${C.PROVIDER}\` | \`PROVIDER\` |`)
  if (typeof C.DEFAULT_MODEL === "string") lines.push(`| 默认模型 | \`${C.DEFAULT_MODEL}\` | \`DEFAULT_MODEL\` |`)
  if (typeof C.MAX_TOKENS_CAP === "number") {
    lines.push(`| 单次输出上限 | \`max_tokens\` 最多 \`${C.MAX_TOKENS_CAP}\`，超出夹紧不发上游 | \`MAX_TOKENS_CAP\` |`)
  }
  if (typeof C.CONTEXT_CHARS_LIMIT === "number") {
    const wan = C.CONTEXT_CHARS_LIMIT / 10000
    const wanText = Number.isInteger(wan) ? `${wan} 万` : `${wan.toFixed(1)} 万`
    lines.push(`| 有效上下文 | \`${C.CONTEXT_CHARS_LIMIT}\` 字符（约 ${wanText}字符），超出丢中间 | \`CONTEXT_CHARS_LIMIT\` |`)
  }
  if (typeof C.MIN_REQUEST_INTERVAL_MS === "number") {
    const perMin = 60000 / C.MIN_REQUEST_INTERVAL_MS
    const perMinText = Number.isInteger(perMin) ? String(perMin) : perMin.toFixed(1)
    lines.push(`| 同账号最小间隔 | \`${C.MIN_REQUEST_INTERVAL_MS}\` ms，即 \`${perMinText}\` 次每分钟每账号 | \`MIN_REQUEST_INTERVAL_MS\` |`)
  }
  for (const c of urls) {
    if (used.has(c.name)) continue
    used.add(c.name)
    lines.push(`| 其他端点 | \`${c.value}\` | \`${c.name}\` |`)
  }
  return lines.join("\n")
}

function renderModelTable() {
  const lines = ["| 上游 model | 展示名 | 思考 | 上下文 | OrcaTerm 参考倍率 |", "|---|---|---|---|---|"]
  for (const s of specs ?? []) {
    lines.push(`| \`${s.id}\` | ${s.name} | ${s.thinking ? "✓" : "—"} | \`${s.context}\` | ${s.rate === undefined ? "未公布" : `×${s.rate}`} |`)
  }
  return lines.join("\n")
}

const BLOCKS = { "model-table": renderModelTable }

// ── ⑥ 文档一致性 ─────────────────────────────────────────────────────

grp("⑥ 文档一致性")

const readmePath = join(ROOT, "README.md")
// ⚠ 换行必须先归一成 LF 再比。渲染块恒为 LF，而 CI 在 Windows runner 上 checkout
//   可能落成 CRLF —— 不归一会「本地绿、CI 红」，而且报错只说"第 N 行不一致"，
//   肉眼看两行一模一样，最容易白耗半天。（首次上 CI 就踩了这条，两个生成块都红。）
let readme = readText(readmePath).replace(/\r\n/g, "\n")

// --write 是唯一的写入路径：源码都抽不出来时拒绝写，免得把 README 刷成空表
if (WRITE) {
  const why = typeof C.MAX_TOKENS_CAP !== "number"
    ? `${CTX_REL} 的常量抽不全`
    : wireIds.length !== 9
      ? "wire id 不是 9 个"
      : specs === null
        ? "modelSpecs() 不可用"
        : ""
  if (why) {
    console.error(`✗ 拒绝写入 README：${why}（先让 src/ 就位，别把文档刷成空表）`)
    process.exit(1)
  }
}

if (readme !== null) {
  // 版本号三处一致：package.json · registry-entry.json · README 抬头。手工同步必然漂移。
  const head = readme.match(/^>\s*`(\d+\.\d+\.\d+[^`]*)`/m)
  if (ok(Boolean(head), "README 抬头写了版本号", undefined, "形如 > `0.1.0` · provider id 固定为 …")) {
    ok(pkg ? head[1] === pkg.version : false, "README 的版本与 package.json 一致",
      `README 是 ${head[1]}，package.json 是 ${pkg?.version ?? "(读不到)"}`)
  }

  if (WRITE) {
    let out = readme
    const changed = []
    for (const [id, render] of Object.entries(BLOCKS)) {
      const before = blockBody(out, id)
      const body = render()
      if (before.error) throw new Error(before.error)
      if (before.body !== body) changed.push(id)
      out = replaceBlock(out, id, body)
    }
    if (out === readme) {
      console.log("  README 已是最新（两个生成块与源码一致）")
    } else {
      writeFileSync(readmePath, out)
      readme = out
      console.log(`  ✓ 已按源码重写 README 的生成块：${changed.join("、")}`)
    }
  } else {
    for (const [id, render] of Object.entries(BLOCKS)) {
      const cur = blockBody(readme, id)
      if (!ok(!cur.error, `README 有生成块 ${id}`, cur.error,
        "从本仓库 README 复制那对 BEGIN/END 注释")) {
        continue
      }
      const want = render()
      let diff = ""
      if (cur.body !== want) {
        const a = cur.body.split("\n")
        const b = want.split("\n")
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
          if (a[i] !== b[i]) {
            diff = `第 ${i + 1} 行不一致\n      现在：${a[i] ?? "(缺行)"}\n      应为：${b[i] ?? "(多行)"}`
            break
          }
        }
      }
      ok(!diff, `README 的 ${id} 与源码一致`, diff, "node scripts/check.mjs --write")
    }
  }

  // 模型表首列必须与源码的 9 个 wire id 逐行一致（手改表格是最常见的漂移形态）
  {
    const cur = blockBody(readme, "model-table")
    if (!cur.error) {
      const ids = [...cur.body.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1])
      ok(wireIds.length === 9 && ids.join("|") === wireIds.join("|"),
        "README 模型表的 9 个 wire id 与源码逐行一致",
        `README：${ids.join(", ") || "(空)"}\n      源码：${wireIds.join(", ") || "(抽不到)"}`,
        "node scripts/check.mjs --write")
    }
  }

  // 免责与凭据面 —— 这三句是「用户读完知道自己在拿什么去换什么」的全部
  const reference = readText(join(ROOT, "docs/REFERENCE.md")) ?? ""
  const documentation = `${readme}\n${reference}`
  const mustSay = [
    { test: /非官方/.test(readme), name: "README 声明了「非官方插件」" },
    { test: /与腾讯云[^\n]{0,20}无关|和腾讯云[^\n]{0,20}无关/.test(readme), name: "README 声明了「与腾讯云无关」" },
    { test: /等同(整个)?腾讯云控制台登录态|等于(整个)?腾讯云控制台登录态/.test(readme),
      name: "README 写明 uin + skey 等同控制台登录态" },
    { test: /__Secure-ot_session/.test(documentation), name: "文档提到新一代凭据 __Secure-ot_session" },
    { test: /OAuthIssueAccessToken/.test(documentation), name: "文档提到换取方式 OAuthIssueAccessToken" },
    { test: /仅\s*OrcaTerm|只有\s*OrcaTerm/.test(documentation), name: "文档写明新链路权限面仅 OrcaTerm" },
    { test: /权限面/.test(documentation) && /有效期/.test(documentation), name: "文档有两代凭据对比表（有效期 / 权限面两列）" },
    { test: /X-OrcaTerm-Action/.test(documentation) && !/X-OrcaTerm-Bridge|X-OrcaTerm-Unsupported-Tools/i.test(`${documentation}\n${readText(join(ROOT, "src/hooks/loader.mjs")) ?? ""}`),
      name: "文档只保留 X-OrcaTerm-Action（工具桥头已删除且不再回归）" },
    { test: /隐私/.test(documentation), name: "文档有隐私说明" },
    { test: /emphasisPrompt/.test(documentation), name: "文档提到 emphasisPrompt 是未公开字段" },
    { test: /action"?\s*:\s*"?review|action:"review"|review/.test(documentation), name: "文档写明上游不执行工具、只发 review" },
    { test: /图片仅部分模型|部分模型支持图片|部分模型.*图片/.test(readme), name: "README 写明图片仅部分模型支持" },
    { test: /协议会变|上游协议会变|接口会变/.test(documentation), name: "文档写明上游协议会变" },
  ]
  for (const item of mustSay) ok(item.test, item.name, "读者看完这条才知道自己在换什么、丢什么")

  const CODES = ["NEED_UIN_AND_SKEY", "VERIFY_SKEY_UIN_FAILED", "429", "10050000"]
  const missingCode = CODES.filter((c) => !documentation.includes(c))
  ok(missingCode.length === 0, "README 错误对照表覆盖四个错误码",
    `缺：${missingCode.join(", ") || "(无)"}`)

  // 环境变量是最容易被漏掉的一类：新增一个开关，README 里没人会想起来补
  {
    const envs = new Set()
    const srcDir = join(ROOT, "src")
    if (existsSync(srcDir)) {
      for (const f of walk(srcDir)) {
        if (!/\.m?js$/.test(f)) continue
        for (const m of (readText(f) ?? "").matchAll(/\bLIGHTHOUSE_[A-Z0-9_]+/g)) envs.add(m[0])
      }
    }
    if (envs.size > 0) {
      const lost = [...envs].filter((name) => !documentation.includes(name))
      ok(lost.length === 0, `${envs.size} 个 LIGHTHOUSE_* 环境变量都在 README 里提到`,
        `缺：${lost.join("、")}`, "在 README「硬限制与节流」里补一句，别让开关只存在于代码里")
    }
  }
} else {
  ok(false, "README.md 存在", "文档是交付面的一半")
}

const changelog = readText(join(ROOT, "CHANGELOG.md"))
if (changelog !== null && pkg?.version) {
  ok(new RegExp(`^##\\s+${pkg.version.replace(/\./g, "\\.")}\\b`, "m").test(changelog),
    `CHANGELOG 有 ${pkg.version} 这一节`, "发版说明从它抽；没有就等于没写更新说明")
}

// 「独立实现」与「未验证」标注：这两条是最容易随时间被读丢的信息，而且丢了不会报错。
//
// 本仓库是独立实现，不引用任何参考仓库代码；README / CHANGELOG 也不得出现
// 「承袭自其他仓库」这类自称 —— 出现 = 交付面描述与实现身份冲突，
// 会误导读者以为协议结论是继承来的。// 现在改成查两件真正影响用户的事：
//   · kimi-k3 的「未验证」标注在不在（两次探测都 fetch failed，不标等于默认承诺可用）
{
  const docs = `${readme ?? ""}\n${changelog ?? ""}`
  ok(!/fork|分叉/.test(docs),
        "README / CHANGELOG 不出现「fork / 分叉」自称（独立实现，不引用参考仓库）",
        "出现 = 交付面描述与实现身份冲突")

  const kimiLines = String(readme ?? "")
    .split("\n")
    .filter((l) => /kimi-k3/i.test(l))
  ok(kimiLines.length > 0 && !kimiLines.some((l) => /未验证|未能确认/.test(l)),
    "提到 kimi-k3 的行不再有「未验证」标注（0.1.1 已复测 3/3 可用）",
    "lighthouse 下两次探测都是 fetch failed，不标注就等于默认承诺它可用")
}

// ── ⑦ registry 条目 ──────────────────────────────────────────────────
//
// 条目是提交给 magpie-community/plugins 的那份 JSON，不属于运行时 ——
// 插件不许把条目写进 magpie 的市场缓存（按包名 merge 会把 registry 条目盖掉）。

grp("⑦ registry 条目")

const regPath = join(ROOT, "registry-entry.json")
const regParsed = existsSync(regPath) ? parseJson(regPath) : { value: null, error: "文件不存在" }
if (ok(!regParsed.error, "registry-entry.json 是合法 JSON", regParsed.error)) {
  const entry = regParsed.value
  ok(pkg ? entry.version === pkg.version : false, "registry 条目的 version 与 package.json 一致",
    `条目是 ${entry.version}，package.json 是 ${pkg?.version ?? "(读不到)"}`)
  ok(pkg ? entry.package === pkg.name : false, "registry 条目的 package 与 package.json 的 name 一致",
    `条目是 ${entry.package}，包名是 ${pkg?.name ?? "(读不到)"}`,
    "不一致会让市场认错包")
  ok(Array.isArray(entry.providers) && entry.providers.includes("lighthouse"),
    "registry 条目的 providers 含 lighthouse", `现在是 ${JSON.stringify(entry.providers)}`)
  ok(isDisplayName(entry.name), "registry 条目的 name 与 package.json 一致（双语或 provider id 短名）",
    `现在是「${entry.name ?? "(无)"}」`)
  ok(Boolean(entry.summary && typeof entry.summary.zh === "string" && typeof entry.summary.en === "string"),
    "registry 条目有中英双语 summary", "市场按语言取值；缺一边等于少一半用户")
}

// ── ⑧ CI 与敏感信息 ──────────────────────────────────────────────────

grp("⑧ CI 与敏感信息")

const ciPath = join(ROOT, ".github/workflows/ci.yml")
const ci = readText(ciPath)
if (ok(ci !== null, "CI 工作流存在", "没有 CI 就没有人替你跑这些断言")) {
  ok(/windows-latest/.test(ci) && /ubuntu-latest/.test(ci),
    "CI 覆盖 windows-latest 与 ubuntu-latest", "只在一边绿 = 另一边没人验证")
  ok(/(?:node-version|node):\s*\[?\s*['"]?22\b/.test(ci), "CI 用 node 22", "package.json 的 engines 只承诺 22 / 24")
  ok(/24\b/.test(ci), "CI 同时覆盖 node 24", "engines 承诺了 22 / 24，CI 必须两个都跑")
  ok(/"node":\s*"\^22/.test(readText(join(ROOT, "package.json")) ?? ""), "engines.node 与 CI 的 22/24 一致", "别让 CI 与 engines 各说一套")
  ok(/scripts\/check\.mjs/.test(ci), "CI 跑 scripts/check.mjs", "自检不进 CI 等于没有")
  ok(/node\s+--test/.test(ci), "CI 跑 node --test", "行为正确性靠它")
}

// 别人会 fork、会 PR。真 token 混进来一次就是一次泄露。
const SUSPECT = [
  [/eyJhbGciOiJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{20,}/, "看起来像真的 JWT"],
  [/[Cc]:[\\/]Users[\\/][A-Za-z0-9._-]+/, "硬编码的本机用户路径"],
]
{
  const hits = []
  for (const target of ["index.mjs", "src", "scripts", "tests", "README.md", "CHANGELOG.md", "registry-entry.json"]) {
    const p = join(ROOT, target)
    if (!existsSync(p)) continue
    const files = statSync(p).isDirectory() ? walk(p) : [p]
    for (const f of files) {
      if (!/\.(m?js|json|md)$/.test(f)) continue
      const text = readText(f) ?? ""
      for (const [re, why] of SUSPECT) {
        const m = text.match(re)
        if (!m) continue
        const hit = m[0]
        if (/fake|example|placeholder|占位|demo|deadbeef|test-jwt/i.test(hit)) continue
        hits.push(`${rel(f)}: ${why}（${hit.slice(0, 44)}）`)
      }
    }
  }
  for (const why of new Set(SUSPECT.map((s) => s[1]))) {
    const mine = hits.filter((h) => h.includes(why))
    ok(mine.length === 0, `敏感信息扫描：没有${why}`, mine.join("\n      "),
      why.includes("路径") ? "换成 join(homedir(), ...)" : "换成占位符")
  }
}

// ── ⑨ 续期凭据（长效 refreshToken）─────────────────────────────────────
//
// 这一组守的是「登录 2 小时就掉」的根因，全是静态断言：
//   · exchange 必须带 client:"desktop"，否则上游只回 accessToken 副本；
//   · 续期必须优先发 {refreshToken}；
//   · refreshToken 与 accessToken 的 jti 必须配套校验；
//   · 不能把 JWT 当 `__Secure-ot_session`（旧 bug：methods 里 `session: r.accessToken`）；
//   · fetch 最外层必须有 catch（Bun 宿主遇到外抛的 promise 拒绝会整体退出）。

grp("⑨ 续期凭据（长效 refreshToken）与宿主存活")

const wechatSrc = readText(join(ROOT, "src/login/wechat.mjs")) ?? ""
const refreshSrc = readText(join(ROOT, "src/hooks/refresh.mjs")) ?? ""
const methodsSrc = readText(join(ROOT, "src/hooks/methods.mjs")) ?? ""
const loaderSrc = readText(join(ROOT, "src/hooks/loader.mjs")) ?? ""
const authSrc = readText(join(ROOT, "src/auth.mjs")) ?? ""

ok(/client:\s*"desktop"/.test(wechatSrc),
  "exchange 请求体带 client:\"desktop\"",
  "少了它上游照样 200，但只回 accessToken 副本当 refreshToken → 2 小时后必 SESSION_EXPIRED")

ok(/export function looksLikeRefreshToken/.test(wechatSrc) &&
    /const REFRESH_TOKEN_RE\s*=/.test(wechatSrc),
  "wechat.mjs 用形状正则识别长效 refreshToken",
  "形状是 <uuid>.<数字>.<43 字符>；按字段名信任会把 JWT 副本当成可续凭据")

ok(/export function refreshTokenFor/.test(wechatSrc) && /\.jti\b/.test(wechatSrc),
  "refreshToken 与 accessToken 做 jti 归属校验",
  "jti 不配套会被上游判 INVALID_REFRESH_TOKEN，等于白续")

ok(/refreshToken\s*=\s*""/.test(wechatSrc) &&
    /const data = rt \? \{ refreshToken: rt \} : \{ accessToken: current \}/.test(wechatSrc),
  "refreshOAuthToken 有 refreshToken 就发 refreshToken，没有才退回 accessToken",
  "只发 accessToken 的续期在过期点之后必失败")

ok(/Error\?\.Code/.test(wechatSrc),
  "换票/续期的错误信息带上 Error.Code",
  "终局判据（SESSION_EXPIRED / INVALID_REFRESH_TOKEN）只在 Code 里")

ok(/export function refreshTokenOf/.test(refreshSrc),
  "refresh.mjs 能从 refresh / metadata.refreshToken 取长效凭据",
  "老账号字段位置不统一，只认一个位置会漏")

ok(/if \(looksLikeRefreshToken\(s\)\) continue/.test(refreshSrc),
  "sessionOf 明确排除 refreshToken 形状",
  "refreshToken 与 ot_session 同形；混用会拿它打 OAuthIssueAccessToken → VERIFY_USER_FAILED")

ok(!/session:\s*r\.accessToken/.test(methodsSrc),
  "methods.mjs 不把 accessToken 当 ot_session 写进凭据",
  "这是 0.2.1 及以前的真实 bug：登录后第一次续期就 VERIFY_USER_FAILED")

ok(/refreshToken:\s*r\.refreshToken/.test(methodsSrc),
  "微信两条链路都把 exchange 返回的 refreshToken 交给 oauthCreds",
  "漏一条 = 那条路的账号 2 小时后掉线")

{
  const minutes = (src, name) => {
    const m = String(src ?? "").match(new RegExp(`${name}\\s*=\\s*(\\d+)\\s*\\*\\s*(60_000|60\\s*\\*\\s*1000)`))
    return m ? Number(m[1]) : NaN
  }
  const lead = minutes(authSrc, "REFRESH_LEAD_MS")
  const guard = minutes(refreshSrc, "REFRESH_LEAD_GUARD_MS")
  ok(lead > 0 && lead <= 90 && guard > lead,
    "续期窗口常量自洽：宿主 refreshLead < refresh.mjs 的新鲜度阈值",
    `lead=${lead} 分钟 / guard=${guard} 分钟；guard 必须更大，否则宿主到点那次续期会被自己短路掉`)
}

ok(/^function debugLog\(/m.test(loaderSrc),
  "loader 的 debugLog 在模块级（不是 handleChat 内部）",
  "写在函数里的话，兜底 catch 自己会 ReferenceError，兜底等于没有")

ok(/const chatFetch = async[\s\S]{0,400}?try \{[\s\S]{0,600}?\} catch \(err\) \{/.test(loaderSrc),
  "chatFetch 有最外层 try/catch",
  "从 fetch 冒出去的 promise 拒绝会让 Bun 插件宿主整体退出（the plugin host quit）")

ok(/upstream_reset/.test(loaderSrc),
  "上游断连被归类成 upstream_reset（502）",
  "RST 是网络层事实，不是凭据失效，绝不能标 signIn: expired")

// ── 输出 ─────────────────────────────────────────────────────────────

const COLOR = !process.env.NO_COLOR && Boolean(process.stdout.isTTY)
const mark = {
  pass: COLOR ? "\x1b[32m✓\x1b[0m" : "✓",
  fail: COLOR ? "\x1b[31m✗\x1b[0m" : "✗",
  warn: COLOR ? "\x1b[33m!\x1b[0m" : "!",
}

console.log(`\n插件交付面检查 · ${ROOT}\n`)
let lastGroup = ""
for (const r of results) {
  if (r.group !== lastGroup) {
    console.log(`  ${r.group}`)
    lastGroup = r.group
  }
  console.log(`    ${mark[r.level]} ${r.name}`)
  if (r.level !== "pass" && r.note) console.log(`        ${r.note}`)
  if (r.level !== "pass" && r.fix) console.log(`        → ${r.fix}`)
}

grp("⑩ 静态探针（发布前必过）")
{
  const manifest = parseJson(join(ROOT, "package.json")).value ?? {}
  const files = Array.isArray(manifest.files) ? manifest.files : []
  ok(
    files.includes("tests") && files.includes("scripts"),
    "files 白名单包含 tests 与 scripts",
    `files：${files.join(", ")}`,
  )

  const srcText = walk(join(ROOT, "src"))
    .map((file) => readText(file) ?? "")
    .join("\n")
  ok(!/\uFFFD/.test(srcText), "src 没有 U+FFFD 乱码", "编码坏了会让源码看起来“正常”但字符串已损坏")

  const responseSrc = readText(join(ROOT, "src/hooks/response.mjs")) ?? ""
  ok(/retry-after/.test(responseSrc), "429 响应包含 Retry-After", "缺了它宿主会反复打同一个号")

  const loaderSrc = readText(join(ROOT, "src/hooks/loader.mjs")) ?? ""
  ok(/retry:\s*0/.test(loaderSrc), "聊天 POST 显式 retry:0", "计费 POST 不允许自动重放")

  const entrySrc = readText(join(ROOT, "index.mjs")) ?? ""
  ok(!/_internal/.test(entrySrc), "生产入口不导出测试钩子", "测试钩子不该出现在插件公开面")

  // 运行时断言：不只查字符串，直接调一次纯函数
  const { failureResponse } = await import("../src/hooks/response.mjs")
  const rate = await failureResponse(JSON.stringify({ code: 429, message: "too many" }))
  ok(
    rate.status === 429 && rate.headers.get("retry-after") === "60",
    "failureResponse 运行时：429 + Retry-After",
    `实际 ${rate.status} / ${rate.headers.get("retry-after")}`,
  )
  const { parseQuota } = await import("../src/hooks/usage.mjs")
  const quota = parseQuota(
    { code: 0, data: [{ agentIds: ["lighthouse"], limitTotal: 0, usedInput: 1, usedOutput: 2 }] },
    "lighthouse",
  )
  ok(quota && quota.used === undefined && quota.limit === undefined, "parseQuota 运行时：limitTotal=0 不输出 used:0")
}

const fails = results.filter((r) => r.level === "fail")
const warns = results.filter((r) => r.level === "warn")
const passes = results.filter((r) => r.level === "pass")
console.log(`\n  通过 ${passes.length} · 警告 ${warns.length} · 失败 ${fails.length}\n`)

// 这个脚本只能查「能查的那部分」。剩下几件事它看不见，漏了照样出事 —— 而且通常不报错。
console.log("  它看不到的：")
console.log("    真上游连通性 —— 只有真凭据打一次才能确认 NEED_UIN_AND_SKEY 没变")
console.log("    429 真实命中 —— 6000ms 间隔是推算值，实测需要打出限流")
    console.log("    客户端 tools 被忽略 —— 要确认宿主仍按 toolcall:false 不发工具")
console.log("    SSE 半包 / \\r 行尾 —— 属于 tests/ 的单元测试，不是这里的事\n")

process.exit(fails.length > 0 ? 1 : 0)
