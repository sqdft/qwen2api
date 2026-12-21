const express = require('express')
const router = express.Router()
const { adminKeyVerify } = require('../middlewares/authorization')
const pool = require('../providers/kimi/pool.js')
const { startKimiBinding, confirmKimiLogin, cancelKimiBinding, getKimiBindingStatus } = require('../providers/kimi/auth.js')

router.use(adminKeyVerify)

router.get('/kimi/getAllAccounts', async (req, res) => {
    await pool.ready()
    const health = pool.getHealthStats()
    res.json({ data: health.accounts, total: health.total, available: health.available, disabled: health.disabled })
})

router.get('/kimi/health', async (req, res) => {
    await pool.ready()
    res.json(pool.getHealthStats())
})

router.post('/kimi/addAccount', async (req, res) => {
    await pool.ready()
    const { refreshToken, token, email, displayName } = req.body || {}
    const result = pool.addRefreshToken(refreshToken || token, { email, displayName, source: 'manual' })
    res.status(result.ok ? 200 : 400).json(result)
})

router.post('/kimi/updateAccount', async (req, res) => {
    await pool.ready()
    const { id, email, refreshToken, token } = req.body || {}
    const result = pool.updateRefreshToken(id || email, refreshToken || token)
    res.status(result.ok ? 200 : 400).json(result)
})

router.post('/kimi/deleteAccount', async (req, res) => {
    await pool.ready()
    const result = pool.removeAccount(req.body?.id || req.body?.email)
    res.status(result.ok ? 200 : 404).json(result)
})

router.post('/kimi/toggleAccount', async (req, res) => {
    await pool.ready()
    const result = pool.setEnabled(req.body?.id || req.body?.email, req.body?.enabled)
    res.status(result.ok ? 200 : 404).json(result)
})

router.post('/kimi/resetAccount', async (req, res) => {
    await pool.ready()
    const result = pool.clearCooldown(req.body?.id || req.body?.email)
    res.status(result.ok ? 200 : 404).json(result)
})

router.post('/kimi/probeAccount', async (req, res) => {
    await pool.ready()
    const id = req.body?.id || req.body?.email
    const account = pool.getAllAccounts().find(item => item.id === id || item.email === id)
    if (!account) return res.status(404).json({ ok: false, error: 'Kimi 账号不存在' })
    const enabled = account.enabled !== false
    const now = Date.now()
    const cooldownEndsAt = pool.cooldowns?.get?.(account.id) || null
    const inCooldown = Boolean(cooldownEndsAt && cooldownEndsAt > now)
    const hasToken = Boolean(account.refreshToken || account.accessToken)
    const checks = [
        { name: 'enabled', ok: enabled, detail: enabled ? '账号已启用' : '账号已被手动停用' },
        { name: 'token', ok: hasToken, detail: hasToken ? 'refresh token 存在' : '缺少 refresh token' }
    ]
    if (inCooldown) checks.push({ name: 'cooldown', ok: false, detail: `处于冷却期，剩余 ${Math.ceil((cooldownEndsAt - now) / 1000)} 秒` })
    res.json({ ok: true, id: account.id, email: account.email || null, enabled, available: checks.every(c => c.ok), checks })
})

router.post('/kimi/startBinding', (req, res) => { const result = startKimiBinding(); res.status(result.ok ? 200 : 400).json(result) })
router.post('/kimi/confirmBinding', async (req, res) => {
    await pool.ready()
    const result = await confirmKimiLogin()
    res.status(result.ok ? 200 : 400).json(result)
})
router.post('/kimi/cancelBinding', (req, res) => { const result = cancelKimiBinding(); res.status(result.ok ? 200 : 400).json(result) })
router.get('/kimi/bindingStatus', (req, res) => res.json(getKimiBindingStatus()))

module.exports = router

