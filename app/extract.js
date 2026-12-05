const { execFileSync } = require("child_process")
const fs = require("fs")
const os = require("os")
const path = require("path")
const zlib = require("zlib")

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
}

function readZipEntry(buf, targetName) {
  // Scan End of Central Directory record
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd === -1) return null
  const cdOffset = buf.readUInt32LE(eocd + 16)
  const cdEntries = buf.readUInt16LE(eocd + 10)
  let pos = cdOffset
  for (let n = 0; n < cdEntries; n++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) break
    const method = buf.readUInt16LE(pos + 10)
    const compSize = buf.readUInt32LE(pos + 20)
    const nameLen = buf.readUInt16LE(pos + 28)
    const extraLen = buf.readUInt16LE(pos + 30)
    const commentLen = buf.readUInt16LE(pos + 32)
    const localHeaderOffset = buf.readUInt32LE(pos + 42)
    const name = buf.slice(pos + 46, pos + 46 + nameLen).toString("utf8")
    pos += 46 + nameLen + extraLen + commentLen
    if (name === targetName) {
      const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26)
      const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen
      const compData = buf.slice(dataStart, dataStart + compSize)
      if (method === 0) return compData
      if (method === 8) return zlib.inflateRawSync(compData, { maxOutputLength: 32 * 1024 * 1024 })
      return null
    }
  }
  return null
}

function extractDocx(buf) {
  const xmlBuf = readZipEntry(buf, "word/document.xml")
  if (!xmlBuf) {
    throw new Error("Could not find word/document.xml inside DOCX archive.")
  }
  const xml = xmlBuf.toString("utf8")
  const text = decodeXmlEntities(
    xml
      .replace(/<w:tab\b[^>]*\/>/g, "\t")
      .replace(/<w:br\b[^>]*\/>/g, "\n")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<\/w:tr>/g, "\n")
      .replace(/<\/w:tc>/g, "\t")
      .replace(/<[^>]+>/g, "")
  )
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  return { text, method: "docx-xml" }
}

function extractPdfViaTools(buf) {
  const tmpFile = path.join(os.tmpdir(), `qwen4-apex-pdf-${Date.now()}-${Math.random().toString(16).slice(2)}.pdf`)
  try {
    fs.writeFileSync(tmpFile, buf)
    // 1. Try pdftotext if installed
    try {
      const out = execFileSync("pdftotext", ["-layout", tmpFile, "-"], {
        encoding: "utf8",
        timeout: 20000,
        maxBuffer: 25 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim()
      if (out) return { text: out, method: "pdftotext" }
    } catch (_) {}

    // 2. Try Python pypdf / PyPDF2 / pymupdf (fitz)
    const pyScript = [
      "import sys",
      "p = sys.argv[1]",
      "try:",
      "    import fitz",
      "    doc = fitz.open(p)",
      "    print('\\n\\n'.join(page.get_text() for page in doc))",
      "    sys.exit(0)",
      "except Exception: pass",
      "for mod in ('pypdf', 'PyPDF2'):",
      "    try:",
      "        m = __import__(mod)",
      "        r = m.PdfReader(p)",
      "        print('\\n\\n'.join((pg.extract_text() or '') for pg in r.pages))",
      "        sys.exit(0)",
      "    except Exception: pass",
      "sys.exit(2)"
    ].join("\n")

    const installedPython = path.join(__dirname, "data", "pdf-python",
      process.platform === "win32" ? "Scripts/python.exe" : "bin/python")
    for (const py of [installedPython, "python", "python3"]) {
      try {
        const out = execFileSync(py, ["-c", pyScript, tmpFile], {
          encoding: "utf8",
          env: { ...process.env, PYTHONIOENCODING: "utf-8" },
          timeout: 20000,
          maxBuffer: 25 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"]
        }).trim()
        if (out) return { text: out, method: "python-pdf" }
      } catch (_) {}
    }
  } finally {
    try { fs.unlinkSync(tmpFile) } catch (_) {}
  }
  return null
}

function decodePdfLiteral(raw) {
  let out = ""
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === "\\" && i + 1 < raw.length) {
      const nxt = raw[++i]
      if (nxt === "n") out += "\n"
      else if (nxt === "r") out += "\r"
      else if (nxt === "t") out += "\t"
      else if (nxt === "b") out += "\b"
      else if (nxt === "f") out += "\f"
      else if (/[0-7]/.test(nxt)) {
        let oct = nxt
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i]
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i]
        out += String.fromCharCode(parseInt(oct, 8))
      } else {
        out += nxt
      }
    } else {
      out += ch
    }
  }
  return out
}

function extractTextFromPdfStream(streamStr) {
  const parts = []
  const btBlocks = streamStr.match(/BT[\s\S]*?ET/g) || []
  for (const block of btBlocks) {
    const lineParts = []
    const regex = /\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:\\.|[^\]])*)\]\s*TJ/g
    let m
    while ((m = regex.exec(block)) !== null) {
      if (m[1] !== undefined) {
        lineParts.push(decodePdfLiteral(m[1]))
      } else if (m[2] !== undefined) {
        const inner = m[2].match(/\(((?:\\.|[^\\()])*)\)/g) || []
        lineParts.push(inner.map((s) => decodePdfLiteral(s.slice(1, -1))).join(""))
      }
    }
    const joined = lineParts.join(" ").replace(/\s+/g, " ").trim()
    if (joined) parts.push(joined)
  }
  return parts.join("\n")
}

function extractPdfFallback(buf) {
  const latin = buf.toString("latin1")
  const chunks = []
  let idx = 0
  while (true) {
    const start = latin.indexOf("stream", idx)
    if (start === -1) break
    let dataStart = start + 6
    if (latin[dataStart] === "\r" && latin[dataStart + 1] === "\n") dataStart += 2
    else if (latin[dataStart] === "\n" || latin[dataStart] === "\r") dataStart += 1
    const end = latin.indexOf("endstream", dataStart)
    if (end === -1) break
    idx = end + 9
    const rawSlice = buf.slice(dataStart, end)
    let text = ""
    try {
      const inflated = zlib.inflateSync(rawSlice, { maxOutputLength: 25 * 1024 * 1024 })
      text = extractTextFromPdfStream(inflated.toString("latin1"))
    } catch (_) {
      text = extractTextFromPdfStream(rawSlice.toString("latin1"))
    }
    if (text) chunks.push(text)
  }
  const combined = chunks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim()
  return { text: combined, method: "builtin-pdf" }
}

function extractDocument(filename, base64Data) {
  const ext = path.extname(filename || "").toLowerCase()
  const buf = Buffer.from(base64Data, "base64")
  if (ext === ".docx") {
    return extractDocx(buf)
  }
  if (ext === ".pdf") {
    const toolResult = extractPdfViaTools(buf)
    if (toolResult && toolResult.text) return toolResult
    const fallback = extractPdfFallback(buf)
    if (fallback.text) return fallback
    throw new Error("No selectable text found in this PDF (it may be scanned images). In Vision mode you can attach screenshots/images of pages instead.")
  }
  // Plain text / code / markdown / JSON / CSV / XML / HTML
  return { text: buf.toString("utf8"), method: "utf8" }
}

module.exports = { extractDocument }
