const express = require('express')
const router = express.Router()
const { adminKeyVerify } = require('../middlewares/authorization')
const { logger } = require('../utils/logger')
const pool = require('../providers/zai/pool.js')
const { wafBreaker } = require('../providers/zai/client.js')
const { scrapeZaiFeVersion, getZaiFeVersion, getZaiPacContent } = require('../providers/zai/protocol.js')
const { startZaiBinding, confirmZaiLogin, cancelZaiBinding, getZaiBindingStatus } = require('../providers/zai/auth.js')

/**
 * 绑定/会话浏览器的 PAC 分流脚本（无需鉴权——浏览器拉取 PAC 不会带密钥头；
 * 内容仅含本机代理地址，无敏感信息）
 */
router.get('/binding.pac', (req, res) => {
    res.type('application/x-ns-proxy-autoconfig').send(getZaiPacContent())
})

/**
 * z.ai 账号管理端点（独立于 qwen 的 /api/accounts*）
 * 凭据来源：
 *   1. 官方 OAuth 绑定（startBinding → 用户在自己浏览器完成登录 → 轮询自动入池）
 *   2. 手动导入 JWT（浏览器登录 chat.z.ai 后从 localStorage/cookie 提取）
 */

// token 掩码：JWT 等同于账号凭证，不明文回传（对齐 qwen 的 maskAccountToken 策略）
const TOKEN_MASK = '••••••••'

const maskAccount = (account) => ({
    email: account.email,
    displayName: account.display_name,
    token: account.token ? TOKEN_MASK : '',
    enabled: account.enabled !== false,
    expires: account.expires,
    source: account.source || 'manual',
    stats: account.stats || { chat: { input: 0, output: 0 } },
    createdAt: account.createdAt || null
})

/** 列表 + 健康状态 */
router.get('/getAllAccounts', adminKeyVerify, async (req, res) => {
    await pool.ready()
    const health = pool.getHealthStats()
    const byEmail = new Map(health.accounts.map(item => [item.email, item]))
    res.json({
        total: health.total,
        available: health.available,
        inCooldown: health.inCooldown,
        wafBlocked: wafBreaker.isBlocked(),
        feVersion: getZaiFeVersion(),
        data: pool.getAllAccounts().map(account => ({
            ...maskAccount(account),
            status: byEmail.get(account.email)?.status || null
        }))
    })
})

/** 导入账号（手动粘贴 JWT） */
router.post('/setAccount', adminKeyVerify, async (req, res) => {
    await pool.ready()
    const { token, displayName } = req.body || {}
    if (!token || typeof token !== 'string' || token.trim().length < 20) {
        return res.status(400).json({ error: 'token 不能为空（z.ai JWT）' })
    }
    const result = pool.addAccount(token, displayName)
    if (!result.ok) {
        return res.status(result.error?.includes('已存在') ? 409 : 400).json({ error: result.error })
    }
    res.json({ message: 'z.ai 账号导入成功', email: result.account.email })
})

/** 启用 / 停用账号 */
router.post('/toggleAccount', adminKeyVerify, async (req, res) => {
    await pool.ready()
    const { email, enabled } = req.body || {}
    if (!email) return res.status(400).json({ error: 'email 不能为空' })
    const result = pool.setEnabled(email, enabled)
    res.status(result.ok ? 200 : 404).json(result)
})

/** 清除账号冷却 / 风控标记 */
router.post('/resetAccount', adminKeyVerify, async (req, res) => {
    await pool.ready()
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ error: 'email 不能为空' })
    const result = pool.resetFailures(email)
    res.status(result.ok ? 200 : 404).json(result)
})

/** 更新账号 token（过期后重新粘贴） */
router.post('/updateAccountToken', adminKeyVerify, async (req, res) => {
    await pool.ready()
    const { email, token } = req.body || {}
    if (!email || !token) {
        return res.status(400).json({ error: 'email 和 token 不能为空' })
    }
    const result = pool.updateAccountToken(email, token)
    if (!result.ok) {
        return res.status(result.error === '账号不存在' ? 404 : 400).json({ error: result.error })
    }
    res.json({ message: 'token 更新成功', email })
})

