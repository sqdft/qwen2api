const puppeteer = require('puppeteer-core')
const config = require('../../config/index.js')
const { logger } = require('../../utils/logger')
const { detectBrowserPath, loadAuthState, hasToken } = require('./auth-state.js')

/**
 * miora 本地浏览器驱动：用 puppeteer 直接驱动 miora.design 页面完成一次补全。
 *
 * 逻辑移植自 Miora Bridge（Python + Playwright）的 BrowserBridge，一一对应：
 *   新建对话 →（可选）切换模型 → 填输入框 → 回车
 *   → 轮询 DOM 抓助手正文 → 正文连续稳定 1.2 秒视为生成结束
 *
 * 之所以走 UI 自动化而不是直接调接口：miora.design 的补全没有可复用的公开契约，
 * 上游只通过页面交互暴露能力，页面内的 /acp 请求带一次性上下文，无法脱离页面重放。
 *
 * 并发由调用方通过 browser-jobs 串行队列保证；本模块只维护一个浏览器单例。
 */

const MIORA_ORIGIN = 'https://miora.design/'
const MODEL_SELECTOR = 'button.model-select-btn'
const NEW_CHAT_SELECTOR = 'button:has(svg.chat-add)'
const ANSWER_SELECTOR = '[class*="assistantMessageContent"]'
const MARKDOWN_SELECTOR = '.cb-markdown'

const STABLE_MS = 1200   // 正文连续不变多久算生成结束
const POLL_MS = 200
const NEW_CHAT_SETTLE_MS = 400
// 等页面内 /acp 响应完整返回的上限。超时或端点特征变化都不阻塞，自动退回纯 DOM 稳定性判定。
const ACP_RESPONSE_TIMEOUT_MS = 90_000

/** 上游模型 id → 页面下拉里的显示名（必须与页面叶子节点文案完全一致，否则点不中） */
const AGENT_MODELS = Object.freeze({
    'deepseek-v4.1-flash': 'Deepseek-V4.1-Flash',
    'hy3': 'Hy3',
    'hy4-preview': 'Hy4 preview',
    'step-5-preview': 'Step-5-Preview'
})
const DEFAULT_MODEL = 'deepseek-v4.1-flash'

const state = { browser: null, page: null, connecting: null, currentModel: DEFAULT_MODEL }

const httpError = (status, message) => Object.assign(new Error(message), { status })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// miora 是单页应用：登录失效时 URL 不变，只在页面里渲染一条提示条，
// 因此只检查 page.url() 永远抓不到——用户会白等 60 秒，最后拿到一句对
// 排查毫无帮助的 selector 超时。这里同时轮询「模型按钮是否就绪」与
// 「页面是否提示登录失效」，后者立即失败并给出可操作的指引。
const waitForChatReady = async (page, timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        const probe = await page.evaluate(sel => {
            const el = document.querySelector(sel)
            const visible = Boolean(el && el.getBoundingClientRect().width > 0)
            const text = (document.body && document.body.innerText) || ''
            return { ready: visible, expired: /登录已过期|重新登录|请先登录|session expired/i.test(text) }
        }, MODEL_SELECTOR)
        if (probe.ready) return true
        if (probe.expired) {
            throw httpError(503, 'miora 登录状态已过期：请在「账号管理」页点击「绑定账号」重新登录')
        }
        await sleep(500)
    }
    throw httpError(504, 'miora 页面加载超时：未找到模型选择按钮，页面结构可能已变化')
}

const listModels = () => ['auto', ...Object.keys(AGENT_MODELS)]
const isModelSupported = model => {
    const normalized = String(model || '').trim().toLowerCase()
    return normalized === 'auto' || normalized === 'miora-agent' || Object.hasOwn(AGENT_MODELS, normalized)
}

/** Playwright 的 cookie 结构 → puppeteer 的 page.setCookie 入参 */
const toPuppeteerCookies = cookies => (cookies || [])
    .filter(cookie => cookie && cookie.name && cookie.domain)
    .map(cookie => {
        const mapped = {
            name: cookie.name,
            value: String(cookie.value ?? ''),
            domain: cookie.domain,
            path: cookie.path || '/',
            secure: Boolean(cookie.secure),
            httpOnly: Boolean(cookie.httpOnly)
        }
        if (Number.isFinite(cookie.expires) && cookie.expires > 0) mapped.expires = cookie.expires
        if (['Strict', 'Lax', 'None'].includes(cookie.sameSite)) mapped.sameSite = cookie.sameSite
        return mapped
    })

