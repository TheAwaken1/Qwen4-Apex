const assert = require("node:assert/strict")
const { randomUUID } = require("node:crypto")
const fs = require("node:fs/promises")
const http = require("node:http")
const os = require("node:os")
const path = require("node:path")
const { test } = require("node:test")
const { createApp } = require("./server")

test("chat history persists across server restarts and rejects stale edits", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "qwen4-history-"))
  let server

  async function start() {
    server = await createApp(0, 0, 32768, directory)
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    return `http://127.0.0.1:${server.address().port}`
  }

  async function stop() {
    if (!server) return
    const closed = new Promise(resolve => server.close(resolve))
    server.closeAllConnections()
    await closed
    server = null
  }

  const id = randomUUID()
  const state = {
    transcript: [{ text: "Build a track", items: [{ kind: "doc", name: "track.txt", text: "one lap" }], answer: "A full reply." }],
    messages: [{ role: "assistant", content: "A reply excerpt." }],
    summary: "The track has one lap.",
    systemPrompt: "Keep the lap counter."
  }

  let base
  function request(method = "GET", suffix = `/${id}`, body, headers = {}) {
    return fetch(`${base}/api/chats${suffix}`, {
      method,
      headers: { "X-Qwen4-History": "1", "Content-Type": "application/json", ...headers },
      body: body && JSON.stringify(body)
    })
  }

  try {
    base = await start()
    assert.deepEqual(await (await request("GET", "")).json(), [])
    assert.equal((await request("GET", "", undefined, { "X-Qwen4-History": "" })).status, 403)
    const foreignHost = await new Promise((resolve, reject) => {
      http.get(`${base}/api/chats`, { headers: { Host: "other.example", "X-Qwen4-History": "1" } }, response => {
        response.resume()
        resolve(response.statusCode)
      }).once("error", reject)
    })
    assert.equal(foreignHost, 403)
    assert.equal((await request("PUT", `/${id}`, { revision: 0, state }, { Origin: "https://other.example" })).status, 403)
    assert.equal((await request("PUT", `/${id}`, { revision: 0, state: {} })).status, 400)
    const created = await request("PUT", `/${id}`, { revision: 0, title: "Build a track", state })
    assert.equal(created.status, 200)
    const header = await created.json()
    assert.equal(header.revision, 1)
    await stop()

    base = await start()
    assert.deepEqual(await (await request("GET", "")).json(), [header])
    assert.deepEqual(await (await request()).json(), { ...header, ...state })
    const updates = await Promise.all([
      request("PATCH", `/${id}`, { revision: 1, title: "Race track" }),
      request("PUT", `/${id}`, { revision: 1, state })
    ])
    assert.deepEqual(updates.map(response => response.status).sort(), [200, 409])
    const renamed = await request("PATCH", `/${id}`, { revision: 2, title: "Practice track" })
    assert.equal(renamed.status, 200)
    const saved = await (await request()).json()
    assert.deepEqual(saved, { ...header, ...state, title: "Practice track", revision: 3, updatedAt: saved.updatedAt })
    assert.equal((await request("DELETE", `/${id}`, { revision: 3 })).status, 200)
    assert.equal((await request("PUT", `/${id}`, { revision: 3, state })).status, 404)
    assert.deepEqual(await (await request("GET", "")).json(), [])
  } finally {
    await stop()
    await fs.rm(directory, { recursive: true, force: true })
  }
})
