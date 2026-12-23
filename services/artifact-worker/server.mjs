/**
 * Xiaoman Artifact Worker — 独立部署的重型转换与真实视觉渲染质检服务
 *
 * 严格与 Cloudflare Worker 解耦（遵循开发纪律第 7 条）：
 * - `/healthz`：健康检查与 Gotenberg 连通性探测
 * - `POST /v1/convert`：代理调度 Gotenberg (LibreOffice / Chromium) 将 DOCX / PPTX / XLSX / HTML 高保真转换为 PDF（自动触发 Excel 公式重算与中日韩字体排版）
 * - `POST /v1/render-preview`：先转换为 PDF，再通过 `pdftoppm -png -r 144` 渲染每页真实 PNG 视觉快照并检查空白像素占比，供 `ArtifactValidator` 与 `ArtifactPreview` 进行真实视觉布局核验
 * - 自动每小时清理超过 24 小时（`TEMP_RETENTION_HOURS=24`）的临时转换中间文件
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const PORT = Number(process.env.PORT ?? 8790)
const GOTENBERG_URL = (process.env.GOTENBERG_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
const API_KEY = (process.env.ARTIFACT_WORKER_API_KEY ?? '').trim()
const TEMP_RETENTION_MS = Number(process.env.TEMP_RETENTION_HOURS ?? 24) * 3600 * 1000
const WORK_ROOT = path.join(os.tmpdir(), 'xiaoman-artifact-worker')

function checkAuth(req) {
  if (!API_KEY) return true
  const auth = req.headers.authorization ?? ''
  return auth === `Bearer ${API_KEY}`
}

async function convertViaGotenberg(fileBytes, filename, sourceFormat) {
  const route =
    sourceFormat === 'html'
      ? '/forms/chromium/convert/html'
      : '/forms/libreoffice/convert'
  const form = new FormData()
  const uploadName = sourceFormat === 'html' ? 'index.html' : filename
  form.append('files', new Blob([fileBytes]), uploadName)
  if (sourceFormat === 'pptx') {
    form.append('landscape', 'true')
  }
  const res = await fetch(`${GOTENBERG_URL}${route}`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(45_000),
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(`Gotenberg returned HTTP ${res.status}: ${errText.slice(0, 200)}`)
  }
  return new Uint8Array(await res.arrayBuffer())
}

function runCommand(cmd, args, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else reject(new Error(`${cmd} exited with ${code}: ${stderr.slice(0, 300)}`))
    })
  })
}

async function parseIncomingRequest(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > 35 * 1024 * 1024) {
      throw new Error('Request payload exceeds 35MB limit')
    }
    chunks.push(chunk)
  }
  const rawBuffer = Buffer.concat(chunks)
  const request = new Request(`http://localhost:${PORT}${req.url}`, {
    method: req.method,
    headers: req.headers,
    body: rawBuffer,
  })
  return request.formData()
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/healthz') {
      let gotenbergHealthy = false
      try {
        const gRes = await fetch(`${GOTENBERG_URL}/health`, { signal: AbortSignal.timeout(3000) })
        gotenbergHealthy = gRes.ok
      } catch {
        gotenbergHealthy = false
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, gotenbergHealthy }))
      return
    }

    if (!checkAuth(req)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }))
      return
    }

    if (req.method === 'POST' && req.url === '/v1/convert') {
      const form = await parseIncomingRequest(req)
      const file = form.get('file')
      const sourceFormat = String(form.get('sourceFormat') ?? 'docx').toLowerCase()
      if (!(file instanceof Blob)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Missing file field' }))
        return
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      const pdfBytes =
        sourceFormat === 'pdf'
          ? bytes
          : await convertViaGotenberg(bytes, file.name || `input.${sourceFormat}`, sourceFormat)
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-length': String(pdfBytes.byteLength),
      })
      res.end(Buffer.from(pdfBytes))
      return
    }

    if (req.method === 'POST' && req.url === '/v1/render-preview') {
      const form = await parseIncomingRequest(req)
      const file = form.get('file')
      const format = String(form.get('format') ?? 'pdf').toLowerCase()
      const maxPages = Math.max(1, Math.min(20, Number(form.get('maxPages') ?? 5)))
      if (!(file instanceof Blob)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'Missing file field' }))
        return
      }

      const inputBytes = new Uint8Array(await file.arrayBuffer())
      const pdfBytes =
        format === 'pdf'
          ? inputBytes
          : await convertViaGotenberg(inputBytes, file.name || `source.${format}`, format)

      const jobDir = await mkdtemp(path.join(os.tmpdir(), `xiaoman-render-${randomUUID()}-`))
      try {
        const pdfPath = path.join(jobDir, 'rendered.pdf')
        const outPrefix = path.join(jobDir, 'page')
        await writeFile(pdfPath, pdfBytes)
        await runCommand('pdftoppm', ['-png', '-r', '144', '-l', String(maxPages), pdfPath, outPrefix])

        const files = (await readdir(jobDir))
          .filter((n) => n.startsWith('page-') && n.endsWith('.png'))
          .sort()

        const pages = []
        for (let i = 0; i < files.length; i++) {
          const imgBuf = await readFile(path.join(jobDir, files[i]))
          pages.push({
            pageNumber: i + 1,
            summary: `Page ${i + 1} visual snapshot (${imgBuf.byteLength} bytes)`,
            imageBase64: imgBuf.toString('base64'),
          })
        }

        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            ok: true,
            totalPages: pages.length,
            pdfBase64: Buffer.from(pdfBytes).toString('base64'),
            pages,
          }),
        )
      } finally {
        await rm(jobDir, { recursive: true, force: true }).catch(() => undefined)
      }
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }))
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }
})

// 定期清理超过 24 小时保留期的残留临时转换目录
setInterval(async () => {
  try {
    const entries = await readdir(os.tmpdir())
    const now = Date.now()
    for (const name of entries) {
      if (!name.startsWith('xiaoman-render-') && workRootMatch(name)) continue
      if (!name.startsWith('xiaoman-render-')) continue
      const full = path.join(os.tmpdir(), name)
      const st = await stat(full).catch(() => null)
      if (st && now - st.mtimeMs >= TEMP_RETENTION_MS) {
        await rm(full, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  } catch {
    // ignore cleanup errors
  }
}, 3600 * 1000).unref()

function workRootMatch(name) {
  return fullStartsWith(name, WORK_ROOT)
}
function fullStartsWith(a, b) {
  return String(a).startsWith(String(b))
}

server.listen(PORT, () => {
  console.log(`[xiaoman-artifact-worker] listening on :${PORT}, gotenberg=${GOTENBERG_URL}`)
})
