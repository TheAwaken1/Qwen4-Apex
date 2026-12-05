const fs = require("fs")
const os = require("os")
const path = require("path")
const { randomUUID } = require("node:crypto")

const PROVIDER_KEY = "local-qwen4-apex"

function uniqueExistingDirs(candidates) {
  const seen = new Set()
  const out = []
  for (const dir of candidates) {
    if (!dir) continue
    const resolved = path.resolve(dir)
    const norm = process.platform === "win32" ? resolved.toLowerCase() : resolved
    if (seen.has(norm)) continue
    try {
      if (fs.existsSync(path.join(resolved, "config.yaml"))) {
        seen.add(norm)
        out.push(resolved)
      }
    } catch (_) {}
  }
  return out
}

function readProfileDisplayName(dir, fallback) {
  try {
    const p = path.join(dir, "profile.yaml")
    if (fs.existsSync(p)) {
      const txt = fs.readFileSync(p, "utf8")
      const m = txt.match(/^\s*display_name\s*:\s*(.+?)\s*$/m)
      if (m && m[1]) return m[1].replace(/^["']|["']$/g, "").trim()
    }
  } catch (_) {}
  return fallback
}

function inspectConfig(configPath) {
  const txt = fs.readFileSync(configPath, "utf8")
  const hasProvider = new RegExp(`^  ${PROVIDER_KEY}\\s*:`, "m").test(txt)
  const apiMatch = hasProvider
    ? txt.match(new RegExp(`^  ${PROVIDER_KEY}\\s*:[\\s\\S]*?^    (?:api|base_url)\\s*:\\s*(.+)$`, "m"))
    : null
  const modelMatch = txt.match(/^model\s*:[\s\S]*?^  default\s*:\s*(.+)$/m)
  const providerMatch = txt.match(/^model\s*:[\s\S]*?^  provider\s*:\s*(.+)$/m)
  return {
    connected: hasProvider,
    currentApi: apiMatch ? apiMatch[1].replace(/^["']|["']$/g, "").trim() : null,
    activeModel: modelMatch ? modelMatch[1].replace(/^["']|["']$/g, "").trim() : null,
    activeProvider: providerMatch ? providerMatch[1].replace(/^["']|["']$/g, "").trim() : null
  }
}

function discoverHermes() {
  const home = os.homedir()
  const candidates = []
  if (process.env.HERMES_HOME) candidates.push(process.env.HERMES_HOME)
  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, "hermes"))
    candidates.push(path.join(home, "AppData", "Local", "hermes"))
    candidates.push(path.join(home, ".hermes"))
  } else {
    candidates.push(path.join(home, ".hermes"))
    candidates.push(path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "hermes"))
  }

  const homes = uniqueExistingDirs(candidates)
  const targets = []

  for (const hermesHome of homes) {
    const mainConfig = path.join(hermesHome, "config.yaml")
    const mainName = readProfileDisplayName(hermesHome, "Default")
    targets.push({
      id: mainConfig,
      home: hermesHome,
      profile: "default",
      name: mainName,
      configPath: mainConfig,
      ...inspectConfig(mainConfig)
    })

    const profilesDir = path.join(hermesHome, "profiles")
    try {
      if (fs.existsSync(profilesDir)) {
        for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue
          const pDir = path.join(profilesDir, entry.name)
          const pConfig = path.join(pDir, "config.yaml")
          if (!fs.existsSync(pConfig)) continue
          const pName = readProfileDisplayName(pDir, entry.name)
          targets.push({
            id: pConfig,
            home: hermesHome,
            profile: entry.name,
            name: pName === entry.name ? `Profile: ${entry.name}` : `${pName} (${entry.name})`,
            configPath: pConfig,
            ...inspectConfig(pConfig)
          })
        }
      }
    } catch (_) {}
  }

  return targets
}

function buildProviderYamlLines({ baseUrl, modelId, displayName, contextLength }) {
  const modelLines = Number.isSafeInteger(contextLength) && contextLength > 0
    ? [`      ${JSON.stringify(modelId)}:`, `        context_length: ${contextLength}`]
    : [`      - ${modelId}`]
  return [
    `  ${PROVIDER_KEY}:`,
    `    api: ${baseUrl}`,
    `    default_model: ${modelId}`,
    `    transport: chat_completions`,
    `    name: ${displayName}`,
    `    discover_models: true`,
    `    models:`,
    ...modelLines
  ]
}

function buildYamlSnippet(opts) {
  return ["providers:", ...buildProviderYamlLines(opts)].join("\n")
}

// Find start/end line indices (end exclusive) of a top-level YAML key (0-space indent)
function findTopLevelSection(lines, key) {
  const startRe = new RegExp(`^${key}\\s*:(?:\\s*\\{\\s*\\})?\\s*(?:#.*)?$`)
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i])) {
      let end = i + 1
      while (end < lines.length) {
        const line = lines[end]
        if (line.trim() === "" || /^\s+#/.test(line) || /^\s+/.test(line)) {
          end++
        } else {
          break
        }
      }
      // Trim trailing blank lines from section span
      while (end > i + 1 && lines[end - 1].trim() === "") end--
      return { start: i, end }
    }
  }
  return null
}