/** 轻量探测：校验 JWT 是否存在且未过期，不发上游请求 */
router.post('/probeAccount', adminKeyVerify, async (req, res) => {
    await pool.ready()
    const { email } = req.body || {}
    if (!email) return res.status(400).json({ ok: false, error: 'email 不能为空' })
    const account = pool.getAllAccounts().find(acc => acc.email === email)
    if (!account) return res.status(404).json({ ok: false, error: '账号不存在' })
    const now = Date.now()
    const expired = Boolean(account.expires) && Number(account.expires) * 1000 <= now
    const enabled = account.enabled !== false
    res.json({
        ok: true,
        email,
        enabled,
        tokenExpired: expired,
        available: enabled && !expired,
        checks: [
            { name: 'enabled', ok: enabled, detail: enabled ? '账号已启用' : '账号已被手动停用' },
            { name: 'token', ok: !expired, detail: expired ? 'JWT 已过期，请更新 token' : 'JWT 未过期' }
        ]
    })
})

/** 删除账号 */
router.delete('/deleteAccount', adminKeyVerify, async (req, res) => {
    await pool.ready()
    const { email } = req.body || {}
    if (!email) {
        return res.status(400).json({ error: 'email 不能为空' })
    }
    const result = pool.removeAccount(email)
    if (!result.ok) {
        return res.status(404).json({ error: result.error })
    }
    res.json({ message: 'z.ai 账号删除成功' })
})

/**
 * 重新探测 fe-version（上游改版导致 WAF 拦截时用）
 * 抓取站点首页 HTML 中的 prod-fe-x.y.z，成功后写回运行时配置
 */
router.post('/refreshFeVersion', adminKeyVerify, async (req, res) => {
    try {
        const version = await scrapeZaiFeVersion()
        if (!version) {
            return res.status(502).json({ error: '未能从 z.ai 首页抓取到版本号' })
        }
        const config = require('../config/index.js')
        config.zaiFeVersion = version
        logger.success(`z.ai fe-version 已更新: ${version}`, 'ZAI')
        res.json({ message: 'fe-version 更新成功', feVersion: version })
    } catch (error) {
        logger.error('刷新 fe-version 失败', 'ZAI', '', error)
        res.status(500).json({ error: error.message })
    }
})

/** 手动清除 WAF 熔断（确认 IP 已解封时用） */
router.post('/clearWafBlock', adminKeyVerify, async (req, res) => {
    wafBreaker.recordSuccess()
    res.json({ message: 'WAF 熔断已清除' })
})

/**
 * 启动绑定：弹出独立登录窗口并自动轮询网页凭据。
 * 前端轮询 /zaiBindingStatus 获取进度；真实账号登录后自动入池。
 */
router.post('/startBinding', adminKeyVerify, async (req, res) => {
    await pool.ready()
    try {
        const result = await startZaiBinding()
        if (!result.ok) {
            return res.status(409).json({ error: result.error })
        }
        res.json({ message: '绑定会话已启动', ...getZaiBindingStatus() })
    } catch (error) {
        // Express 4 不会捕获 async 路由的 rejection，必须显式兜底，否则请求挂起
        logger.error('startBinding 路由异常', 'ZAI', '', error)
        res.status(500).json({ error: `启动绑定失败: ${error.message}` })
    }
})

/**
 * 兼容旧版面板的手动确认入口；当前绑定流程会自动检测并入池。
 */
router.post('/confirmBinding', adminKeyVerify, async (req, res) => {
    await pool.ready()
    try {
        const result = await confirmZaiLogin()
        if (!result.ok) {
            return res.status(409).json({ error: result.error })
        }
        res.json({ message: '绑定成功', email: result.email, ...getZaiBindingStatus() })
    } catch (error) {
        logger.error('confirmBinding 路由异常', 'ZAI', '', error)
        res.status(500).json({ error: `绑定确认失败: ${error.message}` })
    }
})

/** 绑定会话状态（前端 2s 轮询） */
router.get('/zaiBindingStatus', adminKeyVerify, async (req, res) => {
    res.json(getZaiBindingStatus())
})

/** 取消进行中的绑定会话（关闭浏览器窗口） */
router.post('/cancelBinding', adminKeyVerify, async (req, res) => {
    const result = await cancelZaiBinding()
    if (!result.ok) {
        return res.status(409).json({ error: result.error })
    }
    res.json({ message: '绑定已取消' })
})

module.exports = router
