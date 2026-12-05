const { spawn } = require("node:child_process")
const { createHash } = require("node:crypto")
const { createReadStream } = require("node:fs")
const fs = require("node:fs/promises")
const path = require("node:path")
const { build, data, models, runtime, repo, revision, modelFiles, modelSizes } = require("./profile")

const windows = process.platform === "win32"
const engineName = windows ? "llama-server.exe" : "llama-server"
const archiveSuffix = windows ? "win-cuda-13.5-x64.zip" : "ubuntu-cuda-13.5-x64.tar.gz"
const archives = [
  [`llama-${build}-bin-${archiveSuffix}`, windows
    ? "9498ee96fc0f1864422d0d9cc82edb0d5e604e3dc1b4dc80560d356a5d623a6e"
    : "2681e4e0c6ce86cd6ff90130b830a8afbeeb8da66ecb31003c22fd9b3e12b043"],
  [windows ? `cudart-llama-bin-${archiveSuffix}` : `cudart-llama-${build}-bin-${archiveSuffix}`, windows
    ? "c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba"
    : "3be25df1d65371c4d7bba014ed12b8c4f2fcc557c3df2202b781503b6b876ba2"]
]

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", windowsHide: true, ...options })
    child.once("error", reject)
    child.once("exit", (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} exited with ${signal || code}`))
    })
  })
}

async function sha256(file) {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest("hex")
}

async function runtimeEnvironment(directory) {
  const files = await fs.readdir(directory, { recursive: true, withFileTypes: true })
  const engine = files.find(file => file.isFile() && file.name === engineName)
  if (!engine) throw new Error("llama-server was missing from the runtime archive.")
  const cwd = engine.parentPath
  const libraryFolders = new Set([cwd])
  for (const file of files) {
    if (/\.dll$|\.so(?:\.|$)/i.test(file.name)) libraryFolders.add(file.parentPath)
  }
  const libraryKey = windows ? Object.keys(process.env).find(key => /^path$/i.test(key)) || "Path" : "LD_LIBRARY_PATH"
  const env = {
    ...process.env,
    [libraryKey]: [...libraryFolders, process.env[libraryKey]].filter(Boolean).join(path.delimiter)
  }
  return { executable: path.join(cwd, engineName), cwd, env }
}

async function installRuntime() {
  const staging = await fs.mkdtemp(path.join(data, "runtime-"))
  try {
    for (const [name, digest] of archives) {
      const archive = path.join(staging, name)
      console.log(`Downloading ${name}`)
      await run("curl", ["--fail", "--location", "--retry", "3", "--output", archive,
        `https://github.com/ggml-org/llama.cpp/releases/download/${build}/${name}`])
      if (await sha256(archive) !== digest) throw new Error(`Checksum mismatch for ${name}`)
      if (windows) {
        await run("powershell.exe", [
          "-NoProfile", "-NonInteractive", "-Command",
          "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Expand-Archive -LiteralPath $env:QWEN4_ARCHIVE -DestinationPath . -Force"
        ], { cwd: staging, env: { ...process.env, QWEN4_ARCHIVE: name } })
      } else {
        await run("tar", ["-xf", name], { cwd: staging })
      }
      await fs.unlink(archive)
    }
    const { executable, cwd, env } = await runtimeEnvironment(staging)
    await run(executable, ["--version"], { cwd, env })
    await fs.rm(runtime, { recursive: true, force: true })
    await fs.rename(staging, runtime)
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

async function installPdf() {
  const pythonEnv = path.join(data, "pdf-python")
  const python = path.join(pythonEnv, windows ? "Scripts/python.exe" : "bin/python")
  const basePython = process.env.CONDA_PREFIX
    ? path.join(process.env.CONDA_PREFIX, windows ? "python.exe" : "bin/python")
    : "python"
  const options = {
    env: { ...process.env, UV_PYTHON_PREFERENCE: "only-system", UV_CACHE_DIR: path.join(data, "uv-cache") }
  }
  await fs.access(python).catch(() => run("uv", ["venv", "--python", basePython, pythonEnv], options))
  await run("uv", ["pip", "install", "--python", python, "pypdf==7.2.0"], options)
}

async function verifyGguf(file, size) {
  const handle = await fs.open(file)
  try {
    const header = Buffer.alloc(4)
    await handle.read(header)
    if ((await handle.stat()).size !== size || header.toString() !== "GGUF") {
      throw new Error(`Invalid or incomplete GGUF file: ${file}`)
    }
  } finally {
    await handle.close()
  }
}

async function installModels(files = modelFiles.map((file, index) => [file, modelSizes[index]])) {
  const missing = []
  for (const entry of files) {
    const [file, size] = entry
    try {
      await verifyGguf(path.join(models, file), size)
    } catch {
      missing.push(entry)
    }
  }
  if (!missing.length) return
  await run(windows ? "hf.exe" : "hf", [
    "download", repo, ...missing.map(([file]) => file), "--revision", revision, "--local-dir", models
  ])
  for (const [file, size] of missing) await verifyGguf(path.join(models, file), size)
}

async function install() {
  if ((!windows && process.platform !== "linux") || process.arch !== "x64") {
    throw new Error("This CUDA profile requires x64 Windows or Linux.")
  }
  await fs.mkdir(data, { recursive: true })
  await fs.rm(path.join(data, "installed"), { force: true })
  const steps = await Promise.allSettled([
    fs.access(runtime).then(() => runtimeEnvironment(runtime)).then(({ executable, cwd, env }) =>
      run(executable, ["--version"], { cwd, env })
    ).catch(installRuntime),
    installModels(),
    installPdf()
  ])
  const failures = steps.filter(step => step.status === "rejected")
  if (failures.length) throw new Error(failures.map(step => step.reason.message).join("; "))
  await fs.writeFile(path.join(data, "installed"), `${build}\n${revision}\n`)
}

if (require.main === module) {
  install().catch(error => {
    console.error(`Error: ${error.message}`)
    process.exitCode = 1
  })
}

module.exports = { runtimeEnvironment, installPdf, installModels, verifyGguf }