// Find start/end line indices (end exclusive) of a 2-space indented key inside [sectionStart+1, sectionEnd)
function findSubSection(lines, sectionStart, sectionEnd, subKey) {
  const subRe = new RegExp(`^  ${subKey}\\s*:`)
  for (let i = sectionStart + 1; i < sectionEnd; i++) {
    if (subRe.test(lines[i])) {
      let end = i + 1
      while (end < sectionEnd) {
        const line = lines[end]
        if (line.trim() === "" || /^    /.test(line)) {
          end++
        } else {
          break
        }
      }
      while (end > i + 1 && lines[end - 1].trim() === "") end--
      return { start: i, end }
    }
  }
  return null
}

function upsertProviderInYaml(content, opts) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n"
  const lines = content.split(/\r?\n/)
  const blockLines = buildProviderYamlLines(opts)
  const sec = findTopLevelSection(lines, "providers")

  if (!sec) {
    if (lines.some(line => /^providers\s*:/.test(line))) {
      throw new Error("Convert the Hermes providers section to a YAML block mapping before connecting.")
    }
    if (lines.length && lines[lines.length - 1].trim() !== "") lines.push("")
    lines.push("providers:", ...blockLines)
  } else {
    // Handle `providers: {}` inline empty mapping
    if (/^providers\s*:\s*\{\s*\}/.test(lines[sec.start])) {
      lines[sec.start] = "providers:"
    }
    const existing = findSubSection(lines, sec.start, sec.end, PROVIDER_KEY)
    if (existing) {
      lines.splice(existing.start, existing.end - existing.start, ...blockLines)
    } else {
      lines.splice(sec.end, 0, ...blockLines)
    }
  }

  if (opts.setAsDefault) {
    const modelSec = findTopLevelSection(lines, "model")
    const setModelField = (field, value) => {
      const mSec = findTopLevelSection(lines, "model")
      if (!mSec) return
      const re = new RegExp(`^  ${field}\\s*:`)
      for (let i = mSec.start + 1; i < mSec.end; i++) {
        if (re.test(lines[i])) {
          lines[i] = `  ${field}: ${value}`
          return
        }
      }
      lines.splice(mSec.end, 0, `  ${field}: ${value}`)
    }
    if (!modelSec) {
      if (lines.some(line => /^model\s*:/.test(line))) {
        throw new Error("Convert the Hermes model section to a YAML block mapping before setting Qwen4 as the default.")
      }
      lines.push(
        "",
        "model:",
        `  default: "${opts.modelId}"`,
        `  provider: "custom:${PROVIDER_KEY}"`,
        `  base_url: "${opts.baseUrl}"`,
        `  api_mode: chat_completions`
      )
    } else {
      if (/^model\s*:\s*\{\s*\}/.test(lines[modelSec.start])) {
        lines[modelSec.start] = "model:"
      }
      setModelField("default", `"${opts.modelId}"`)
      setModelField("provider", `"custom:${PROVIDER_KEY}"`)
      setModelField("base_url", `"${opts.baseUrl}"`)
      setModelField("api_mode", "chat_completions")
    }
    if (Number.isSafeInteger(opts.contextLength)) setModelField("context_length", opts.contextLength)
  }

  return lines.join(eol)
}

