const express = require('express')
const router = express.Router()
const { adminKeyVerify } = require('../middlewares/authorization')
const pool = require('../providers/minimax/pool.js')
const { parseHar } = require('../providers/minimax/har.js')
const { startMinimaxBinding, confirmMinimaxLogin, cancelMinimaxBinding, getMinimaxBindingStatus, openMinimaxWeb, cleanupProfileDir } = require('../providers/minimax/auth.js')
const { prepareAccount } = require('../providers/minimax/client.js')
const { logger } = require('../utils/logger')

router.use(adminKeyVerify)

router.get('/minimax/getAllAccounts', async (req, res) => {
    await pool.ready()
    const health = pool.getHealthStats()
    res.json({ data: health.accounts, total: health.total, available: health.available, disabled: health.disabled })
})

router.get('/minimax/health', async (req, res) => {
    await pool.ready()
    res.json(pool.getHealthStats())
})

router.post('/minimax/addAccount', async (req, res) => {
    await pool.ready()
    const { token, email, displayName, identity } = req.body || {}
    const result = pool.addAccount(token, { ...(identity || {}), email, displayName, source: 'manual' })
    res.status(result.ok ? 200 : 400).json(result)
})

// HAR 导入：从用户自己浏览器导出的 HAR 里提取 token 与全部签名参数（参考项目的标准绑定路径）
router.post('/minimax/importHar', async (req, res) => {
    await pool.ready()
    const { har, email, displayName } = req.body || {}
    if (!har) return res.status(400).json({ ok: false, error: '缺少 HAR 内容' })
    const parsed = parseHar(har)
    if (parsed.error) return res.status(400).json({ ok: false, error: parsed.error })
    const result = pool.addAccount(parsed.identity.token, { ...parsed.identity, email, displayName, source: 'har' })
    if (!result.ok) return res.status(400).json(result)
    res.json({ ...result, missing: parsed.missing || [] })
})

// 令牌导入后立刻跑准备序列：/v1/api/user/info 拿 realUserID，agent 列表拿 agentId
router.post('/minimax/prepare', async (req, res) => {
    try {
        await pool.ready()
        const account = pool.getAllAccounts().find(item => item.id === req.body?.id)
        if (!account) return res.status(404).json({ ok: false, error: 'MiniMax 账号不存在' })
        const info = await prepareAccount(account)
        res.json({ ok: true, account: pool.getPublicAccounts().find(item => item.id === account.id), info })
    } catch (error) {
        res.status(502).json({ ok: false, error: error.message })
    }
})

router.post('/minimax/deleteAccount', async (req, res) => {
    await pool.ready()
    const result = pool.removeAccount(req.body?.id)
    if (result.ok) cleanupProfileDir(result.removedProfileDir)
    res.status(result.ok ? 200 : 404).json(result)
})

// 用账号专属 profile 打开 MiniMax 网页窗口（保留登录态，供每天签到领额度；打开前自动清缓存）
router.post('/minimax/openWeb', async (req, res) => {
    const result = await openMinimaxWeb(String(req.body?.id || ''))
    res.status(result.ok ? 200 : 400).json(result)
})

// 手动立即签到（不传 id = 全部账号跑一遍）
router.post('/minimax/checkIn', async (req, res) => {
    try {
        await pool.ready()
        const { checkInNow } = require('../providers/minimax/checkin.js')
        const targets = req.body?.id
            ? pool.getAllAccounts().filter(account => account.id === req.body.id)
            : pool.getEnabledAccounts()
        if (!targets.length) return res.status(404).json({ ok: false, error: '没有可签到的 MiniMax 账号' })
        const results = []
        for (const account of targets) {
            const result = await checkInNow(account)
            results.push({ id: account.id, name: account.display_name, ...result })
        }
        res.json({ ok: results.some(item => item.ok), results })
    } catch (error) {
        logger.error('MiniMax checkIn 异常', 'MINIMAX', '', error)
        res.status(502).json({ ok: false, error: error.message })
    }
})

router.post('/minimax/toggleAccount', async (req, res) => {
    await pool.ready()
    const result = pool.setEnabled(req.body?.id, req.body?.enabled)
    res.status(result.ok ? 200 : 404).json(result)
})

router.post('/minimax/resetAccount', async (req, res) => {
    await pool.ready()
    const result = pool.clearCooldown(req.body?.id)
    res.status(result.ok ? 200 : 404).json(result)
})

router.post('/minimax/probeAccount', async (req, res) => {
    await pool.ready()
    const account = pool.getAllAccounts().find(item => item.id === req.body?.id)
    if (!account) return res.status(404).json({ ok: false, error: 'MiniMax 账号不存在' })
    const enabled = account.enabled !== false
    const now = Date.now()
    const cooldownEndsAt = pool.cooldowns?.get?.(account.id) || null
    const inCooldown = Boolean(cooldownEndsAt && cooldownEndsAt > now)
    const checks = [
        { name: 'enabled', ok: enabled, detail: enabled ? '账号已启用' : '账号已被手动停用' },
        { name: 'token', ok: Boolean(account.token), detail: account.token ? 'token 存在' : '缺少 token' },
        { name: 'identity', ok: Boolean(account.agentId || account.userId), detail: account.agentId ? 'agentId 已就绪' : '尚未准备（可点击准备）' }
    ]
    if (inCooldown) checks.push({ name: 'cooldown', ok: false, detail: `处于冷却期，剩余 ${Math.ceil((cooldownEndsAt - now) / 1000)} 秒` })
    res.json({ ok: true, id: account.id, email: account.email || null, enabled, available: checks.every(c => c.ok), checks })
})

router.post('/minimax/startBinding', (req, res) => { const result = startMinimaxBinding(); res.status(result.ok ? 200 : 400).json(result) })
router.post('/minimax/confirmBinding', async (req, res) => {
    try {
        await pool.ready()
        const result = await confirmMinimaxLogin()
        res.status(result.ok ? 200 : 400).json(result)
    } catch (error) {
        logger.error('MiniMax confirmBinding 异常', 'MINIMAX', '', error)
        res.status(502).json({ ok: false, error: error.message })
    }
})
router.post('/minimax/cancelBinding', (req, res) => { const result = cancelMinimaxBinding(); res.status(result.ok ? 200 : 400).json(result) })
router.get('/minimax/bindingStatus', (req, res) => res.json(getMinimaxBindingStatus()))

module.exports = router
