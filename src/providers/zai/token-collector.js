const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const puppeteer = require('puppeteer-core')
const config = require('../../config/index.js')
const { logger } = require('../../utils/logger')
const tokenPool = require('./token-pool.js')

/**
 * 设备 token 采集器（拟人化版，对齐 GLM-Free-API cmd/token-collector）
 *
 * 原理：chat.z.ai 页面发送一条消息后，前端会暴露 window.z_um.getToken()，
 * 循环调用即可批量获取设备 token（阿里云设备指纹）。采集使用全新一次性
 * 浏览器 profile（游客身份即可，不污染账号），采集完 profile 即删。
 *
 * 直连简版曾被风控识别（F017 疑似攻击），本版完整移植参考项目的对抗手段：
 *   - 无头 Chrome（--headless=new，真实 Blink/GPU 指纹表面，无可见窗口）
 *   - stealth 指纹脚本在每个文档的页面 JS 之前注入（webdriver/plugins/
 *     WebGL/UA-CH/屏幕几何等全部对齐真实 Chrome）
 *   - 一致性身份：真实 Chrome UA、en-US、America/New_York、1920×1080
 *   - 拟人化输入：平滑鼠标轨迹（smoothstep 缓动）、点击停留、逐字输入、
 *     随机抖动与热身漂移
 */

const BROWSER_CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
]

const detectBrowserPath = () => BROWSER_CANDIDATES.find(p => {
    try { return p && fs.existsSync(p) } catch (_) { return false }
}) || null

const CHROMIUM_PERF_ARGS = [
    '--disable-blink-features=AutomationControlled',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-ipc-flooding-protection',
    '--disable-background-networking',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-sync',
    '--disable-translate',
    '--disable-component-update',
    '--disable-client-side-phishing-detection',
    '--disable-hang-monitor',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-domain-reliability',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--no-first-run',
    '--no-default-browser-check',
    '--metrics-recording-only',
    '--safebrowsing-disable-auto-update',
    '--password-store=basic',
    '--use-mock-keychain',
    '--lang=en-US'
]

const STEALTH_TIMEZONE = 'America/New_York'
const STEALTH_LOCALE = 'en-US'

const jitter = (min, max) => min + Math.random() * (max - min)
const humanPause = async (msMin, msMax) => new Promise(r => setTimeout(r, jitter(msMin, msMax)))

/** 平滑鼠标轨迹（smoothstep 缓动 + 逐步抖动，对齐 Go humanMouseTo） */
const humanMouseTo = async (page, tx, ty) => {
    const x = jitter(300, 1500)
    const y = jitter(200, 800)
    const steps = 12 + Math.floor(Math.random() * 10)
    for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const e = t * t * (3 - 2 * t)
        const nx = x + (tx - x) * e + jitter(-6, 6)
        const ny = y + (ty - y) * e + jitter(-6, 6)
        await page.mouse.move(nx, ny)
        await humanPause(8, 22)
    }
    await page.mouse.move(tx, ty)
}

/** 人类点击：轨迹 → 元素内随机点 → 停顿 → 按下 → 保持 → 抬起 */
const humanClick = async (page, handle) => {
    const box = await handle.boundingBox()
    if (!box) throw new Error('元素无可点击区域')
    const cx = box.x + box.width * jitter(0.35, 0.65)
    const cy = box.y + box.height * jitter(0.35, 0.65)
    await humanMouseTo(page, cx, cy)
    await humanPause(60, 180)
    await page.mouse.down()
    await humanPause(45, 110)
    await page.mouse.up()
}

/**
 * 采集一批设备 token 并入池（无头运行，无可见窗口）
 * @param {number} count - 采集数量
 * @returns {Promise<{collected: number, added: number}>}
 */
