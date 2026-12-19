const fs = require('fs')
const path = require('path')
const { PassThrough } = require('stream')
const config = require('../../config/index.js')
const { logger } = require('../../utils/logger')
const { getZaiBaseUrl, ZAI_USER_AGENT, decodeZaiJwt } = require('./protocol.js')
const { createBrowserJobQueue } = require('./browser-jobs.js')
const { getZaiModels } = require('./models.js')

/**
 * 登录窗口只负责人工认证。聊天浏览器使用独立 Profile，按需在后台启动，
 * 通过网页发送消息；账号选择、流读取和清理共享同一串行队列。
 */
const ORACLE_STATE_FILE = path.join(__dirname, '../../../data/zai-oracle.json')

const CHAT_PROFILE_DIR = path.join(__dirname, '../../../.tmp/zai-chat-profile')
const browserJobs = createBrowserJobQueue()
let launchPromise = null
// 当前标签页连续复用轮数，达到上限后强制整页 goto 重开，避免长时间运行后
// React 状态累积、浮层残留导致点击失效。
let uiTurns = 0

const oracle = {
    browser: null,
    page: null,
    profileDir: null,
    email: null,
    authProfileDir: null,
    token: '',
    requestsOnAccount: 0, // 当前账号连续服务次数（达到 rotateEvery 触发轮换）
    lastRequestAt: 0      // 上次请求发起时刻（请求间冷却用）
}

/** 当前账号连续服务次数达到上限（或被标记不健康）→ 下次请求轮换 */
const shouldRotateAccount = () => oracle.requestsOnAccount >= config.zaiOracleRotateEvery

const saveState = () => {
    try {
        fs.mkdirSync(path.dirname(ORACLE_STATE_FILE), { recursive: true })
        fs.writeFileSync(ORACLE_STATE_FILE, JSON.stringify({
            profileDir: oracle.profileDir,
            email: oracle.email,
            authProfileDir: oracle.authProfileDir,
            headless: config.zaiOracleHeadless
        }, null, 2))
    } catch (error) {
        logger.error('保存 oracle 状态失败', 'ZAI', '', error)
    }
}

const detectBrowserPath = () => [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
].find(candidate => {
    try { return candidate && fs.existsSync(candidate) } catch (_) { return false }
}) || null

/** 保存绑定信息：绑定 profile 直接作为该账号的聊天 profile（登录态原生持有）。 */
const rememberSession = (profileDir, email) => {
    oracle.authProfileDir = profileDir
    oracle.profileDir = profileDir || CHAT_PROFILE_DIR
    oracle.email = email || null
    // A fresh binding may replace the token for the same email. Force the next
    // serialized chat job to replace all credentials in the separate profile.
    oracle.token = ''
    saveState()
}

const attachBrowser = async (browser, state = {}) => {
    oracle.browser = browser
    // 每账号独立 profile：登录态由 profile 原生持有，切换账号就换 profile
    oracle.profileDir = state.profileDir || CHAT_PROFILE_DIR
    oracle.authProfileDir = state.authProfileDir || null
    oracle.email = state.email || null
    oracle.token = ''
    oracle.requestsOnAccount = 0
    browser.on('disconnected', () => {
        // An old browser can disconnect after its replacement has already started.
        if (oracle.browser !== browser) return
        oracle.browser = null
        oracle.page = null
        oracle.token = ''
        logger.warn('z.ai 聊天浏览器断开，下次请求将重建', 'ZAI')
    })
    const pages = await browser.pages()
    oracle.page = pages.find(p => !p.isClosed() && p.url().startsWith(getZaiBaseUrl()))
        || pages.find(p => !p.isClosed()) || await browser.newPage()
    oracle.page.setDefaultNavigationTimeout(30_000)
    saveState()
}

const discardBrowser = async () => {
    const browser = oracle.browser
    oracle.browser = null
    oracle.page = null
    oracle.token = ''
    if (browser) await browser.close().catch(() => {})
}

/**
 * 等待页面就绪（SPA 加载完成且 localStorage 有 token）。
 * 刚 connect 上的页面可能还在导航/初始化，立刻 fetch 会 "Failed to fetch"。
 */
const waitForPageReady = async (page, timeoutMs = 20000, expectedToken = '') => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (page.isClosed()) return false
        try {
            const ready = await page.evaluate(expected => {
                const token = localStorage.getItem('token') || ''
                const looksLikeJwt = token.startsWith('eyJ') && token.split('.').length === 3
                return {
                    loaded: document.readyState === 'complete',
                    // z.ai 前端每次页面加载都会刷新 token（长度会变），不能与注入值严格比较；
                    // 只要页面已产出可用 JWT 即视为就绪，真实值由 switchAccount 回写账号池
                    hasToken: expected ? looksLikeJwt : Boolean(token)
                }
            }, expectedToken)
            if (ready.loaded && ready.hasToken) return true
        } catch (error) { if (isPageFailure(error)) return false }
        await new Promise(resolve => setTimeout(resolve, 500))
    }
    logger.warn('等待会话页面就绪超时，终止本次请求', 'ZAI')
    return false
}

/**
 * 阿里云人机验证可见性检测（对齐 Free-ZAI-Api 的 CAPTCHA_JS 并扩展）。
 * 只有「元素真实可见」或「整页被拦（没有输入框）」才算命中：
 * 历史聊天记录/提示文案里出现这些关键词并不代表当前需要验证，
 * 早期版本按纯文本匹配会在正常页面上误判成验证码墙。
 *
 * 注意：本函数必须以「真函数」形式传给 page.evaluate。传箭头函数字符串时
 * Puppeteer 只做表达式求值，拿到的是函数对象（序列化成 {}，恒真），函数体不会执行。
 */
const CAPTCHA_PRESENT_JS = () => {
    const el = document.querySelector('#aliyunCaptcha-window-popup')
    if (el) {
        const style = window.getComputedStyle(el)
        const visible = style.display !== 'none'
            && style.visibility !== 'hidden'
            && Number(style.opacity || 1) > 0
            && el.offsetWidth > 0
            && el.offsetHeight > 0
        if (visible) return true
    }
    // 页面里有输入框说明聊天界面正常，不再按文案判定
    if (document.querySelector('textarea')) return false
    const text = (document.body && document.body.innerText) || ''
    return text.includes('请完成安全验证') || text.includes('请拖动滑块') || /CertifyId/i.test(text)
}

const isCaptchaVisible = (page) => page.evaluate(CAPTCHA_PRESENT_JS).catch(() => false)

