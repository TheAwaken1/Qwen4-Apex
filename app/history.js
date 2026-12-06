const { randomUUID } = require("node:crypto")
const fs = require("node:fs/promises")
const path = require("node:path")

const maxChatBytes = 128 * 1024 * 1024
const chatId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

function historyError(status, message) {
  return Object.assign(new Error(message), { status })
}

function createHistory(directory) {
  let queue = Promise.resolve()

  function fileFor(id) {
    if (!chatId.test(id)) throw historyError(404, "Chat not found.")
    return path.join(directory, `${id}.json`)
  }

  async function read(id) {
    try {
      const raw = await fs.readFile(fileFor(id), "utf8")
      const end = raw.indexOf("\n")
      return { ...JSON.parse(raw.slice(0, end)), ...JSON.parse(raw.slice(end + 1)) }
    } catch (error) {
      if (error.code === "ENOENT") return null
      throw error
    }
  }

  async function readHeader(id) {
    const handle = await fs.open(fileFor(id), "r").catch(error => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (!handle) return null
    try {
      const buffer = Buffer.alloc(1024)
      const { bytesRead } = await handle.read(buffer)
      const end = buffer.subarray(0, bytesRead).indexOf(10)
      if (end < 0) throw new Error("Missing chat header.")
      return JSON.parse(buffer.toString("utf8", 0, end))
    } finally {
      await handle.close()
    }
  }

  async function list() {
    const files = await fs.readdir(directory).catch(error => {
      if (error.code === "ENOENT") return []
      throw error
    })
    const chats = []
    for (const file of files) {
      if (!file.endsWith(".json") || !chatId.test(file.slice(0, -5))) continue
      const header = await readHeader(file.slice(0, -5))
      if (header) chats.push(header)
    }
    return chats.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  function change(id, method, input) {
    const operation = queue.then(async () => {
      const file = fileFor(id)
      const previous = method === "PATCH" ? await read(id) : await readHeader(id)
      if (!previous && (method !== "PUT" || input.revision !== 0)) {
        throw historyError(404, "This chat was deleted or is unavailable.")
      }
      const revision = previous?.revision ?? 0
      if (input.revision !== revision) {
        throw historyError(409, "This chat changed in another tab. Reopen it from History before making more changes.")
      }
      if (method === "DELETE") {
        await fs.unlink(file)
        return { id }
      }

      const { transcript, messages, summary, systemPrompt } = (method === "PATCH" ? previous : input.state) || {}
      if (!Array.isArray(transcript) || !Array.isArray(messages) || typeof summary !== "string" || typeof systemPrompt !== "string") {
        throw historyError(400, "Invalid chat state.")
      }
      const title = typeof input.title === "string" ? input.title.trim().replace(/\s+/g, " ").slice(0, 100) : ""
      if (method === "PATCH" && !title) throw historyError(400, "Enter a chat name.")
      const header = {
        id, revision: revision + 1, title: method === "PATCH" ? title : previous?.title || title || "Untitled chat",
        updatedAt: method === "PATCH" ? previous.updatedAt : Date.now()
      }
      const raw = `${JSON.stringify(header)}\n${JSON.stringify({ transcript, messages, summary, systemPrompt })}`
      if (Buffer.byteLength(raw) > maxChatBytes) throw historyError(413, "This chat is too large to save. Start a new chat to keep saving messages.")
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      const temporary = path.join(directory, `${randomUUID()}.tmp`)
      try {
        await fs.writeFile(temporary, raw, { flag: "wx", mode: 0o600 })
        await fs.rename(temporary, file)
      } finally {
        await fs.rm(temporary, { force: true })
      }
      return header
    })
    queue = operation.catch(() => {})
    return operation
  }

  return { read, list, change }
}

module.exports = { chatId, createHistory, maxChatBytes }