const collect = async (count = 15) => {
    const chrome = detectBrowserPath()
    if (!chrome) throw new Error('未找到本机 Chrome/Edge，无法采集设备 token')

    // 全新一次性 profile（项目 .tmp 下，采集完即删）
    const profileDir = path.join(__dirname, '../../../.tmp', `zai-collector-${Date.now()}`)
    fs.mkdirSync(profileDir, { recursive: true })

    let browser = null
    try {
        const launchArgs = [...CHROMIUM_PERF_ARGS]
        if (config.proxyUrl) launchArgs.push(`--proxy-server=${config.proxyUrl}`)
        const child = spawn(chrome, [
            ...launchArgs,
            `--user-data-dir=${profileDir}`,
            '--remote-debugging-port=0',
            '--headless=new',
            '--window-size=1920,1080',
            'https://chat.z.ai/'
        ], { detached: true, stdio: 'ignore' })
        child.unref()

        const port = await new Promise((resolve, reject) => {
            const deadline = Date.now() + 20000
            const timer = setInterval(() => {
                try {
                    const file = path.join(profileDir, 'DevToolsActivePort')
                    if (fs.existsSync(file)) {
                        const parsed = parseInt(fs.readFileSync(file, 'utf8').trim().split('\n')[0], 10)
                        if (Number.isFinite(parsed) && parsed > 0) {
                            clearInterval(timer)
                            return resolve(parsed)
                        }
                    }
                } catch (_) { /* 竞态重试 */ }
                if (Date.now() > deadline) {
                    clearInterval(timer)
                    reject(new Error('采集浏览器调试端口超时'))
                }
            }, 400)
        })

        browser = await puppeteer.connect({
            browserURL: `http://127.0.0.1:${port}`,
            defaultViewport: null,
            protocolTimeout: 0
        })

        // —— 一致性身份（对齐参考项目 newWorkerPage）——
        const version = await browser.version()
        const major = (version.split('.')[0] || '131')
        const stealthUA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
        const stealthJS = fs.readFileSync(path.join(__dirname, 'stealth-init.js.tpl'), 'utf8')
            .replace(/__VER__/g, major)

        const pages = await browser.pages()
        const page = pages.find(p => (p.url() || '').includes('chat.z.ai')) || pages[0]
        const cdp = await page.createCDPSession()
        await cdp.send('Emulation.setUserAgentOverride', {
            userAgent: stealthUA,
            acceptLanguage: 'en-US,en;q=0.9'
        }).catch(() => {})
        await cdp.send('Emulation.setTimezoneOverride', { timezoneId: STEALTH_TIMEZONE }).catch(() => {})
        await cdp.send('Emulation.setLocaleOverride', { locale: STEALTH_LOCALE }).catch(() => {})
        await page.setViewport({ width: 1920, height: 1080, deviceScaleFactor: 1 })
        // stealth 脚本在每个文档的页面 JS 之前执行（需重载生效）
        await page.evaluateOnNewDocument(stealthJS)

        await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {})
        const uiDeadline = Date.now() + 30000
        while (Date.now() < uiDeadline) {
            const ready = await page.evaluate(() => Boolean(document.querySelector('#chat-input'))).catch(() => false)
            if (ready) break
            await new Promise(r => setTimeout(r, 500))
        }
        const inputReady = await page.evaluate(() => Boolean(document.querySelector('#chat-input'))).catch(() => false)
        if (!inputReady) throw new Error('采集页面输入框未就绪')

        // —— 拟人化行为：热身漂移 + 微滚动 ——
        await humanMouseTo(page, jitter(500, 1300), jitter(250, 650))
        await humanPause(300, 800)
        await page.mouse.wheel({ deltaY: jitter(120, 320) })
        await humanPause(180, 450)
        await page.mouse.wheel({ deltaY: -jitter(60, 180) })
        await humanPause(250, 600)

        // 点击输入框（真实鼠标）
        const input = await page.$('#chat-input')
        if (!input) throw new Error('采集页面输入框未找到')
        await humanClick(page, input)
        await humanPause(120, 300)

        // 逐字输入 "__"（不规则间隔）
        for (const ch of '__') {
            await page.keyboard.type(ch, { delay: jitter(50, 140) })
            await humanPause(50, 140)
        }
        await humanPause(200, 500)

        // 人类点击发送
        const send = await page.$('#send-message-button')
        if (!send) throw new Error('发送按钮未出现')
        await humanClick(page, send)

        logger.info('采集器：消息已发送，等待前端验证码体系初始化（FeiLin 懒加载）...', 'ZAI')

        // z_um 由验证码 SDK 的 FeiLin 子模块懒加载注入，轮询等待就绪（最长 90s）
        const zReadyDeadline = Date.now() + 90000
        let zReady = false
        while (Date.now() < zReadyDeadline) {
            zReady = await page.evaluate(() => Boolean(window.z_um && typeof window.z_um.getToken === 'function')).catch(() => false)
            if (zReady) break
            await new Promise(r => setTimeout(r, 1000))
        }
        if (!zReady) throw new Error('window.z_um.getToken 90s 未就绪（前端验证码体系未初始化）')

        // 批量采集设备 token
        const tokens = await page.evaluate(async (total) => {
            const out = []
            for (let i = 0; i < total; i++) {
                const tok = window.z_um && typeof window.z_um.getToken === 'function'
                    ? window.z_um.getToken()
                    : null
                out.push(tok && typeof tok.then === 'function' ? await tok : tok)
                if (i % 20 === 0) await new Promise(r => setTimeout(r, 0))
            }
            return out
        }, count)

        const valid = (tokens || []).filter(t => typeof t === 'string' && t.length > 0)
        if (valid.length === 0) throw new Error('未采集到设备 token（window.z_um 不可用或返回为空）')

        const added = tokenPool.add(valid)
        logger.success(`设备 token 采集完成：${valid.length} 个（新增入库 ${added}，池余量 ${tokenPool.count()}）`, 'ZAI')
        return { collected: valid.length, added }
    } finally {
        if (browser) {
            try { await browser.close() } catch (_) { /* 尽力而为 */ }
        }
        // 清理一次性 profile（窗口关闭后延迟删除，避开文件占用）
        setTimeout(() => {
            try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 }) } catch (_) { /* 留待下次清理 */ }
        }, 3000)
    }
}

module.exports = { collect }