/** Apply saved credentials in the separate chat profile, inside the chat queue. */
const switchAccount = async (account) => {
    const page = oracle.page
    if (!page || page.isClosed()) return false
    if (!page.url().startsWith(getZaiBaseUrl())) {
        // 同 prepareChatPage：空闲后首次导航可能因节流超时，给 60s 并重试一次
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await page.goto(getZaiBaseUrl(), { waitUntil: 'domcontentloaded', timeout: 60_000 })
                break
            } catch (error) {
                if (attempt === 1) throw error
                await delay(1000)
            }
        }
    }

    // 页面若已用同一账号登录（Profile 持久化的会话，前端会自行刷新 token），直接沿用。
    // 清空 localStorage 再注入旧 token 会打断上游会话：注入值一刷新就失效，
    // 页面反而被判未登录——这是之前 ZAI_ORACLE_NOT_READY 的真正原因。
    const liveToken = await page.evaluate(() => localStorage.getItem('token') || '').catch(() => '')
    const liveEmail = liveToken.startsWith('eyJ') ? (decodeZaiJwt(liveToken)?.email || '') : ''
    if (liveEmail && liveEmail === account.email) {
        oracle.email = account.email
        oracle.token = liveToken
        oracle.requestsOnAccount = 0
        if (liveToken !== account.token) {
            const poolStore = require('./pool.js')
            const updated = poolStore.updateAccountToken(account.email, liveToken)
            if (updated?.ok) logger.info('z.ai 页面已刷新 token，回写账号池完成', 'ZAI')
        }
        saveState()
        logger.info('z.ai 聊天浏览器沿用页面现有登录态', 'ZAI')
        return true
    }

    // 走到这里说明该账号的 profile 里没有它的登录态（profile 与账号不匹配）。
    // 每账号独立 profile 后这种情况不应发生；注入只是兜底，长期靠它会重新触发风控。
    logger.warn('z.ai profile 内登录态与账号不一致，回退到注入凭据（建议重新绑定以生成干净的独立 profile）', 'ZAI')
    if (oracle.email !== account.email || oracle.token !== account.token) {
        await page.evaluate(() => { localStorage.clear(); sessionStorage.clear() })
        const cookies = await page.cookies(getZaiBaseUrl())
        if (cookies.length) await page.deleteCookie(...cookies)
    }
    const cookies = String(account.cookie || '').split(';').map(part => {
        const index = part.indexOf('=')
        if (index < 1) return null
        const name = part.slice(0, index).trim()
        return name ? { name, value: part.slice(index + 1).trim(), url: getZaiBaseUrl() } : null
    }).filter(cookie => cookie && cookie.name !== 'token')
    cookies.push({ name: 'token', value: account.token, url: getZaiBaseUrl() })
    await page.setCookie(...cookies)
    await page.evaluate(token => localStorage.setItem('token', token), account.token)
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 })
    if (!(await waitForPageReady(page, 20_000, account.token))) return false
    // 页面加载时前端会刷新 token：以页面实际值为准并回写账号池，
    // 否则下次请求仍会因「池中 token ≠ 页面 token」重复清空重注
    const refreshedToken = await page.evaluate(() => localStorage.getItem('token') || '').catch(() => '')
    const effectiveToken = refreshedToken.startsWith('eyJ') ? refreshedToken : account.token
    oracle.email = account.email
    oracle.token = effectiveToken
    oracle.requestsOnAccount = 0
    if (effectiveToken !== account.token) {
        const poolStore = require('./pool.js')
        const updated = poolStore.updateAccountToken(account.email, effectiveToken)
        if (updated?.ok) logger.info('z.ai 页面已刷新 token，回写账号池完成', 'ZAI')
        else logger.warn(`z.ai token 回写失败: ${updated?.error || '未知'}`, 'ZAI')
    }
    saveState()
    logger.info('z.ai 聊天浏览器已加载账号凭据', 'ZAI')
    return true
}

/** Account selection and switching must run under browserJobs' lock. */
const selectAccount = async pool => {
    const current = pool.getAllAccounts().find(account => account.email === oracle.email)
    const healthy = current && pool.getHealthStats().accounts.some(item => item.email === current.email && item.status.available)
    const picked = healthy && !shouldRotateAccount() ? current : pool.getAccount()
    if (!picked) return null
    // 先按账号确定 profile 再拉起浏览器：不同账号用不同 profile，互不污染
    if (!(await ensureBrowser(picked))) return null
    if (oracle.email !== picked.email || oracle.token !== picked.token) {
        if (!(await switchAccount(picked))) {
            const error = new Error('z.ai 聊天页面未恢复登录状态，请重新绑定账号')
            error.status = 503
            error.code = 'ZAI_ORACLE_NOT_READY'
            throw error
        }
    } else if (shouldRotateAccount()) oracle.requestsOnAccount = 0
    oracle.requestsOnAccount += 1
    return picked
}

/** 当前账号请求失败（401/限流/验证码），下次请求立即轮换 */
const markCurrentAccountUnhealthy = () => {
    oracle.requestsOnAccount = config.zaiOracleRotateEvery
}

/** 探测本地调试端口是否有存活实例在监听（过期端口文件/已死浏览器均判否） */
const isPortLive = (port) => new Promise(resolve => {
    const net = require('net')
    const socket = net.connect({ port, host: '127.0.0.1', timeout: 1500 })
    socket.on('connect', () => { socket.destroy(); resolve(true) })
    socket.on('error', () => resolve(false))
    socket.on('timeout', () => { socket.destroy(); resolve(false) })
})

/**
 * 账号自带的 profile 优先（每账号一份，登录态原生持有）；
 * 没有记录时才回退到固定的聊天 profile。
 */
const resolveProfileDir = (account) => {
    const dir = String(account?.browser_profile_dir || '').trim()
    if (!dir) return CHAT_PROFILE_DIR
    try {
        fs.mkdirSync(dir, { recursive: true })
        return dir
    } catch (_) {
        return CHAT_PROFILE_DIR
    }
}

const sameDir = (a, b) => {
    try { return path.resolve(String(a || '')) === path.resolve(String(b || '')) } catch (_) { return false }
}

/** Launch once even if multiple requests arrive together. */
const ensureAlive = (account) => {
    if (launchPromise) return launchPromise
    launchPromise = ensureBrowser(account).finally(() => { launchPromise = null })
    return launchPromise
}

