const { spawn, execFile } = require("node:child_process")
const fs = require("node:fs/promises")
const http = require("node:http")
const path = require("node:path")
const readline = require("node:readline")
const { setTimeout: delay } = require("node:timers/promises")
const { promisify } = require("node:util")
const { extractDocument } = require("./extract")
const { chatId, createHistory, maxChatBytes } = require("./history")
const { discoverHermes, buildYamlSnippet, connectHermes, disconnectHermes } = require("./hermes")
const { model, data, models, modelFiles, runtime, resolveProfile, fitLargeProfile, resolveContext, serverArgs } = require("./profile")
const { runtimeEnvironment, installModels, verifyGguf } = require("./setup")

const host = "127.0.0.1"
const envFilePath = path.resolve(__dirname, "../ENVIRONMENT")
const exec = promisify(execFile)

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, host, () => {
      server.removeListener("error", reject)
      resolve(server.address().port)
    })
  })
}

async function freePort(exclude) {
  const reservation = http.createServer()
  const port = await listen(reservation, 0)
  await new Promise(resolve => reservation.close(resolve))
  return port === exclude ? freePort(exclude) : port
}

function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
  res.end(JSON.stringify(value))
}

async function readJson(req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error("The request exceeds the upload limit.")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

async function gpuInfo() {
  try {
    const { stdout } = await exec("nvidia-smi", [
      "--query-gpu=name,memory.used,memory.total,utilization.gpu,temperature.gpu",
      "--format=csv,noheader,nounits"
    ], { windowsHide: true, timeout: 2500 })
    return stdout.trim().split(/\r?\n/).filter(Boolean).map(line => {
      const [name, used, total, load, temperature] = line.split(",").map(value => value.trim())
      return { name, used: Number(used), total: Number(total), load: Number(load), temperature: Number(temperature) }
    })
  } catch {
    return []
  }
}

function proxy(req, res, backendPort) {
  const headers = { ...req.headers, host: `${host}:${backendPort}` }
  delete headers.origin
  delete headers.referer
  const upstream = http.request({
    hostname: host,
    port: backendPort,
    path: req.url,
    method: req.method,
    headers
  }, response => {
    res.writeHead(response.statusCode, response.headers)
    res.flushHeaders()
    response.on("error", () => res.destroy())
    response.pipe(res)
  })
  upstream.on("error", error => {
    if (res.destroyed) return
    if (res.headersSent) res.destroy()
    else json(res, 502, { error: { message: `llama-server unavailable: ${error.message}` } })
  })
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy()
  })
  req.on("error", () => upstream.destroy())
  req.pipe(upstream)
}

async function createApp(backendPort, pinnedPort = 0, context = resolveContext(), historyPath = path.join(__dirname, "chat-history")) {
  const startedAt = Date.now()
  const history = createHistory(historyPath)
  const [chat, dashboard] = await Promise.all([
    fs.readFile(path.join(__dirname, "chat.html")),
    fs.readFile(path.join(__dirname, "dashboard.html"))
  ])
  const backend = `http://${host}:${backendPort}`
  let gpuSample
  let gpuSampleTime = 0
  function readGpu() {
    if (Date.now() - gpuSampleTime > 2500) {
      gpuSampleTime = Date.now()
      gpuSample = gpuInfo()
    }
    return gpuSample
  }

  return http.createServer(async (req, res) => {
    const route = req.url.split("?")[0]
    try {
      if (req.method === "POST") {
        const origin = req.headers.origin
        if (origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`].includes(origin)) {
          return json(res, 403, { error: "This action requires the Qwen4 app origin." })
        }
      }
      if (req.method === "GET" && ["/", "/chat", "/dashboard"].includes(route)) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
        return res.end(route === "/dashboard" ? dashboard : chat)
      }
      if (req.method === "GET" && route === "/api/status") {
        const [health, gpu] = await Promise.all([
          fetch(`${backend}/health`, { signal: AbortSignal.timeout(3000) }).catch(() => null),
          readGpu()
        ])
        await health?.body?.cancel().catch(() => {})
        return json(res, 200, { ready: health?.ok === true, model, context, startedAt, vision: true, gpu })
      }
      if (route === "/api/chats" || route.startsWith("/api/chats/")) {
        const authority = req.headers.host || ""
        const hostname = authority.replace(/:\d+$/, "")
        const origin = req.headers.origin
        if (!/^(?:127\.0\.0\.1|localhost|\[::1\]|\d+\.localhost)$/i.test(hostname) ||
            req.headers["x-qwen4-history"] !== "1" ||
            (origin && ![`http://${authority}`, `https://${authority}`].includes(origin))) {
          return json(res, 403, { error: "Open Chat history on the local Apex page." })
        }
        if (req.method === "GET" && route === "/api/chats") return json(res, 200, await history.list())
        const id = route.slice("/api/chats/".length)
        if (!chatId.test(id)) return json(res, 404, { error: "Chat not found." })
        if (req.method === "GET") {
          const chat = await history.read(id)
          return chat ? json(res, 200, chat) : json(res, 404, { error: "Chat not found." })
        }
        if (["PUT", "PATCH", "DELETE"].includes(req.method)) {
          const limit = req.method === "PUT" ? maxChatBytes : 4096
          if (Number(req.headers["content-length"]) > limit) {
            return json(res, 413, { error: "This chat is too large to save. Start a new chat to keep saving messages." })
          }
          const body = await readJson(req, limit)
          if (!body || !Number.isSafeInteger(body.revision) || body.revision < 0) {
            return json(res, 400, { error: "Invalid chat revision." })
          }
          return json(res, 200, await history.change(id, req.method, body))
        }
      }
      if (req.method === "POST" && route === "/api/extract") {
        const { filename, base64 } = await readJson(req, 30 * 1024 * 1024)
        if (typeof filename !== "string" || typeof base64 !== "string" || !base64) {
          return json(res, 400, { error: "Missing filename or attachment data." })
        }
        return json(res, 200, await extractDocument(filename, base64))
      }
      if (route.startsWith("/api/hermes/")) {
        const port = req.socket.localPort
        const baseUrl = `http://${host}:${port}/v1`
        const provider = { baseUrl, modelId: model, displayName: "Qwen4-35B-A3B (Local)", contextLength: context }
        if (req.method === "GET" && route === "/api/hermes/status") {
          return json(res, 200, {
            port, pinnedPort: pinnedPort || null, baseUrl,
            targets: discoverHermes(),
            snippet: buildYamlSnippet(provider)
          })
        }
        if (req.method === "POST" && ["/api/hermes/connect", "/api/hermes/disconnect"].includes(route)) {
          if (!req.headers.origin) return json(res, 403, { error: "Open the Hermes panel in the chat UI." })
          const { configPaths, setAsDefault, pinPort } = await readJson(req, 1024 * 1024)
          if (!Array.isArray(configPaths) || !configPaths.every(value => typeof value === "string")) {
            return json(res, 400, { error: "Select at least one Hermes profile." })
          }
          const changes = route.endsWith("/connect")
            ? connectHermes({ ...provider, configPaths, setAsDefault, pinPort, port, envFilePath })
            : disconnectHermes({ configPaths })
          if (changes.pinnedPort) pinnedPort = changes.pinnedPort
          return json(res, 200, { ok: true, baseUrl, ...changes, targets: discoverHermes() })
        }
      }
      if (route.startsWith("/v1/") || ["/health", "/metrics", "/props", "/slots"].includes(route)) {
        return proxy(req, res, backendPort)
      }
      return json(res, 404, { error: "Route not found." })
    } catch (error) {
      if (!res.destroyed) return json(res, error.status || 422, { error: error.message })
    }
  })
}