function removeProviderFromYaml(content) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n"
  const lines = content.split(/\r?\n/)
  const sec = findTopLevelSection(lines, "providers")
  if (!sec) return { changed: false, content }
  const existing = findSubSection(lines, sec.start, sec.end, PROVIDER_KEY)
  if (!existing) return { changed: false, content }
  lines.splice(existing.start, existing.end - existing.start)
  return { changed: true, content: lines.join(eol) }
}

function backupConfig(configPath) {
  const stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 17)
  const bakPath = `${configPath}.bak-pre-qwen4-apex-${stamp}-${randomUUID().slice(0, 8)}`
  fs.copyFileSync(configPath, bakPath, fs.constants.COPYFILE_EXCL)
  return bakPath
}

function pinPortInEnvironment(envFilePath, port) {
  let content = ""
  if (fs.existsSync(envFilePath)) {
    content = fs.readFileSync(envFilePath, "utf8")
  }
  const eol = content.includes("\r\n") ? "\r\n" : "\n"
  const lines = content ? content.split(/\r?\n/) : []
  let found = false
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*QWEN4_PORT\s*=/.test(lines[i])) {
      lines[i] = `QWEN4_PORT=${port}`
      found = true
      break
    }
  }
  if (!found) {
    lines.push(`QWEN4_PORT=${port}`)
  }
  fs.writeFileSync(envFilePath, lines.join(eol), "utf8")
}

function connectHermes({ configPaths, baseUrl, modelId, displayName, contextLength, setAsDefault, pinPort, port, envFilePath }) {
  if (Number.isSafeInteger(contextLength) && contextLength < 64000) {
    throw new Error("Hermes requires at least 64,000 context tokens. Set QWEN4_CONTEXT=65536 in Pinokio and restart Qwen4 before connecting.")
  }
  const allowed = new Set(discoverHermes().map((t) => path.resolve(t.configPath)))
  const results = []
  for (const rawPath of configPaths || []) {
    const resolved = path.resolve(rawPath)
    if (!allowed.has(resolved)) {
      throw new Error(`Refused to edit unrecognized config path: ${rawPath}`)
    }
    const backup = backupConfig(resolved)
    const before = fs.readFileSync(resolved, "utf8")
    const after = upsertProviderInYaml(before, {
      baseUrl,
      modelId: modelId || "Qwen4-35B-A3B",
      displayName: displayName || "Qwen4-35B-A3B (Local)",
      contextLength,
      setAsDefault: Boolean(setAsDefault)
    })
    fs.writeFileSync(resolved, after, "utf8")
    results.push({ configPath: resolved, backup })
  }
  if (pinPort && port && envFilePath) {
    pinPortInEnvironment(envFilePath, port)
  }
  return { updated: results, pinnedPort: pinPort ? port : null }
}

function disconnectHermes({ configPaths }) {
  const profiles = new Map(discoverHermes().map(target => [path.resolve(target.configPath), target]))
  const targets = (configPaths || []).map(rawPath => {
    const target = profiles.get(path.resolve(rawPath))
    if (!target) {
      throw new Error(`Refused to edit unrecognized config path: ${rawPath}`)
    }
    if (target.connected && [PROVIDER_KEY, `custom:${PROVIDER_KEY}`].includes(target.activeProvider)) {
      throw new Error(`Switch the default model in Hermes profile "${target.name}" before disconnecting Qwen4.`)
    }
    return target
  })
  const results = []
  for (const { configPath: resolved } of targets) {
    const before = fs.readFileSync(resolved, "utf8")
    const { changed, content } = removeProviderFromYaml(before)
    if (changed) {
      const backup = backupConfig(resolved)
      fs.writeFileSync(resolved, content, "utf8")
      results.push({ configPath: resolved, backup, removed: true })
    } else {
      results.push({ configPath: resolved, removed: false })
    }
  }
  return { results }
}

module.exports = {
  PROVIDER_KEY,
  discoverHermes,
  buildYamlSnippet,
  connectHermes,
  disconnectHermes
}