const ensureBrowser = async (account) => {
    const targetDir = resolveProfileDir(account)
    // 不同 profile 不能共用一个浏览器实例：切换账号时先拆掉旧的
    if (oracle.browser?.connected && oracle.profileDir && !sameDir(oracle.profileDir, targetDir)) {
        logger.info('z.ai 账号切换，重建聊天浏览器（换 profile）', 'ZAI')
        await discardBrowser()
    }
    // puppeteer-core v25 起 Browser.isConnected() 方法已移除，连通性改用 getter: browser.connected
    if (oracle.browser?.connected) {
        try {
            if (!oracle.page || oracle.page.isClosed()) {
                oracle.page = await oracle.browser.newPage()
                oracle.token = ''
            }
            await oracle.page.evaluate(() => true)
            return true
        } catch (_) {
            await discardBrowser()
        }
    }
    const executablePath = detectBrowserPath()
    if (!executablePath) return false
    const puppeteer = require('puppeteer-core')
    fs.mkdirSync(targetDir, { recursive: true })
    try {
        // 只重连同 profile 的实例；别的 profile 的端口不能用
        let port = null
        try { port = parseInt(fs.readFileSync(path.join(targetDir, 'DevToolsActivePort'), 'utf8'), 10) } catch (_) {}
        if (port && await isPortLive(port)) {
            const browser = await puppeteer.connect({
                browserURL: 'http://127.0.0.1:' + port,
                defaultViewport: { width: 1365, height: 768 },
                protocolTimeout: 30_000
            })
            await attachBrowser(browser, { profileDir: targetDir, email: account?.email || null })
            logger.success('z.ai 聊天浏览器已重新连接', 'ZAI')
            return true
        }
        const args = ['--no-first-run', '--no-default-browser-check', '--window-size=1365,768']
        if (config.proxyUrl) {
            args.push('--proxy-server=' + config.proxyUrl)
            // 阿里云验证码域名必须直连，否则页面拿不到验证参数，上游会静默挂起
            // （表现为回复区只有加载动画、180s 超时）
            args.push('--proxy-bypass-list=*.aliyuncs.com;*.alicdn.com;*.aliyun.com;*.chatglm.cn;localhost;127.0.0.1;<local>')
        }
        // 降低自动化特征（与绑定窗口保持一致）
        args.push('--disable-blink-features=AutomationControlled')
        // 有头浏览器窗口被遮挡/最小化时，Chrome 会节流定时器甚至挂起渲染进程，
        // 表现为页面白屏、page.goto 超时、textarea 消失。三个参数禁用这层节流。
        args.push('--disable-background-timer-throttling')
        args.push('--disable-backgrounding-occluded-windows')
        args.push('--disable-renderer-backgrounding')
        const browser = await puppeteer.launch({
            executablePath,
            userDataDir: targetDir,
            headless: config.zaiOracleHeadless,
            defaultViewport: { width: 1365, height: 768 },
            protocolTimeout: 30_000,
            timeout: 30_000,
            args
        })
        await attachBrowser(browser, { profileDir: targetDir, email: account?.email || null })
        logger.success('z.ai 独立聊天浏览器已启动（后台=' + config.zaiOracleHeadless + '，profile=' + path.basename(targetDir) + '）', 'ZAI')
        return true
    } catch (error) {
        await discardBrowser()
        logger.error('z.ai 聊天浏览器启动失败', 'ZAI', '', error)
        return false
    }
}

/**
 * 页面原生发送（对齐 Free-ZAI-Api 的核心架构）：
 * 把消息填进网页输入框并点发送，让前端完成正常聊天流程；
 * 我们只通过 fetch 钩子把网页自己那次 /api/v2/chat/completions 的
 * SSE 响应流读取到下游。安全验证出现时停止，由用户完成验证。
 */

// fetch 分路钩子：tee 网页自己的 completions 响应流，原始 SSE 文本块推入 __zaiSink。
// 注意必须是自执行 IIFE——evaluateOnNewDocument 只注入源码不调用，
// 箭头函数表达式会在新文档里静默失效。
const ORACLE_HOOK_JS = `(() => {
    if (window.__zaiHookInstalled) return
    window.__zaiHookInstalled = true
    window.__zaiSink = []
    window.__zaiDone = false
    window.__zaiLastChatId = null
    const __origFetch = window.fetch
    window.fetch = async function (...args) {
        const resp = await __origFetch.apply(this, args)
        try {
            const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || ''
            if (!url.includes('/api/v2/chat/completions') || !resp.body) return resp
            try {
                const bodyJson = args[1] && typeof args[1].body === 'string' ? JSON.parse(args[1].body) : null
                if (bodyJson && bodyJson.chat_id) window.__zaiLastChatId = bodyJson.chat_id
            } catch (_) {}
            const [appStream, hookStream] = resp.body.tee()
            ;(async () => {
                const reader = hookStream.getReader()
                const decoder = new TextDecoder('utf-8')
                while (true) {
                    const { value, done } = await reader.read()
                    if (done) break
                    window.__zaiSink.push(decoder.decode(value, { stream: true }))
                }
                window.__zaiDone = true
            })().catch(e => {
                window.__zaiSink.push({ __hookError: String(e) })
                window.__zaiDone = true
            })
            return new Response(appStream, { status: resp.status, statusText: resp.statusText, headers: resp.headers })
        } catch (_) {
            return resp
        }
    }
})()`

// 以下页面交互选择器对齐 Free-ZAI-Api 实测可用的实现。
// 一律用「真函数」传给 page.evaluate：传箭头函数字符串时 Puppeteer 只做表达式求值，
// 得到的是函数对象（序列化成 {}，恒真），函数体从不执行——会让所有「等待/点击/确认」
// 步骤全部假成功，这是 z.ai 通道长期不可用的根因。
const MODEL_READY_JS = () => {
    const btn = document.querySelector('button.modelSelectorButton, button[aria-haspopup="menu"]')
    return !!btn && !!(btn.offsetWidth || btn.offsetHeight)
}

const OPEN_DROPDOWN_JS = () => {
    const trigger = document.querySelector('button.modelSelectorButton, button[aria-haspopup="menu"]')
    if (!trigger || !(trigger.offsetWidth || trigger.offsetHeight)) return false
    trigger.click()
    return true
}

const CLICK_OPTION_JS = (modelUpper) => {
    const tryClick = (matcher) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
        let node
        while ((node = walker.nextNode())) {
            const t = (node.textContent || '').trim()
            if (!matcher(t)) continue
            let el = node.parentElement
            if (el.closest('[aria-haspopup], [data-dropdown-menu-trigger]')) continue
            while (el && el !== document.body) {
                const role = el.getAttribute('role')
                if (el.tagName === 'BUTTON' || el.tagName === 'LI'
                    || role === 'option' || role === 'menuitem' || role === 'menuitemradio') {
                    el.click()
                    return true
                }
                el = el.parentElement
            }
        }
        return false
    }
    return tryClick(t => t.toUpperCase() === modelUpper)
        || tryClick(t => t.toUpperCase().startsWith(modelUpper))
}

// 确认时排除 "-Flash" 等后缀变体：按钮文本 "GLM-5.3-Flash" 不能算选中了 "GLM-5.3"
const MODEL_CONFIRMED_JS = (modelUpper) => {
    const btn = document.querySelector('button.modelSelectorButton, button[aria-haspopup="menu"]')
    if (!btn) return false
    const t = (btn.textContent || '').trim().toUpperCase()
    return t === modelUpper || (t.startsWith(modelUpper) && !t.startsWith(modelUpper + '-'))
}