async function main() {
  await fs.access(path.join(data, "installed"))
  const configuredPort = Number(process.env.QWEN4_PORT || 0)
  const context = resolveContext(process.env.QWEN4_CONTEXT)
  const profileArg = process.argv.indexOf("--profile")
  const requestedProfile = resolveProfile(profileArg >= 0 ? process.argv[profileArg + 1] : undefined)
  let profile = requestedProfile
  const engramVariable = profile.engram ? "QWEN4_ENGRAM_Q5_PATH" : "QWEN4_ENGRAM_PATH"
  let engramPath = process.env[engramVariable]
  if (engramPath && (!path.isAbsolute(engramPath) || engramPath.includes(","))) {
    throw new Error(`${engramVariable} must be an absolute file path without commas.`)
  }
  if (engramPath && !(await fs.stat(engramPath).catch(() => null))?.isFile()) {
    throw new Error(`Engram shard not found at ${engramPath}. Check ${engramVariable}.`)
  }
  if (profile.weights) {
    fitLargeProfile(profile, await gpuInfo(), context)
    const files = [profile.weights]
    if (profile.engram) {
      if (engramPath) await verifyGguf(engramPath, profile.engram[1])
      else files.push(profile.engram)
    } else {
      engramPath ||= path.join(models, modelFiles[1])
    }
    console.log(`Checking the ${profile.quant} weights for ${profile.name}. First launch may download model files.`)
    await installModels(files)
    profile = fitLargeProfile(requestedProfile, await gpuInfo(), context)
  }
  const portArg = process.argv.indexOf("--port")
  const requestedPort = configuredPort || (portArg >= 0 ? Number(process.argv[portArg + 1]) : 0)
  const backendPort = await freePort(requestedPort)
  const server = await createApp(backendPort, configuredPort, context)
  const port = await listen(server, requestedPort)
  try {
    const { executable, cwd, env } = await runtimeEnvironment(runtime)
    console.log(`Loading ${model} with the ${profile.name} profile at ${context} tokens of context. Startup can take several minutes.`)
    if (profile.quant) console.log(`Using ${profile.quant} with ${profile.cpuMoe} MoE layers on the CPU.`)
    if (engramPath) console.log(`Reading the Engram shard from ${engramPath}`)
    const child = spawn(executable, serverArgs(backendPort, profile, context, engramPath), {
      cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"]
    })
    let exited
    child.once("error", error => { exited = error.message })
    child.once("exit", (code, signal) => { exited = `llama-server exited (${signal || code})` })
    for (const stream of [child.stdout, child.stderr]) {
      readline.createInterface({ input: stream }).on("line", line => {
        console.log(line.replaceAll("http://", "http[:]//"))
      })
    }
    let stopping = false
    let ready = false
    const stop = () => {
      stopping = true
      child.kill()
      server.close()
      server.closeAllConnections()
    }
    process.once("SIGINT", stop)
    process.once("SIGTERM", stop)
    child.once("exit", () => {
      server.close()
      server.closeAllConnections()
      if (ready && !stopping) {
        console.error(`Error: ${exited}`)
        process.exitCode = 1
      }
    })
    for (let attempt = 0; attempt < 900 && !exited; attempt++) {
      const health = await fetch(`http://${host}:${backendPort}/health`, {
        signal: AbortSignal.timeout(2500)
      }).catch(() => null)
      ready = health?.ok === true
      await health?.body?.cancel()
      if (ready) break
      await delay(1000)
    }
    if (!ready) {
      stop()
      throw new Error(exited || "llama-server did not become ready within the startup window.")
    }
    console.log(`Web UI ready at http://${host}:${port}`)
  } catch (error) {
    server.close()
    throw error
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(`Error: ${error.message}`)
    process.exitCode = 1
  })
}

module.exports = { createApp }