/** 在页面脚本执行前把 localStorage / sessionStorage 写回去（对应 Playwright 的 add_init_script） */
const seedStorage = (saved) => {
    const write = (storage, values) => {
        if (!values || typeof values !== 'object') return
        try {
            for (const [key, value] of Object.entries(values)) storage.setItem(key, String(value))
        } catch (_) { /* 隐私模式等场景下写入失败不影响主流程 */ }
    }
    const origin = window.location.origin
    write(window.localStorage, saved?.local_storage?.[origin])
    write(window.sessionStorage, saved?.session_storage?.[origin])
}

const close = async () => {
    const browser = state.browser
    state.browser = null
    state.page = null
    if (browser) {
        try { await browser.close() } catch (_) {}
    }
}

/** 打开（或复用）一个已注入登录态的 miora 页面 */
const connect = async () => {
    if (state.page && !state.page.isClosed() && state.page.url().startsWith(MIORA_ORIGIN)) return state.page
    if (state.connecting) return state.connecting

    state.connecting = (async () => {
        const authState = loadAuthState()
        if (!hasToken(authState)) {
            throw httpError(503, 'miora 登录状态不存在：请在「账号管理」页点击「绑定账号」完成一次登录')
        }
        const executablePath = detectBrowserPath()
        if (!executablePath) {
            throw httpError(503, '未找到本机 Chrome 或 Edge，无法驱动 miora 页面')
        }

        if (!state.browser || !state.browser.connected) {
            state.browser = await puppeteer.launch({
                executablePath,
                headless: config.mioraHeadless,
                defaultViewport: { width: 1280, height: 900 },
                args: [
                    '--no-first-run',
                    '--no-default-browser-check',
                    '--disable-background-timer-throttling',
                    '--disable-renderer-backgrounding'
                ]
            })
            state.browser.on('disconnected', () => {
                if (state.browser !== null) return
                state.page = null
            })
        }

        const page = await state.browser.newPage()
        page.setDefaultTimeout(30_000)
        try {
            await page.setCookie(...toPuppeteerCookies(authState.cookies))
        } catch (error) {
            logger.warn(`注入 miora cookie 失败: ${error.message}`, 'MIORA')
        }
        await page.evaluateOnNewDocument(seedStorage, {
            local_storage: authState.local_storage || {},
            session_storage: authState.session_storage || {}
        })
        await page.goto(config.mioraBrowserUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        await waitForChatReady(page, 60_000)

        if (/login/i.test(page.url())) {
            throw httpError(503, 'miora 登录状态已过期：请在「账号管理」页点击「绑定账号」重新登录')
        }
        state.page = page
        return page
    })().catch(async error => {
        await close()
        throw error
    }).finally(() => { state.connecting = null })

    return state.connecting
}

/**
 * 关闭页面上的模态弹窗。
 *
 * miora 在首条消息后会弹出「开启浏览器通知」对话框（role=dialog + 全屏遮罩），
 * 遮罩会盖住模型选择、新建对话等控件——真实鼠标点击会被遮罩吃掉，
 * 因此每次交互前先关掉它：优先点「暂不开启」这类无副作用的按钮，兜底按 Esc。
 */
const dismissDialogs = async page => {
    try {
        const remaining = await page.evaluate(() => {
            const skipWords = ['暂不开启', '暂不', '以后再说', '稍后', '取消', '关闭', '知道了', '跳过']
            const dialogs = [...document.querySelectorAll('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')]
            for (const dialog of dialogs) {
                const buttons = [...dialog.querySelectorAll('button')]
                const skip = buttons.find(button => skipWords.some(word => (button.textContent || '').includes(word)))
                if (skip) skip.click()
            }
            return document.querySelectorAll('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]').length
        })
        if (remaining) {
            await sleep(300)
            await page.keyboard.press('Escape')
            await sleep(300)
        }
    } catch (_) { /* 关弹窗失败不应中断主流程 */ }
}

/** 用 DOM 事件点击：可穿透遮罩，不受 elementFromPoint 命中结果影响 */
const domClick = (page, selector) => page.evaluate(sel => {
    const element = document.querySelector(sel)
    if (!element) return false
    element.click()
    return true
}, selector)

/**
 * 按精确文案找到叶子节点，再点它最近的 button。
 * 对应 Miora Bridge 的 get_by_text(name, exact=True).locator('xpath=ancestor::button[1]')。
 */
const clickButtonByLeafText = (page, text) => page.evaluate(needle => {
    // 模型选项按钮的文案形如 "Hy30.00x混元具备推理能力增强的思考模型"，
    // 无法整体精确匹配；要匹配文本正好等于模型名的叶子节点，再向上取最近的 button
    const leaves = [...document.querySelectorAll('span, div, p')]
        .filter(el => el.children.length === 0 && (el.textContent || '').trim() === needle)
    for (const leaf of leaves.reverse()) {
        const button = leaf.closest('button')
        if (button) { button.click(); return true }
    }
    return false
}, text)

/** 模型选项是否已出现在页面上（用于轮询等待下拉展开） */
const hasModelOption = (page, text) => page.evaluate(needle =>
    [...document.querySelectorAll('span, div, p')].some(el =>
        el.children.length === 0 && (el.textContent || '').trim() === needle && el.closest('button')
    ), text)

/** 轮询等待模型选项出现 */
const waitForModelOption = async (page, displayName, timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (await hasModelOption(page, displayName)) return true
        await sleep(200)
    }
    return false
}