// 思考控制：5.x 有 Deep Think 下拉（级别 off/low/medium/high/max），
// 其他模型是 data-autothink 简单开关。站点默认"最高"会让简单问题反思
// 数分钟，必须能把级别降下来。
const THINKING_TRIGGER_JS = () => {
    const candidates = [...document.querySelectorAll('button, [aria-haspopup]')]
    const trig = candidates.find(b => /deep think/i.test(b.textContent || '') && (b.offsetWidth || b.offsetHeight))
    if (!trig) return { found: false }
    trig.click()
    return { found: true }
}

const THINKING_SIMPLE_TOGGLE_JS = (wantOn) => {
    const btns = [...document.querySelectorAll('button[data-autothink]')]
        .filter(b => b.offsetWidth || b.offsetHeight)
    if (!btns.length) return { found: false }
    const btn = btns[0]
    const isOn = btn.getAttribute('data-autothink') === 'true'
    if (isOn !== wantOn) {
        btn.click()
        return { found: true, changed: true }
    }
    return { found: true, changed: false }
}

const THINKING_SWITCH_STATE_JS = () => {
    const sws = [...document.querySelectorAll('[role="switch"]')].filter(s => s.offsetWidth || s.offsetHeight)
    if (!sws.length) return null
    const sw = sws[0]
    return sw.getAttribute('data-state') || (sw.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked')
}

const THINKING_SWITCH_CLICK_JS = () => {
    const sws = [...document.querySelectorAll('[role="switch"]')].filter(s => s.offsetWidth || s.offsetHeight)
    if (!sws.length) return false
    sws[0].click()
    return true
}

const THINKING_CLICK_JS = (levelUpper) => {
    const tryClick = (matcher) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
        let node
        while ((node = walker.nextNode())) {
            const t = (node.textContent || '').trim()
            if (!matcher(t)) continue
            let el = node.parentElement
            if (el.closest('[aria-haspopup]')) continue
            while (el && el !== document.body) {
                const role = el.getAttribute('role')
                if (el.tagName === 'BUTTON' || el.tagName === 'LI'
                    || role === 'option' || role === 'menuitem' || role === 'menuitemradio') {
                    el.click()
                    return true
                }
                el = el.parentElement
            }
        }
        return false
    }
    return tryClick(t => t.toUpperCase() === levelUpper)
        || tryClick(t => t.toUpperCase().startsWith(levelUpper))
}

const pollJs = (page, expr, arg, timeoutMs = 10000, intervalMs = 100) => new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = async () => {
        try {
            const result = arg !== undefined ? await page.evaluate(expr, arg) : await page.evaluate(expr)
            if (result) return resolve(result)
        } catch (error) {
            if (isPageFailure(error)) { reject(error); return }
        }
        if (Date.now() > deadline) return resolve(null)
        setTimeout(tick, intervalMs)
    }
    tick()
})

/**
 * 安装 fetch 分路钩子（当前未启用）。
 * 现役通道走 CDP 网络层 page.on('response')：钩子与网络层会各写一份内容导致
 * 回复重复，且前端重写 window.fetch 时钩子会静默失效。保留此实现是为了
 * 将来需要真流式增量时可以切回来（那时必须同时关掉网络层的正文写入）。
 */
const hookedPages = new WeakSet()
const installOracleHook = async page => {
    if (!hookedPages.has(page)) {
        await page.evaluateOnNewDocument(ORACLE_HOOK_JS)
        hookedPages.add(page)
    }
    // 前端可能在运行时重写 window.fetch（polyfill / 热更新），而钩子带
    // __zaiHookInstalled 早退保护，被覆盖后就永久失效。这里先确认当前
    // fetch 仍是我们的实现，不是就清标记重装。
    const alive = await page.evaluate(() => {
        if (typeof window.fetch === 'function' && String(window.fetch).includes('__zaiSink')) return true
        window.__zaiHookInstalled = false
        return false
    }).catch(() => false)
    if (!alive) await page.evaluate(ORACLE_HOOK_JS).catch(() => {})
}

// 关掉挡在输入框上的浮层：区域提示、新手引导轮播、公告弹窗。
// 「Go to China site / switch to」这类按钮点了会跳走，必须排除。
const DISMISS_OVERLAYS_JS = () => {
    const visible = el => !!el && el.offsetParent !== null
    const label = el => `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.textContent || ''}`.replace(/\s+/g, ' ').trim()
    const DANGER = /china site|switch to|redirect|中国站/i
    const usable = el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && !DANGER.test(label(el))
    // 「以后再说」「×」「下一页」这些是首页促销/新手引导弹层的关闭入口，
    // 不点掉它们，点击输入框和发送按钮会被遮罩拦下（点了完全没反应）。
    const DISMISS_TEXT = /以后再说|稍后再说|暂不|不再提示|我知道了|知道了|跳过|关闭|稍后|完成|下一步|下一页|好的|确定|got it|not now|later|skip|close|dismiss|next|done|ok/i
    const isIconX = el => /^[×✕✖xX]$/.test(String(el.textContent || '').trim())

    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter(visible)
    if (dialogs.length) {
        const buttons = [...dialogs.at(-1).querySelectorAll('button, [role="button"]')].filter(usable)
        const close = buttons.find(b => isIconX(b))
            || buttons.find(b => DISMISS_TEXT.test(label(b)))
            || buttons.find(b => !String(b.textContent || '').trim() && b.querySelector('svg'))
        if (close) { close.click(); return true }
    }

    const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(usable)
    const byX = buttons.find(b => isIconX(b))
    if (byX) { byX.click(); return true }
    const dismiss = buttons.find(b => DISMISS_TEXT.test(label(b)))
    if (dismiss) { dismiss.click(); return true }
    return false
}

const dismissUiOverlays = async (page, rounds = 4) => {
    for (let i = 0; i < rounds; i++) {
        const clicked = await page.evaluate(DISMISS_OVERLAYS_JS).catch(() => false)
        if (!clicked) return
        await delay(300)
    }
}

// 点「新对话」开新会话，比整页 goto 省约 10 秒；失败则由调用方回退到 goto。
const START_NEW_CHAT_JS = () => {
    const visible = el => !!el && el.offsetParent !== null
    const label = el => `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.textContent || ''}`
    const candidates = [...document.querySelectorAll('a, button')].filter(visible)
    const byText = candidates.find(el => /new chat|new conversation|新建对话|新对话|开启新对话/i.test(label(el)))
    const byHref = candidates.find(el => el.tagName === 'A' && ['/', '/c/new'].includes(el.getAttribute('href') || ''))
    const target = byText || byHref
    if (!target) return false
    target.click()
    return true
}

