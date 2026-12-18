// scripts/verify-release.mjs —— 发布/装机七项门
//
// 默认只查本地事实（版本、git、tag、装机副本）；--remote 额外查远端 tag；
// --live 额外跑一次 magpie provider test（会真实请求上游，按需开启）。
//
// 任何一项失败都是 exit 1，避免“check 全绿但发出去的不是这个 commit”。

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const args = new Set(process.argv.slice(2))
const argv = process.argv.slice(2)
const has = (flag) => args.has(flag)
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
const version = String(pkg.version)
const tag = version
const provider = String(pkg?.magpie?.name ?? "lighthouse")

let failed = 0
const ok = (pass, name, detail = "") => {
  console.log(`${pass ? "  ✓" : "  ✗"} ${name}${detail && !pass ? `\n      ${detail}` : ""}`)
  if (!pass) failed += 1
}
const run = (cmd, argv, opts = {}) => {
  try {
    return { ok: true, out: execFileSync(cmd, argv, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim() }
  } catch (err) {
    return { ok: false, out: String(err?.stdout ?? err?.message ?? err).trim() }
  }
}
const skip = (name, why) => console.log(`  - ${name}（跳过：${why}）`)

console.log(`verify-release ${version} (${provider})`)

// 1. package.json 与 registry-entry.json 版本一致
const registryPath = join(ROOT, "registry-entry.json")
if (existsSync(registryPath)) {
  const registry = JSON.parse(readFileSync(registryPath, "utf8"))
  ok(registry.version === version, "registry-entry.json 版本与 package.json 一致", `${registry.version} != ${version}`)
} else {
  skip("registry-entry.json 版本", "文件不存在")
}

// 2. 工作树干净（只允许发布脚本自身产物）
const status = run("git", ["status", "--porcelain"])
if (status.ok) {
  const dirty = status.out.split("\n").filter((line) => line.trim() && !line.includes("verify-release"))
  ok(dirty.length === 0, "工作树干净（没有未提交改动）", dirty.slice(0, 5).join("\n      "))
} else {
  skip("工作树干净", "不是 git 仓库")
}

// 3. HEAD == 本地 tag
const head = run("git", ["rev-parse", "HEAD"])
const localTag = run("git", ["rev-parse", `${tag}^{}`])
if (head.ok && localTag.ok) {
  ok(head.out === localTag.out, `HEAD == tag ${tag}`, `HEAD ${head.out.slice(0, 7)} != tag ${localTag.out.slice(0, 7)}`)
} else {
  skip(`HEAD == tag ${tag}`, "tag 尚未创建或不是 git 仓库")
}

// 4. 远端 tag 指向同一个 commit
if (has("--remote") || has("--live")) {
  const remote = run("git", ["ls-remote", "origin", `refs/tags/${tag}^{}`, `refs/tags/${tag}`])
  let remoteSha = ""
  if (remote.ok && remote.out) {
    const lines = remote.out.split("\n").filter(Boolean)
    const peeled = lines.find((line) => line.endsWith("^{}")) ?? lines[0]
    remoteSha = peeled.split(/\s+/)[0]
  } else {
    // git ls-remote 在某些代理/网络下会 EOF；gh api 走另一条路，仍可核对远端 tag
    const ref = run("gh", ["api", `repos/nircikt/magpie-lighthouse/git/ref/tags/${tag}`, "--jq", ".object.sha"])
    if (ref.ok && /^[0-9a-f]{40}$/.test(ref.out)) {
      const obj = run("gh", ["api", `repos/nircikt/magpie-lighthouse/git/tags/${ref.out}`, "--jq", ".object.sha"])
      remoteSha = obj.ok && /^[0-9a-f]{40}$/.test(obj.out) ? obj.out : ref.out
    }
    if (!remoteSha) {
      ok(false, `远端 tag ${tag} 可读`, remote.out || "git ls-remote / gh api 都失败")
    }
  }
  if (remoteSha) {
    ok(remoteSha === head.out, `远端 tag ${tag} == HEAD`, `remote ${remoteSha.slice(0, 7)} != HEAD ${head.out.slice(0, 7)}`)
  }
} else {
  skip("远端 tag == HEAD", "加 --remote 检查")
}

// 5. 装机副本版本（如果本机装了）
const dirFlag = argv.indexOf("--plugin-dir")
const installDir =
  [
    process.env.MAGPIE_PLUGIN_DIR,
    dirFlag >= 0 ? argv[dirFlag + 1] : "",
    join(ROOT, "node_modules", "magpie-lighthouse"),
    join(process.env.LOCALAPPDATA ?? "", "magpie", "plugins", "node_modules", "magpie-lighthouse"),
    join(homedir(), ".magpie", "plugins", "node_modules", "magpie-lighthouse"),
  ].find((candidate) => candidate && existsSync(join(candidate, "package.json"))) ?? ""
const installedPkgPath = join(installDir, "package.json")
if (installDir && existsSync(installedPkgPath)) {
  const installed = JSON.parse(readFileSync(installedPkgPath, "utf8"))
  ok(installed.version === version, "装机副本版本与发布版本一致", `${installed.version} != ${version}（${installDir}）`)
} else {
  skip("装机副本版本", "未找到安装目录（可用 --plugin-dir 或 MAGPIE_PLUGIN_DIR 指定）")
}

// 5b. npm 打包内容（有 npm 才查）
{
  const pack = run("npm", ["pack", "--dry-run", "--json"])
  const fallback = pack.ok ? null : run("bun", ["pm", "pack", "--dry-run"])
  if (pack.ok) {
    try {
      const entries = JSON.parse(pack.out)
      const names = (entries?.[0]?.files ?? []).map((file) => file.path)
      ok(names.some((name) => name.startsWith("tests/")), "npm pack 包含 tests/", names.slice(0, 8).join(", "))
      ok(names.includes("scripts/verify-release.mjs"), "npm pack 包含 verify-release", "发布门脚本必须随包分发")
    } catch (err) {
      ok(false, "npm pack --json 可解析", String(err?.message ?? err))
    }
  } else if (fallback?.ok) {
    ok(/tests\//.test(fallback.out), "bun pm pack 包含 tests/", fallback.out.slice(-300))
  } else {
    skip("打包内容", "npm / bun 都不可用")
  }
}

// 6. provider 处于 on
const providers = run("magpie", ["providers"])
if (providers.ok) {
  const line = providers.out.split("\n").find((l) => l.trim().startsWith(provider))
  ok(Boolean(line && /signed in|on\b/.test(line)), `magpie providers 里 ${provider} 已开启`, "provider 未开启：magpie provider on " + provider)
} else {
  skip(`provider ${provider} on`, "找不到 magpie CLI")
}

// 7. 真实聊天（显式 --live 才跑，避免发布门烧额度）
if (has("--live")) {
  const test = run("magpie", ["provider", "test", provider], { stdio: ["ignore", "pipe", "pipe"] })
  ok(test.ok && /✓|chat/i.test(test.out), `magpie provider test ${provider}`, test.out.slice(-300))
} else {
  skip(`provider test ${provider}`, "加 --live 运行（会真实请求上游）")
}

console.log(failed === 0 ? "\nverify-release: 通过" : `\nverify-release: 失败 ${failed} 项`)
process.exit(failed === 0 ? 0 : 1)
