/*
 * Local development server with SPA fallback.
 * Serves real files first; unknown paths get index.html (same idea as Vercel).
 * Does not affect production. Physical files such as preview.html still win.
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createRedirectStore, handleRedirectRequest } from './lib/cms-redirects.cjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname)
const require = createRequire(import.meta.url)
const { MAX_BODY_BYTES, sendResend, validateContact } = require('./api/contact-core.cjs')
const port = Number(process.env.PORT || 5173)
const host = process.env.HOST || "0.0.0.0"
const indexFile = path.join(root, "index.html")

const types = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

const send = (res, file, status = 200) => {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": types[path.extname(file).toLowerCase()] || "application/octet-stream",
  })
  fs.createReadStream(file).pipe(res)
}

const sendIndex = (res, requestPath) => {
  const html = fs.readFileSync(indexFile, "utf8")
  const injectPath = requestPath && requestPath !== "/" && requestPath !== "/index.html" ? requestPath : ""
  const body = injectPath
    ? html.replace("<head>", `<head>\n    <script>window.__SPA_REQUEST_PATH=${JSON.stringify(injectPath)};</script>`)
    : html
  res.writeHead(200, {
    "Cache-Control": "no-store",
    "Content-Type": "text/html; charset=utf-8",
  })
  res.end(body)
}

const resolveFile = (urlPath) => {
  const decoded = decodeURIComponent(urlPath.split('?')[0])
  const relative = path.normalize(decoded).replace(/^[/\\]+/, '')
  const candidate = path.resolve(root, relative === '.' ? '' : relative)
  if (candidate !== root && !candidate.startsWith(root + path.sep)) return null
  return candidate
}

const json = (res, status, body) => {
  res.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  })
  res.end(JSON.stringify(body))
}

const readJsonBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("too large"), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      if (!raw) {
        resolve({ parsed: {}, bytes: 0 })
        return
      }
      try {
        resolve({ parsed: JSON.parse(raw), bytes: Buffer.byteLength(raw) })
      } catch {
        reject(Object.assign(new Error("invalid"), { status: 400 }))
      }
    })
    req.on("error", reject)
  })

const handleContact = async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204)
    res.end()
    return
  }
  if (req.method !== "POST") {
    json(res, 405, { ok: false })
    return
  }
  try {
    const { parsed, bytes } = await readJsonBody(req)
    const result = validateContact(parsed || {}, {
      ip: String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || ""),
      bodyBytes: bytes,
    })
    if (result.ignored) {
      json(res, 200, { ok: true })
      return
    }
    if (!result.ok) {
      json(res, result.status || 400, { ok: false })
      return
    }
    await sendResend(result.email)
    json(res, 200, { ok: true })
  } catch (error) {
    json(res, error.status === 503 ? 503 : error.status === 413 ? 413 : 502, { ok: false })
  }
}

const redirectStore = createRedirectStore()

const server = http.createServer(async (req, res) => {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0])
  if (urlPath === "/api/contact") {
    handleContact(req, res)
    return
  }

  if (req.method === "GET" || req.method === "HEAD") {
    try {
      const host = req.headers.host || `127.0.0.1:${port}`
      const redirect = await handleRedirectRequest(
        new Request(`http://${host}${req.url || "/"}`, { method: req.method }),
        redirectStore,
      )
      if (redirect && (redirect.status === 301 || redirect.status === 302)) {
        res.writeHead(redirect.status, {
          "Cache-Control": redirect.headers.get("cache-control") || "no-store",
          Location: redirect.headers.get("location") || "/",
        })
        res.end()
        return
      }
    } catch {
      // CMS unavailable: serve the page anyway.
    }
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405)
    res.end()
    return
  }

  const target = resolveFile(req.url || "/")
  if (!target) {
    res.writeHead(403)
    res.end()
    return
  }

  fs.stat(target, (error, stats) => {
    if (!error && stats.isFile()) {
      send(res, target)
      return
    }

    if (!error && stats.isDirectory()) {
      const nestedIndex = path.join(target, "index.html")
      if (fs.existsSync(nestedIndex) && fs.statSync(nestedIndex).isFile()) {
        if (path.resolve(nestedIndex) === indexFile) {
          sendIndex(res, "/")
          return
        }
        send(res, nestedIndex)
        return
      }
    }

    sendIndex(res, urlPath.replace(/\/$/, "") || "/")
  })
})

server.listen(port, host, () => {
  console.log(`SPA dev server http://${host}:${port}`)
})