/** 失败诊断快照：区分登录失效、输入框缺失、发送按钮不可用、验证码拦截 */
const uiState = page => page.evaluate(() => {
    const textarea = document.querySelector('textarea')
    const send = document.querySelector('#send-message-button')
    const bodyText = String(document.body && document.body.innerText || '')
    let captchaVisible = false
    const el = document.querySelector('#aliyunCaptcha-window-popup')
    if (el) {
        const style = window.getComputedStyle(el)
        captchaVisible = style.display !== 'none' && style.visibility !== 'hidden'
            && Number(style.opacity || 1) > 0 && el.offsetWidth > 0 && el.offsetHeight > 0
    }
    return {
        pathname: location.pathname,
        title: document.title,
        hasTextarea: !!textarea && textarea.offsetParent !== null,
        hasPasswordInput: !!document.querySelector('input[type="password"]'),
        sendPresent: !!send,
        sendDisabled: !!send && (send.disabled || send.getAttribute('aria-disabled') === 'true'),
        noResponse: /No response,\s*Please try again later/i.test(bodyText),
        verificationFailed: /Verification failed,?\s*please try again|captcha (?:init|service|verification) failed/i.test(bodyText),
        captchaVisible,
        loggedIn: String(localStorage.getItem('token') || '').startsWith('eyJ')
    }
}).catch(() => null)

const formatUiState = state => state
    ? [
        `path=${state.pathname || '?'}`,
        `textarea=${state.hasTextarea ? 'yes' : 'no'}`,
        `send=${state.sendPresent ? (state.sendDisabled ? 'disabled' : 'enabled') : 'missing'}`,
        `loggedIn=${state.loggedIn ? 'yes' : 'no'}`,
        `captcha=${state.captchaVisible ? 'visible' : 'none'}`,
        `uiNoResponse=${state.noResponse ? 'yes' : 'no'}`,
        `verifyFailed=${state.verificationFailed ? 'yes' : 'no'}`
    ].join(', ')
    : '(诊断不可用)'

/** OpenAI 消息压平为单条 prompt（z.ai 页面输入框只发一条用户消息） */
const flattenMessages = (messages) => {
    const textOf = (content) => {
        if (typeof content === 'string') return content
        if (Array.isArray(content)) {
            return content.filter(p => p && p.type === 'text').map(p => p.text || '').join('\n')
        }
        return ''
    }
    const lines = []
    for (const m of messages || []) {
        const content = textOf(m?.content)
        if (!content) continue
        if (m?.role === 'system') lines.push(`[System instructions]\n${content}`)
        else if (m?.role === 'user') lines.push(`User: ${content}`)
        else if (m?.role === 'assistant') lines.push(`Assistant: ${content}`)
        else lines.push(`${m?.role || 'user'}: ${content}`)
    }
    return lines.join('\n\n')
}

/** 页面上还有输入框、且没有登录表单 → 这个标签页可以直接复用 */
const canReuseTab = async page => {
    if (!String(page.url() || '').startsWith(getZaiBaseUrl())) return false
    const state = await uiState(page)
    return Boolean(state && state.hasTextarea && !state.hasPasswordInput)
}

/**
 * 准备聊天页：优先复用现有标签页点「新对话」（省约 10 秒冷导航），
 * 复用失败或连续轮数超限时回退整页 goto。
 */
const prepareChatPage = async (page, model) => {
    const maxTurns = Math.max(1, Number(process.env.ZAI_ORACLE_MAX_TURNS || 8))
    let reused = false
    if (uiTurns < maxTurns && await canReuseTab(page)) {
        await dismissUiOverlays(page)
        const clicked = await page.evaluate(START_NEW_CHAT_JS).catch(() => false)
        if (clicked) {
            reused = await pollJs(page, () => {
                const ta = document.querySelector('textarea')
                return location.pathname === '/' && !!ta && ta.offsetParent !== null && !String(ta.value || '').trim()
            }, undefined, 8000)
        }
        if (reused) logger.info('z.ai 复用现有标签页开启新会话', 'ZAI')
    }
    if (!reused) {
        uiTurns = 0
        // 有头浏览器空闲一段时间后会被 Chrome 后台节流，首次导航可能超时白屏。
        // 这里给 60s 并重试一次，避免一次网络抖动就把请求判死。
        const target = `${getZaiBaseUrl()}/`
        let navigated = false
        for (let attempt = 0; attempt < 2 && !navigated; attempt++) {
            try {
                await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60_000 })
                navigated = true
            } catch (error) {
                if (attempt === 1) throw error
                logger.warn(`z.ai 页面导航超时，重试一次: ${error.message}`, 'ZAI')
                await delay(1000)
            }
        }
    }
    const ready = await pollJs(page, MODEL_READY_JS, undefined, 30000)
    if (!ready) throw new Error('z.ai 页面模型选择器未就绪')
    await dismissUiOverlays(page)
    await page.keyboard.press('Escape').catch(() => {}) // 关掉可能挡道的弹层
    // 匹配模型：先显示名（来自 /api/models，如 GLM-4.7），再退回模型 id
    let display = String(model || '')
    try {
        const models = await getZaiModels()
        const found = models.find(m => m.id === String(model).toLowerCase())
        if (found?.name) display = String(found.name)
    } catch (_) { /* 模型列表不可用时直接用 id 匹配 */ }

    // 复用标签页时模型通常保持：已经是目标模型就跳过下拉操作。
    // 下拉刚打开时选项还没渲染完就点击，是「模型未在下拉中找到」的主要来源。
    const displayUpper = String(display).toUpperCase()
    const modelUpper = String(model).toUpperCase()
    const isConfirmed = async () => {
        let ok = await pollJs(page, MODEL_CONFIRMED_JS, displayUpper, 2000)
        if (!ok && displayUpper !== modelUpper) ok = await pollJs(page, MODEL_CONFIRMED_JS, modelUpper, 1500)
        return ok
    }
    let confirmed = await isConfirmed()
    if (!confirmed) {
        const opened = await page.evaluate(OPEN_DROPDOWN_JS).catch(() => false)
        if (!opened) throw new Error('z.ai 模型下拉无法打开')
        let clicked = null
        for (const candidate of [display, String(model)]) {
            const upper = String(candidate).toUpperCase()
            if (!upper) continue
            clicked = await pollJs(page, CLICK_OPTION_JS, upper, 5000, 100)
            if (clicked) break
        }
        if (!clicked) {
            await page.keyboard.press('Escape').catch(() => {})
            throw new Error(`z.ai 模型 ${model}（显示名 ${display}）未在下拉中找到`)
        }
        confirmed = await isConfirmed()
        if (!confirmed) {
            const btnText = await page.evaluate(() => {
                const btn = document.querySelector('button.modelSelectorButton, button[aria-haspopup="menu"]')
                return btn ? (btn.textContent || '').trim() : null
            }).catch(() => null)
            throw new Error(`z.ai 模型 ${model} 选择未确认，当前选择器为 ${btnText || '(未知)'}`)
        }
        // 选模型会触发 React 重建输入区组件，稍等渲染稳定
        await delay(800)
    }
    // 审计：记录页面选择器上真实生效的模型名，便于核对请求没有落到别的模型上
    const activeModel = await page.evaluate(() => {
        const btn = document.querySelector('button.modelSelectorButton, button[aria-haspopup="menu"]')
        return btn ? (btn.textContent || '').trim() : ''
    }).catch(() => '')
    logger.info(`z.ai 页面已选中模型: ${activeModel || '(未读到选择器文本)'}`, 'ZAI')
}

