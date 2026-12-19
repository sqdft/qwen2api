#!/usr/bin/env node
// 视觉回归基线脚本
//   node scripts/visual-regression.mjs --update   重新生成基线截图 + manifest.json
//   node scripts/visual-regression.mjs --check    重新截图并与基线比对（差异时退出码 1）
// 依赖：根 package.json 已有的 puppeteer-core 与 dotenv，不新增任何依赖。
// 约定：服务需已启动（本机默认 http://127.0.0.1:3031），基线输出到 caches/visual-baseline/（F 盘项目内）。
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import puppeteer from 'puppeteer-core'
import dotenv from 'dotenv'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
dotenv.config({ path: path.join(ROOT, '.env') })

const BASE = process.env.PANEL_BASE_URL || `http://127.0.0.1:${process.env.SERVICE_PORT || 3031}`
const BASELINE_DIR = path.join(ROOT, 'caches', 'visual-baseline')
const CURRENT_DIR = path.join(ROOT, 'caches', 'visual-current')
const MANIFEST = path.join(BASELINE_DIR, 'manifest.json')

const ROUTES = [
  { path: '/', name: 'dashboard' },
  { path: '/chat', name: 'chat' },
  { path: '/statistics', name: 'statistics' },
  { path: '/logs', name: 'logs' },
  { path: '/settings', name: 'settings' },
  { path: '/auth', name: 'auth' }
]
const THEMES = ['light', 'dark']
const VIEWPORTS = [
  { name: 'mobile', width: 375, height: 812 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'desktop', width: 1440, height: 900 }
]

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean)

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      await fs.access(candidate)
      return candidate
    } catch (_) { /* 继续找下一个 */ }
  }
  return null
}

async function ensureReachable() {
  try {
    const response = await fetch(`${BASE}/models`, { signal: AbortSignal.timeout(5000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return true
  } catch (error) {
    console.error(`[visual] 无法访问面板服务 ${BASE}：${error.message}`)
    console.error('[visual] 请先启动服务（仓库根目录 npm start），再运行本脚本。')
    return false
  }
}

async function capture() {
  const executablePath = await findChrome()
  if (!executablePath) {
    console.error('[visual] 未找到本机 Chrome / Edge，请通过 CHROME_PATH 环境变量指定可执行文件路径。')
    process.exit(2)
  }
  if (!(await ensureReachable())) process.exit(2)

  const apiKey = (process.env.API_KEY || '').split(',')[0].trim()
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars']
  })
  const hashes = {}
  try {
    for (const viewport of VIEWPORTS) {
      const page = await browser.newPage()
      await page.setViewport({ width: viewport.width, height: viewport.height, deviceScaleFactor: 1 })
      await page.evaluateOnNewDocument((key) => {
        localStorage.setItem('apiKey', key)
        localStorage.setItem('isAdmin', 'true')
      }, apiKey)
      for (const theme of THEMES) {
        for (const route of ROUTES) {
          await page.goto(BASE + route.path, { waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {})
          await page.evaluate((value) => {
            document.documentElement.setAttribute('data-theme', value)
            localStorage.setItem('qwen2api.theme', value)
          }, theme)
          await sleep(900)
          const file = path.join(outDir, `${route.name}-${theme}-${viewport.name}.png`)
          await page.screenshot({ path: file, fullPage: false })
          hashes[path.basename(file)] = sha256(await fs.readFile(file))
          console.log(`[visual] ${path.relative(ROOT, file)}`)
        }
      }
      await page.close()
    }
  } finally {
    await browser.close()
  }
  return hashes
}

let outDir = BASELINE_DIR

async function main() {
  const args = process.argv.slice(2)
  const mode = args.includes('--update') ? 'update' : args.includes('--check') ? 'check' : 'usage'

  if (mode === 'usage') {
    console.log('用法：node scripts/visual-regression.mjs --update | --check')
    console.log('  --update  重新生成基线截图与 manifest.json')
    console.log('  --check   重新截图并与基线比对，差异时退出码为 1')
    return
  }

  outDir = mode === 'update' ? BASELINE_DIR : CURRENT_DIR
  await fs.mkdir(outDir, { recursive: true })
  const hashes = await capture()

  if (mode === 'update') {
    await fs.writeFile(MANIFEST, JSON.stringify(hashes, null, 2))
    console.log(`[visual] 基线已写入 ${path.relative(ROOT, MANIFEST)}（${Object.keys(hashes).length} 张）`)
    return
  }

  let baseline = {}
  try {
    baseline = JSON.parse(await fs.readFile(MANIFEST, 'utf-8'))
  } catch (_) {
    console.error('[visual] 未找到基线 manifest，请先运行 --update 生成基线。')
    process.exit(2)
  }

  const diffs = []
  for (const [name, hash] of Object.entries(hashes)) {
    if (!baseline[name]) diffs.push(`${name}：基线缺失（新增页面或视口）`)
    else if (baseline[name] !== hash) diffs.push(`${name}：内容已变化`)
  }
  for (const name of Object.keys(baseline)) {
    if (!hashes[name]) diffs.push(`${name}：本次未生成（页面可能报错）`)
  }

  if (diffs.length) {
    console.error('[visual] 视觉回归发现差异：')
    diffs.forEach(item => console.error('  - ' + item))
    process.exit(1)
  }
  console.log(`[visual] 视觉回归通过（${Object.keys(hashes).length} 张与基线一致）`)
}

main().catch(error => {
  console.error('[visual] 执行失败：', error)
  process.exit(1)
})
