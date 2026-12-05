const { spawnSync } = require("node:child_process")
const { existsSync } = require("node:fs")
const path = require("node:path")

const root = path.resolve(__dirname, "..")
const options = { cwd: root, encoding: "utf8" }
const tracking = existsSync(path.join(root, ".git"))
  ? spawnSync("git", ["rev-parse", "--abbrev-ref", "@{upstream}"], options)
  : null
if (tracking?.status === 0) {
  const pull = spawnSync("git", ["pull", "--ff-only"], { ...options, stdio: "inherit" })
  if (pull.status !== 0) {
    console.error("Error: Could not update the launcher from its configured upstream.")
    process.exitCode = pull.status || 1
  }
} else {
  console.log("No Git upstream configured. Checking the local runtime and model files.")
}