/** 思考级别控制（Deep Think 下拉优先，简单开关兜底，都没有则沿用站点默认） */
const setThinkingState = async (page, level) => {
    const trig = await page.evaluate(THINKING_TRIGGER_JS).catch(() => null)
    if (!trig || !trig.found) {
        const r = await page.evaluate(THINKING_SIMPLE_TOGGLE_JS, level !== 'off').catch(() => null)
        if (!r || !r.found) {
            logger.warn('z.ai 页面未找到思考控制，沿用站点默认', 'ZAI')
            return false
        }
        return true
    }
    await delay(300)
    if (level === 'off') {
        const state = await page.evaluate(THINKING_SWITCH_STATE_JS).catch(() => null)
        if (state === null) logger.warn('思考下拉里未找到开关，尝试直接关级别', 'ZAI')
        else if (state === 'checked') await page.evaluate(THINKING_SWITCH_CLICK_JS).catch(() => {})
        await page.keyboard.press('Escape').catch(() => {})
        return true
    }
    const state = await page.evaluate(THINKING_SWITCH_STATE_JS).catch(() => null)
    if (state === null) logger.warn('思考下拉里未找到开关，尝试直接点级别', 'ZAI')
    else if (state !== 'checked') {
        await page.evaluate(THINKING_SWITCH_CLICK_JS).catch(() => {})
        await delay(400)
    }
    const clicked = await pollJs(page, THINKING_CLICK_JS, String(level).toUpperCase(), 3000, 100)
    await page.keyboard.press('Escape').catch(() => {})
    if (!clicked) logger.warn(`思考级别 ${level} 未在下拉中找到，沿用当前级别`, 'ZAI')
    return Boolean(clicked)
}

/**
 * 填输入框并点发送。
 *
 * 输入用 CDP 的 Input.insertText 一次性插入：
 *   - page.type 逐字输入会把文本里的 \n 当成 Enter，多行提示词会被拆成多次发送
 *     （页面跳到 /c/ 后按钮消失，表现为「发送按钮 12 秒未就绪」）
 *   - page.type 对中文也不可靠，insertText 原生支持 Unicode 与换行
 * 点击仍用真实鼠标事件（elementHandle.click），JS click() 会被风控静默挂起。
 */
const fillAndSend = async (page, text, { useEnter = false } = {}) => {
    const value = String(text || '')

    let textarea = null
    for (let i = 0; i < 20 && !textarea; i++) {
        textarea = await page.$('textarea').catch(() => null)
        if (!textarea) await delay(500)
    }
    if (!textarea) throw new Error('z.ai 页面输入框未找到')

    await textarea.click({ delay: 30 }).catch(() => {})
    // 清空必须用真实键盘（Ctrl+A + Backspace）：直接改 value 时 React 受控组件
    // 会把旧值写回来，导致 Input.insertText 追加到上一次的残留文本后面。
    await page.keyboard.down('Control').catch(() => {})
    await page.keyboard.press('KeyA').catch(() => {})
    await page.keyboard.up('Control').catch(() => {})
    await page.keyboard.press('Backspace').catch(() => {})
    await delay(150)

    let filled = false
    try {
        const client = await page.createCDPSession()
        try {
            await client.send('Input.insertText', { text: value })
            filled = true
        } finally {
            await client.detach().catch(() => {})
        }
    } catch (_) {
        filled = false
    }
    if (!filled) {
        await page.evaluate(t => {
            const el = document.querySelector('textarea')
            if (!el) return
            const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
            set.call(el, t)
            el.dispatchEvent(new Event('input', { bubbles: true }))
            el.dispatchEvent(new Event('change', { bubbles: true }))
        }, value)
    }

    // 确认文本确实进了输入框，且没有上次的残留（长度应接近目标长度）
    const typed = await page.evaluate(() => String((document.querySelector('textarea') || {}).value || '')).catch(() => '')
    if (!typed.trim() || typed.length > value.length + 20) {
        await page.evaluate(t => {
            const el = document.querySelector('textarea')
            if (!el) return
            const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
            set.call(el, t)
            el.dispatchEvent(new Event('input', { bubbles: true }))
        }, value)
    }

    // useEnter：按钮点击可能被弹层遮罩拦下（点了没反应），回退用回车发送
    if (useEnter) {
        await page.keyboard.press('Enter').catch(() => {})
        return
    }

    // 等发送按钮可用，然后用真实鼠标点击（不是 el.click()）
    for (let i = 0; i < 24; i++) {
        const btn = await page.$('#send-message-button').catch(() => null)
            || await page.$('button[type="submit"]').catch(() => null)
        if (btn) {
            const disabled = await page.evaluate(b => b.disabled || b.getAttribute('aria-disabled') === 'true', btn).catch(() => true)
            if (!disabled) {
                await btn.click({ delay: 40 }).catch(() => {})
                return
            }
        }
        await delay(500)
    }
    const remaining = await page.evaluate(() => String((document.querySelector('textarea') || {}).value || '').length).catch(() => -1)
    throw new Error(`z.ai 发送按钮在 12 秒内未就绪（输入框剩余 ${remaining} 字），请检查页面登录或验证状态`)
}