/**
 * 在页面下拉里切换到指定模型（对应 Miora Bridge 的 select_model）。
 *
 * 页面上要两步展开：点 model-select-btn 出现「Agent」菜单 → 点其第一项，
 * 才出现真正的「模式」模型列表（Hy3 / Deepseek-V4.1-Flash / …）。
 * 全程用 DOM 事件点击——真实鼠标点击会被页面遮罩吃掉。
 */
const selectModel = async (page, model) => {
    const displayName = AGENT_MODELS[model]
    if (!displayName) {
        throw httpError(400, `不支持的 miora 模型。可用：${listModels().join(', ')}`)
    }

    await dismissDialogs(page)

    try {
        await page.waitForSelector(MODEL_SELECTOR, { visible: true, timeout: 10_000 })
    } catch (_) {
        throw httpError(503, '未找到 miora 模型选择按钮')
    }

    try {
        // 模型列表可能已展开（上一轮切换后未收起），此时直接点即可
        if (!(await hasModelOption(page, displayName))) {
            await domClick(page, MODEL_SELECTOR)
            await sleep(600)
            await page.evaluate(() => {
                const menu = [...document.querySelectorAll('div[data-miora-onboarding-extension]')]
                    .find(node => (node.textContent || '').includes('Agent'))
                const entry = menu?.querySelector('button')
                if (entry) entry.click()
            })
            await sleep(600)
        }

        if (!(await waitForModelOption(page, displayName, 8_000))) {
            throw httpError(503, `未在 miora 页面中找到模型选项：${displayName}`)
        }
        if (!(await clickButtonByLeafText(page, displayName))) {
            throw httpError(503, `点击 miora 模型选项失败：${displayName}`)
        }
        await sleep(300)
    } catch (error) {
        try { await page.keyboard.press('Escape') } catch (_) {}
        throw error.status ? error : httpError(503, `切换 miora 模型失败：${displayName}`)
    }
}

