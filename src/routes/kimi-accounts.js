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

router.post('/kimi/startBinding', (req, res) => { const result = startKimiBinding(); res.status(result.ok ? 200 : 400).json(result) })
router.post('/kimi/confirmBinding', async (req, res) => {
    await pool.ready()
    const result = await confirmKimiLogin()
    res.status(result.ok ? 200 : 400).json(result)
})
router.post('/kimi/cancelBinding', (req, res) => { const result = cancelKimiBinding(); res.status(result.ok ? 200 : 400).json(result) })
router.get('/kimi/bindingStatus', (req, res) => res.json(getKimiBindingStatus()))

module.exports = router