const deleteChat = (page, chatId) => {
    return page.evaluate(async chatId => {
        await fetch(`/api/v1/chats/${chatId}`, {
            method: 'DELETE',
            credentials: 'include',
            headers: { authorization: 'Bearer ' + (localStorage.getItem('token') || '') }
        })
        return true
    }, chatId).catch(() => false)
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 请求间冷却门控（对齐 Free-ZAI-Api 的 REQUEST_COOLDOWN）：
 * 连续请求容易触发阿里云无感验证升格。在最小间隔上叠加 0-800ms 随机抖动，
 * 避免固定节拍成为指纹特征。间隔为 0（ZAI_ORACLE_COOLDOWN_MS=0）时关闭。
 */
const respectCooldown = async () => {
    const minInterval = config.zaiOracleCooldownMs + Math.floor(Math.random() * 800)
    const elapsed = Date.now() - oracle.lastRequestAt
    if (oracle.lastRequestAt > 0 && elapsed < minInterval) {
        await delay(minInterval - elapsed)
    }
    oracle.lastRequestAt = Date.now()
}

const isPageFailure = error => /detached Frame|Target closed|Session closed|Connection closed|Execution context was destroyed|页面失联/i.test(String(error?.message || error))

/** Close the failed page and acquire a new object, never retry a detached Frame. */
const recreatePage = async page => {
    await page.close().catch(() => {})
    // puppeteer-core v25: browser.isConnected() 已移除，用 getter browser.connected
    if (!oracle.browser?.connected) throw new Error('z.ai 聊天浏览器已断开')
    const fresh = await oracle.browser.newPage()
    fresh.setDefaultNavigationTimeout(30_000)
    oracle.page = fresh
    return fresh
}

/** Resolve credentials under the same lock that protects the whole stream and cleanup. */
const chatViaPage = ({ pool, model, messages, thinkingLevel = 'high' }) => {
    const stream = new PassThrough()
    let started = false
    let activePage = null
    let resolveStarted, rejectStarted
    const ready = new Promise((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject })
    const job = browserJobs.enqueue(async signal => {
        const account = await selectAccount(pool)
        signal.throwIfAborted()
        if (!account) {
            const error = new Error('z.ai 浏览器未就绪或没有可用账号，请检查绑定状态')
            error.status = 503
            error.code = 'ZAI_ORACLE_UNAVAILABLE'
            throw error
        }
        activePage = oracle.page
        started = true
        resolveStarted({ stream, account })
        await doChatViaPage({ model, messages, thinkingLevel, signal, setPage: page => { activePage = page } }, stream)
    }, {
        timeoutMs: config.zaiOracleCompletionTimeoutMs,
        onAbort: async error => {
            if (started && !stream.destroyed) stream.destroy(error)
            // Closing this job's page also interrupts an in-flight CDP call.
            const page = activePage || oracle.page
            if (page) {
                if (oracle.page === page) { oracle.page = null; oracle.token = '' }
                await page.close().catch(() => {})
            }
        }
    })
    job.done.catch(error => {
        if (started) { if (!stream.destroyed) stream.destroy(error) }
        else rejectStarted(error)
    })
    stream.on('close', () => {
        if (!stream.writableFinished) {
            const error = stream.errored || new Error('z.ai 请求已取消')
            job.cancel(error)
        }
    })
    return ready
}

const doChatViaPage = async ({ model, messages, thinkingLevel, signal, setPage }, stream) => {
    let page = oracle.page
    let emittedBytes = 0
    const check = () => { signal.throwIfAborted() }
    const challengeError = () => {
        const error = new Error('z.ai 要求人工安全验证，请在绑定窗口完成验证后再试')
        error.status = 503
        error.code = 'ZAI_CAPTCHA_CHALLENGED'
        return error
    }
    const sendAndPump = async () => {
        const oracleDebug = process.env.ZAI_ORACLE_DEBUG === '1'
        check()
        await prepareChatPage(page, model)
        check()
        // 不再「看到验证痕迹就放弃」：真实页面里的阿里云无感验证多数会自动通过，
        // 过早中止会把本可成功的请求判死。这里只记录，最终判定交给响应流
        // （FRONTEND_CAPTCHA_REQUIRED）与超时。
        if (await isCaptchaVisible(page)) {
            logger.warn('z.ai 页面出现人机验证，仍尝试发送（页面通常会自动通过无感验证）', 'ZAI')
        }
        await setThinkingState(page, thinkingLevel)
        check()

        // 统一走 CDP 网络层（对齐 glm 的 UI 通道）：页面内 fetch 钩子会和网络层
        // 各写一份导致内容重复，且前端重写 window.fetch 时钩子会静默失效。
        let netSettled = false
        let netText = ''
        let netStatus = 0
        let netChatId = null
        const isCompletionUrl = url => /\/api(?:\/agent)?(?:\/v2)?\/chat\/completions/.test(String(url || ''))
        const onResponse = async response => {
            if (netSettled) return
            try {
                const url = typeof response.url === 'function' ? response.url() : response.url
                if (!isCompletionUrl(url)) return
                const request = typeof response.request === 'function' ? response.request() : null
                try {
                    const body = request && (typeof request.postData === 'function' ? request.postData() : request.postData)
                    const parsedBody = body ? JSON.parse(body) : null
                    if (parsedBody?.chat_id) netChatId = parsedBody.chat_id
                } catch (_) {}
                const status = typeof response.status === 'function' ? response.status() : response.status
                const text = await response.text()
                if (netSettled) return
                netSettled = true
                netStatus = status
                netText = text || ''
            } catch (_) { /* 读取失败由超时兜底 */ }
        }
        page.on('response', onResponse)
        // 记录 completions 请求是否真的发出：点击发送偶尔会静默失效（React 尚未接管输入框），
        // 页面停在 / 且发送按钮仍可用，最终只能等到超时。
        let requestSeen = false
        const onRequest = request => {
            try {
                const url = typeof request.url === 'function' ? request.url() : request.url
                if (!isCompletionUrl(url)) return
                requestSeen = true
                if (oracleDebug) logger.info('[debug] z.ai completions 请求已发出，等待响应', 'ZAI')
            } catch (_) {}
        }
        page.on('request', onRequest)

        const promptText = flattenMessages(messages)
        // 发送前记录已有回复数：DOM 兜底时用它判断「是否出现了新回复」
        const baseAnswers = await page.evaluate(() => document.querySelectorAll('.chat-assistant').length).catch(() => 0)
        // 判定「发送是否真的生效」：消息发出后页面必然跳进 /c/<id>。
        // 不能只看 page.on('request')——请求可能由 Service Worker 发出，
        // CDP 的 request 事件不一定触发，误判会触发重复发送。
        const pageInChat = async () => {
            const p = await page.evaluate(() => location.pathname).catch(() => '')
            return /^\/c\//.test(String(p || ''))
        }
        const sendEffective = async () => requestSeen || netSettled || await pageInChat()
        try {
            await fillAndSend(page, promptText)
            let sent = await sendEffective()
            for (let waited = 0; waited < 8000 && !sent; waited += 500) {
                await delay(500)
                sent = await sendEffective()
            }
            if (!sent) {
                // 验证码挡着时前端根本不会发 completions，此时重复点击只会加重风控。
                // 先等验证码自己消失（无感验证会自动过；滑块则基本等不到）。
                if (await isCaptchaVisible(page)) {
                    logger.warn('z.ai 页面出现验证码，等待其自动通过（最多 45s，期间不重复点击）', 'ZAI')
                    for (let waited = 0; waited < 45000 && !sent; waited += 500) {
                        await delay(500)
                        if (!(await isCaptchaVisible(page))) break
                        sent = await sendEffective()
                    }
                }
                if (!sent && !(await isCaptchaVisible(page))) {
                    // 按钮点击可能被首页弹层遮罩拦下（元素存在、disabled=false，但点了没反应），
                    // 第二次改用回车发送
                    logger.warn('z.ai 首次发送未生效（未跳转会话页），改用回车重试', 'ZAI')
                    await delay(500)
                    await fillAndSend(page, promptText, { useEnter: true })
                    for (let waited = 0; waited < 8000 && !sent; waited += 500) {
                        await delay(500)
                        sent = await sendEffective()
                    }
                }
                // 等到这一步仍没生效、且验证码仍在：明确告诉调用方是滑块墙，
                // 不要再挂着等 180s 超时
                if (!sent && await isCaptchaVisible(page)) throw challengeError()
            }
        } catch (error) {
            page.off('response', onResponse)
            page.off('request', onRequest)
            throw error
        }

        let acc = ''
        let idleTicks = 0
        try {
            while (true) {
                check()
                // 浏览器/页面在请求中途断开时立刻失败，别挂到 180s 超时
                // （重启服务时残留的旧 Chrome 会连上又断开，之前就是这样卡死的）
                if (page.isClosed() || (oracle.browser && !oracle.browser.connected)) {
                    throw new Error('z.ai 聊天浏览器连接中断，请重试')
                }
                idleTicks += 1
                // 验证码可见性不作为中止条件：页面里的阿里云无感验证会自己跑完并自动重发，
                // 一看到元素可见就放弃会把本可成功的请求判死。这里只把页面
                // 「明确自述的失败」当作信号，每约 1.5s 抽查一次。
                if (idleTicks % 10 === 0) {
                    const state = await uiState(page)
                    if (oracleDebug) {
                        logger.info(`[debug] net=${netSettled ? 'settled(' + netText.length + ')' : 'pending'} ${formatUiState(state)}`, 'ZAI')
                    }
                    if (state?.verificationFailed) throw challengeError()
                    if (state?.noResponse) {
                        const error = new Error('z.ai 页面提示暂时无法响应，请稍后重试')
                        error.status = 503
                        error.code = 'ZAI_UI_NO_RESPONSE'
                        throw error
                    }
                    // DOM 兜底：有头模式下 completions 走 Service Worker，
                    // page.on('request'/'response') 都收不到，只能从页面读回复。
                    // 判定「生成结束」= 出现新回复 且 发送按钮恢复可用。
                    if (!netSettled) {
                        const dom = await page.evaluate(() => {
                            const nodes = [...document.querySelectorAll('.chat-assistant')]
                            const btn = document.querySelector('#send-message-button')
                            const last = nodes.length ? nodes[nodes.length - 1] : null
                            return {
                                count: nodes.length,
                                text: last ? String(last.innerText || '').trim() : '',
                                generating: !btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true'
                            }
                        }).catch(() => null)
                        if (dom && oracleDebug) logger.info(`[dom] 回复数=${dom.count}(基线${baseAnswers}) 生成中=${dom.generating} 文本长度=${dom.text.length}`, 'ZAI')
                        if (dom && dom.count > baseAnswers && dom.text && !dom.generating) {
                            logger.info(`z.ai 从页面 DOM 取到回复（${dom.text.length} 字）`, 'ZAI')
                            const sse = 'data: ' + JSON.stringify({ type: 'chat:completion', data: { delta_content: dom.text, phase: 'answer' } })
                                + '\n\ndata: ' + JSON.stringify({ type: 'chat:completion', data: { phase: 'done', done: true } }) + '\n\n'
                            emittedBytes += Buffer.byteLength(sse)
                            stream.write(Buffer.from(sse, 'utf8'))
                            return sse
                        }
                    }
                }
                if (netSettled) {
                    if (oracleDebug) {
                        logger.info(`[debug] 原始响应片段: ${String(netText).slice(0, 700).replace(/\s+/g, ' ')}`, 'ZAI')
                    }
                    if (/FRONTEND_CAPTCHA_REQUIRED|captcha verify failed/i.test(netText)) throw challengeError()
                    if (!netText) {
                        const error = new Error(`z.ai 未返回响应内容（HTTP ${netStatus}），请重试`)
                        error.status = 502
                        error.code = 'ZAI_EMPTY_UPSTREAM'
                        throw error
                    }
                    acc = netText
                    emittedBytes += Buffer.byteLength(netText)
                    stream.write(Buffer.from(netText, 'utf8'))
                    if (netChatId) {
                        await page.evaluate(id => { window.__zaiLastChatId = id }, netChatId).catch(() => {})
                    }
                    return acc
                }
                await delay(150)
            }
        } finally {
            page.off('response', onResponse)
            page.off('request', onRequest)
        }
    }
    try {
        await respectCooldown()
        check()
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const acc = await sendAndPump()
                uiTurns += 1
                logger.info('oracle 流结束: bytes=' + Buffer.byteLength(acc) + ' completed=true', 'ZAI')
                stream.end()
                return
            } catch (error) {
                check()
                // Retry only an unstarted transport; never append a restarted answer to a partial one.
                const transportFailure = isPageFailure(error) || /页面响应流失败/.test(error.message)
                if (attempt || emittedBytes || !transportFailure) {
                    // 失败诊断快照：登录态、输入框、发送按钮、验证码、页面自述错误
                    const state = await uiState(page)
                    logger.warn(`z.ai 页面失败诊断: ${formatUiState(state)}`, 'ZAI')
                    throw error
                }
                logger.warn('z.ai 页面传输失败，关闭旧页面后重建并重试一次', 'ZAI')
                page = await recreatePage(page)
                setPage(page)
                check()
            }
        }
    } finally {
        if (!signal.aborted && !page.isClosed()) {
            const chatId = await page.evaluate(() => window.__zaiLastChatId).catch(() => null)
            if (chatId && !signal.aborted) await deleteChat(page, chatId)
        }
    }
}

/** oracle 是否就绪（用于选择路由与状态展示） */
const isAlive = async () => {
    if (!oracle.browser || !oracle.page) {
        // 有保存的状态就尝试拉起
        let state = {}
        try { state = JSON.parse(fs.readFileSync(ORACLE_STATE_FILE, 'utf-8')) } catch (_) { return false }
        return Boolean(state.profileDir && (fs.existsSync(state.profileDir) || (state.authProfileDir && fs.existsSync(state.authProfileDir))))
    }
    return true
}

const getOracleInfo = () => ({
    active: Boolean(oracle.browser && oracle.page),
    email: oracle.email,
    profileDir: oracle.profileDir,
    requestsOnAccount: oracle.requestsOnAccount,
    rotateEvery: config.zaiOracleRotateEvery,
    cooldownMs: config.zaiOracleCooldownMs,
    headless: config.zaiOracleHeadless,
    completionTimeoutMs: config.zaiOracleCompletionTimeoutMs
})

module.exports = {
    rememberSession,
    ensureAlive,
    chatViaPage,
    isAlive,
    markCurrentAccountUnhealthy,
    getOracleInfo,
    ORACLE_STATE_FILE,
    detectBrowserPath,
    ZAI_USER_AGENT
}