/** 找可见的输入框（对应 Playwright 的 get_by_role('textbox').first） */
const findComposer = async page => {
    const handle = await page.evaluateHandle(() => {
        const candidates = [...document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"]')]
        return candidates.find(el => {
            const rect = el.getBoundingClientRect()
            const style = getComputedStyle(el)
            return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
        }) || null
    })
    const element = handle.asElement()
    if (!element) throw httpError(503, '未找到 miora 输入框')
    return element
}

/** 读取最后一条助手消息的正文（对应 Miora Bridge 的 baseline / 轮询逻辑） */
const readLatestAnswer = page => page.evaluate((answerSel, markdownSel) => {
    const nodes = document.querySelectorAll(answerSel)
    if (!nodes.length) return { count: 0, text: '' }
    const latest = nodes[nodes.length - 1]
    // 一条回复常被渲染成多个 markdown 块（每个段落/列表各一块）。
    // 早年只取最后一块，导致回复开头整段丢失——表现为回答从半句话开始
    // （例如以"并列第一："开头）。这里按顺序把所有块拼起来。
    const blocks = [...latest.querySelectorAll(markdownSel)]
    const text = blocks.length
        ? blocks.map(block => (block.innerText || '').trim()).filter(Boolean).join('\n\n')
        : (latest.innerText || '').trim()
    return { count: nodes.length, text }
}, ANSWER_SELECTOR, MARKDOWN_SELECTOR)

const isNewReply = (current, baseline) =>
    Boolean(current.text) && (current.count > baseline.count || current.text !== baseline.text)

/**
 * 完成一次补全。
 * @param {string} prompt 已拼好的提示词
 * @param {string} model  上游模型 id（auto 表示不切换，沿用页面当前模型）
 * @returns {Promise<{answer: string, model: string}>}
 */
const complete = async (prompt, model = 'auto') => {
    const deadline = Date.now() + config.mioraTimeoutMs

    const page = await connect()
    const normalized = String(model || 'auto').trim().toLowerCase()
    if (normalized !== 'auto' && normalized !== 'miora-agent') {
        await selectModel(page, normalized)
        state.currentModel = normalized
    }

    // 页面上的模态弹窗会盖住控件，交互前先清掉
    await dismissDialogs(page)

    try {
        await page.waitForSelector(NEW_CHAT_SELECTOR, { visible: true, timeout: 10_000 })
    } catch (_) {
        throw httpError(503, '未找到 miora 新建对话按钮')
    }
    await domClick(page, NEW_CHAT_SELECTOR)
    await sleep(NEW_CHAT_SETTLE_MS)

    const composer = await findComposer(page)
    const baseline = await readLatestAnswer(page)

    // 同样用 DOM 事件聚焦，避免被遮罩吞掉点击
    await composer.evaluate(el => { el.click(); el.focus() })
    // puppeteer 的 Keyboard 没有 insertText，等价 API 是 sendCharacter
    // （底层同为 CDP Input.insertText，会触发 input 事件，React 受控输入框能感知）
    await page.keyboard.sendCharacter(String(prompt || ''))

    let answer = ''
    let stableSince = null
    let completed = false

    // 对齐 Miora Bridge：先等页面内的 /acp 响应完整返回，再做 DOM 稳定性判定。
    // 否则 Enter 之后盲等，可能在代码块只渲染出工具栏（语言标签 + 复制按钮）、
    // 正文还没流式填充进来时就误判「生成结束」，表现为回答结尾挂一个空的代码块。
    // 端点特征变化或超时都不阻塞：Promise 落定后自动退回纯 DOM 稳定性判定。
    const acpSettled = (async () => {
        try {
            const response = await page.waitForResponse(res => {
                try {
                    if (res.request().method() !== 'POST') return false
                    if (!res.url().endsWith('/acp')) return false
                    return (res.request().postData() || '').includes('"session/prompt"')
                } catch (_) { return false }
            }, { timeout: ACP_RESPONSE_TIMEOUT_MS })
            // 响应体（含 SSE 流）完整返回后才算生成结束
            await response.text().catch(() => '')
        } catch (_) { /* 退回纯 DOM 稳定性判定 */ }
    })()

    try {
        await page.keyboard.press('Enter')

        while (Date.now() < deadline) {
            const current = await readLatestAnswer(page)
            if (isNewReply(current, baseline)) {
                if (current.text === answer) {
                    stableSince = stableSince || Date.now()
                } else {
                    answer = current.text
                    stableSince = null
                }
            }
            await acpSettled
            if (answer && stableSince && Date.now() - stableSince > STABLE_MS) {
                completed = true
                break
            }
            await sleep(POLL_MS)
        }
    } catch (error) {
        if (error.status) throw error
        throw httpError(504, `miora 页面交互失败：${error.message}`)
    }

    if (!answer || !completed) {
        throw httpError(504, '等待 miora 回复超时：未在限定时间内拿到稳定正文')
    }
    return { answer, model: state.currentModel }
}

const getStatus = () => ({
    browserConnected: Boolean(state.browser && state.browser.connected),
    pageOpen: Boolean(state.page && !state.page.isClosed()),
    currentModel: state.currentModel
})

module.exports = {
    AGENT_MODELS,
    DEFAULT_MODEL,
    complete,
    close,
    connect,
    getStatus,
    isModelSupported,
    listModels,
    seedStorage,
    toPuppeteerCookies
}
