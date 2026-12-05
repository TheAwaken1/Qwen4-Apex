const path = require("node:path")

const model = "Qwen4-35B-A3B"
const repo = "unsloth/Qwen4-35B-A3B-GGUF"
const revision = "85a51187d937d87d799be9a10fa30732ee31432c"
const build = "b12977"
const defaultContext = 32768
const hermesContext = 65536
const maxContext = 262144
const data = path.join(__dirname, "data")
const models = path.join(data, "models")
const runtime = path.join(data, build)
const modelFiles = [
  "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf",
  "UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf",
  "mmproj-F16.gguf"
]
const modelSizes = [20516282464, 11520258240, 899283200]

const profiles = {
  rtx3060: { name: "RTX 12 GB", cpuMoe: 28, moeCache: 1280 },
  rtx5080: { name: "RTX 16 GB", cpuMoe: 24, moeCache: 2560 },
  rtx24gb: {
    name: "RTX 24 GB", quant: "UD-Q4_K_XL", vramGiB: 24, cpuMoe: 8, moeCache: 0,
    weights: ["UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf", 24719106144],
    expertLayerMiB: 448
  },
  rtx32gb: {
    name: "RTX 32 GB", quant: "UD-Q5_K_XL", vramGiB: 32, cpuMoe: 0, moeCache: 0,
    weights: ["UD-Q5_K_XL/Qwen4-35B-A3B-UD-Q5_K_XL-00001-of-00002.gguf", 27838636640],
    engram: ["UD-Q5_K_XL/Qwen4-35B-A3B-UD-Q5_K_XL-00002-of-00002.gguf", 15360344256],
    expertLayerMiB: 512
  }
}

function resolveProfile(key) {
  if (!key) return profiles.rtx3060
  if (!Object.hasOwn(profiles, key)) throw new Error(`Unknown GPU profile: ${key}`)
  return profiles[key]
}

function fitLargeProfile(profile, gpus, context) {
  const minimumMiB = profile.vramGiB * 1024 - 512
  const freeMiB = Math.max(0, ...gpus.filter(gpu => gpu.total >= minimumMiB).map(gpu => gpu.total - gpu.used))
  if (!freeMiB) {
    throw new Error(`${profile.name} requires an NVIDIA GPU with at least ${profile.vramGiB} GB of VRAM. Choose the Start preset for your GPU.`)
  }
  // Budget for CUDA buffers, the context, and memory used by the display driver.
  const overheadMiB = context === maxContext ? 3584 : context === hermesContext ? 2816 : 2304
  const shortfallMiB = profile.weights[1] / 2 ** 20 + overheadMiB - freeMiB
  const cpuMoe = Math.max(profile.cpuMoe, Math.ceil(shortfallMiB / profile.expertLayerMiB))
  if (cpuMoe > 40) throw new Error(`Free up GPU memory before starting the ${profile.name} profile.`)
  return { ...profile, cpuMoe }
}

function resolveContext(value) {
  if (!value) return defaultContext
  const context = Number(value)
  if (![defaultContext, hermesContext, maxContext].includes(context)) {
    throw new Error(`QWEN4_CONTEXT must be ${defaultContext}, ${hermesContext}, or ${maxContext}.`)
  }
  return context
}

function serverArgs(port, profile = profiles.rtx3060, context = defaultContext, engramPath) {
  // The full context needs the VRAM otherwise reserved for expert caching and drafting.
  const acceleration = context !== maxContext
    ? ["--moe-cache-mib", String(profile.moeCache), "--spec-type", "draft-mtp", "--spec-draft-n-max", "2"]
    : ["--moe-cache-mib", "0", "--spec-type", "none"]
  return [
    "--model", path.join(models, profile.weights?.[0] ?? modelFiles[0]),
    ...(engramPath ? ["--ple", engramPath] : []),
    "--mmproj", path.join(models, modelFiles[2]), "--no-mmproj-offload",
    "--load-mode", "none", "--lazy-mode", "on", "--cache-ram", "2048",
    "-ot", "per_layer_token_embd=CPU",
    "-ngl", "99", "--n-cpu-moe", String(profile.cpuMoe), "--fit", "off",
    "-c", String(context), "-fa", "on", "--jinja",
    ...acceleration,
    "-np", "1", "--cache-type-k", "q4_0", "--cache-type-v", "q4_0",
    "-b", "2048", "-ub", "1024",
    "--temp", "1.0", "--top-p", "0.95", "--top-k", "20", "--min-p", "0.0",
    "--presence-penalty", "0.0", "--repeat-penalty", "1.0", "--reasoning", "on",
    "--alias", model, "--host", "127.0.0.1", "--port", String(port), "--metrics", "--no-webui"
  ]
}

module.exports = { model, repo, revision, build, data, models, runtime, modelFiles, modelSizes, profiles, resolveProfile, fitLargeProfile, resolveContext, serverArgs }
