const express = require('express')
const axios = require('axios')
const router = express.Router()
const { adminKeyVerify } = require('../middlewares/authorization')
const { logger } = require('../utils/logger')
const { bridgeBaseUrl, bridgeHeaders, useBridge } = require('../providers/miora/models.js')
const { detectBrowserPath, describeState } = require('../providers/miora/auth-state.js')
const { startMioraBinding, cancelMioraBinding, getMioraBindingStatus } = require('../providers/miora/auth.js')

/**
 * miora 账号端点。
 *
 * miora 没有账号池（不像 qwen/kimi/minimax/z.ai 那样轮换多个账号），
 * 只需要维护「一份登录状态」，因此这里只有状态查询与绑定触发两组接口。
 *
 * 两种模式与 providers/miora/models.js 保持一致：
 *   - native（默认）：登录状态存本服务 data/miora-auth.json，绑定由本地 puppeteer 完成
 *   - bridge：配置了 MIORA_BRIDGE_URL 时，改为代理外部 Miora Bridge 的 /admin/* 接口
 */

router.use(adminKeyVerify)

const callBridge = (method, path, timeout) => {
    const base = bridgeBaseUrl()
    return axios.request({
        method,
        url: `${base}${path}`,
        proxy: false, // 本地服务，必须绕开系统代理
        timeout,
        headers: bridgeHeaders()
    }).then(response => response.data)
}

/** 桥接模式：把 Miora Bridge 的 /admin/auth 归一成统一结构 */
const bridgeAuthPayload = auth => ({
    status: auth?.status || 'idle',
    message: auth?.message || '',
    startedAt: auth?.started_at || null,
    finishedAt: auth?.finished_at || null,
    state: auth?.state || null
})

/** 桥接可达性 + 登录绑定状态 */
router.get('/miora/status', async (req, res) => {
    if (!useBridge()) {
        const binding = getMioraBindingStatus()
        return res.json({
            mode: 'native',
            bridgeUrl: '',
            // native 模式下「可用」= 本机有可驱动的 Chrome/Edge
            reachable: Boolean(detectBrowserPath()),
            health: null,
            auth: {
                status: binding.state,
                message: binding.message,
                startedAt: binding.startedAt,
                finishedAt: binding.finishedAt,
                state: describeState()
            }
        })
    }

    const bridgeUrl = bridgeBaseUrl()
    const [health, auth] = await Promise.all([
        callBridge('get', '/health', 15_000).catch(() => null),
        callBridge('get', '/admin/auth', 8_000).catch(() => null)
    ])
    const reachable = Boolean(health || auth)
    if (!reachable) logger.warn(`miora 桥接不可达：${bridgeUrl}`, 'MIORA')
    res.json({
        mode: 'bridge',
        bridgeUrl,
        reachable,
        health,
        auth: bridgeAuthPayload(auth)
    })
})

/** 触发一次登录绑定 */
router.post('/miora/bind', async (req, res) => {
    if (!useBridge()) {
        const result = await startMioraBinding()
        if (!result.ok) return res.status(409).json({ error: result.error })
        return res.json({
            status: result.state,
            message: result.message,
            startedAt: result.startedAt,
            finishedAt: result.finishedAt,
            state: describeState()
        })
    }

    try {
        const data = await callBridge('post', '/admin/bind', 20_000)
        res.json(bridgeAuthPayload(data))
    } catch (error) {
        logger.error('触发 miora 绑定失败', 'MIORA', '', error)
        res.status(Number(error?.response?.status) || 502).json({
            error: `无法连接 Miora Bridge（${bridgeBaseUrl()}）：${error.message}`
        })
    }
})

/** 取消进行中的绑定（关闭登录窗口） */
router.post('/miora/bind/cancel', async (req, res) => {
    if (!useBridge()) {
        const result = await cancelMioraBinding()
        if (!result.ok) return res.status(409).json({ error: result.error })
        return res.json({ status: 'cancelled', message: 'miora 绑定已取消', state: describeState() })
    }
    res.status(400).json({ error: '桥接模式下的绑定请到 Miora Bridge 控制台取消' })
})

module.exports = router
