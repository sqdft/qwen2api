/**
 * z.ai 人工验证窗口
 *
 * 用 qwen 自己的聊天 profile 启动一个有头 Chrome，打开 chat.z.ai。
 * 用途：z.ai 触发滑块验证时，让用户在真实窗口里手动过验证，
 * 刷新该账号+设备的风控状态。过完关掉窗口即可。
 *
 * 用法：
 *   1. 先停掉 3031 服务（否则两个 Chrome 抢同一个 profile）
 *   2. node scripts/zai-manual-verify.js
 *   3. 在窗口里发一条消息 → 拖滑块 → 看到回复
 *   4. 关窗口（或 Ctrl+C），再启动服务
 *
 * 说明：浏览器由本进程托管（不是 chrome.exe 直接拉起的独立进程），
 * 所以只要这个 node 进程活着窗口就不会被系统回收。
 */

const path = require('path')
const fs = require('fs')

const PROFILE_DIR = path.join(__dirname, '../.tmp/zai-chat-profile')
const CHROME_CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
]
// 阿里云验证码域名必须直连，否则验证框弹不出来
const PROXY_BYPASS = '*.aliyuncs.com;*.alicdn.com;*.aliyun.com;*.chatglm.cn;localhost;127.0.0.1;<local>'

const detectChrome = () => CHROME_CANDIDATES.find(p => {
    try { return p && fs.existsSync(p) } catch (_) { return false }
})

const main = async () => {
    const executablePath = detectChrome()
    if (!executablePath) {
        console.error('未找到 Chrome，请安装或设置 CHROME_PATH')
        process.exit(1)
    }

    // profile 被占用时 Chrome 会静默退出，先给出明确提示
    const lock = path.join(PROFILE_DIR, 'SingletonLock')
    if (fs.existsSync(lock)) {
        console.warn('检测到 profile 锁文件，可能仍有浏览器在占用。若窗口打不开，请先停掉 3031 服务。')
    }

    fs.mkdirSync(PROFILE_DIR, { recursive: true })
    const puppeteer = require('puppeteer-core')

    console.log('正在启动有头 Chrome…')
    console.log('profile:', PROFILE_DIR)

    const browser = await puppeteer.launch({
        headless: false,
        executablePath,
        userDataDir: PROFILE_DIR,
        defaultViewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
            '--no-first-run',
            '--no-default-browser-check',
            '--start-maximized',
            '--disable-blink-features=AutomationControlled',
            '--proxy-server=http://127.0.0.1:7897',
            `--proxy-bypass-list=${PROXY_BYPASS}`
        ]
    })

    // 尽量抹掉自动化痕迹（阿里云验证码会检测 navigator.webdriver）
    await browser.defaultBrowserContext().overridePermissions('https://chat.z.ai', [])
    const pages = await browser.pages()
    const page = pages[0] || await browser.newPage()
    await page.evaluateOnNewDocument(() => {
        try {
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
        } catch (_) {}
    })
    await page.goto('https://chat.z.ai/', { waitUntil: 'domcontentloaded', timeout: 60_000 })

    const info = await page.evaluate(() => ({
        title: document.title,
        loggedIn: String(localStorage.getItem('token') || '').startsWith('eyJ')
    })).catch(() => null)
    console.log('页面已打开:', info ? `${info.title}（已登录=${info.loggedIn ? '是' : '否'}）` : '(信息读取失败)')
    console.log('')
    console.log('请在窗口里操作：')
    console.log('  1) 随便发一条消息（例如「你好」）')
    console.log('  2) 弹出滑块后拖动完成验证')
    console.log('  3) 看到正常回复后，直接关闭窗口')
    console.log('')
    console.log('等待窗口关闭…')

    await new Promise(resolve => browser.on('disconnected', resolve))
    console.log('窗口已关闭。现在可以重新启动服务：npm start')
}

main().catch(error => {
    console.error('启动失败:', error.message)
    process.exit(1)
})
