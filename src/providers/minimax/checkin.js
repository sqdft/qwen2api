const { logger } = require('../../utils/logger')
const pool = require('./pool.js')
const { buildSignedRequest, doFetch } = require('./client.js')

const CHECK_RETRY_MS = 30 * 60 * 1000
// 对齐时点覆盖两种重置可能：站点按北京时间或 UTC 翻日（08:05/16:05 本地即 UTC 前后）
const FIXED_HOURS = [0, 8, 16]
const SIGNIN_STATUS_PATH = '/minimax-cloud/api/v1/signin/status'
const SIGNIN_CLAIM_PATH = '/minimax-cloud/api/v1/signin/claim'

// 与 pool.js 统计页同格式的本地日期 key，用于"今天签过没有"的判定
const todayKey = () => {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 签名请求签到接口，统一解析 base_resp 信封 */
const request = async (account, urlPath, method) => {
    try {
        const { url, bodyStr, headers } = buildSignedRequest(account, urlPath, method ? {} : null)
        const options = { headers, signal: AbortSignal.timeout(30_000) }
        if (method) { options.method = method; options.body = bodyStr }
        const response = await doFetch(url, options)
        const text = await response.text()
        let payload = null
        try { payload = JSON.parse(text) } catch (_) {}
        const code = Number(payload?.base_resp?.status_code ?? 0)
        if (response.status !== 200 || !payload || code !== 0) {
            return { ok: false, detail: `HTTP ${response.status} code=${code} ${text.slice(0, 140)}` }
        }
        return { ok: true, data: payload }
    } catch (error) {
        return { ok: false, detail: error.message }
    }
}

/**
 * 单账号签到：
 * ① GET status 找 is_today 的条目——status 3 = 今天已签，直接收工；
 * ② 未签则 POST claim——响应带 claim_result 即新签成功（points 为到账 Credits），
 *    只回 panel 不带 claim_result 说明刚刚被（网页端）签过，同样视为完成。
 */
const checkInOne = async account => {
    const result = { ok: false, already: false, points: 0, detail: '' }
    const statusRes = await request(account, SIGNIN_STATUS_PATH)
    if (!statusRes.ok) { result.detail = '查询签到状态失败: ' + statusRes.detail; return result }
    const today = (statusRes.data?.data?.days || []).find(day => day.is_today)
    if (today && Number(today.status) === 3) {
        result.ok = true; result.already = true
        result.detail = `今日已签（第 ${today.day_no} 天）`
        return result
    }
    const claimRes = await request(account, SIGNIN_CLAIM_PATH, 'POST')
    if (!claimRes.ok) { result.detail = '签到请求失败: ' + claimRes.detail; return result }
    const data = claimRes.data?.data || {}
    if (data.claim_result !== undefined) {
        result.ok = true; result.points = Number(data.points) || 0
        result.detail = `签到成功：第 ${data.day_no} 天 +${data.points} Credits`
    } else {
        result.ok = true; result.already = true
        result.detail = '今日已签（网页端已领）'
    }
    return result
}

/** 对单个账号立即签到（不看 lastDate，手动触发用） */
const checkInNow = async account => {
    const result = await checkInOne(account)
    pool.patchCheckin(account.id, {
        lastDate: result.ok ? todayKey() : '',
        lastPoints: result.points,
        lastResult: result.detail
    })
    if (result.ok) logger.success(`[自动签到] ${account.display_name}: ${result.detail}`, 'MINIMAX')
    else logger.warn(`[自动签到] ${account.display_name} 失败: ${result.detail}`, 'MINIMAX')
    return result
}

/** 跑一轮：只处理今天还没签成的账号（成功一次当天就收工，不再发任何请求） */
let running = false
const runDueCheckins = async () => {
    if (running) return
    running = true
    try {
        await pool.ready()
        const today = todayKey()
        const pending = pool.getEnabledAccounts().filter(account => account.token && account.checkin?.lastDate !== today)
        for (const account of pending) {
            await checkInNow(account)
            await sleep(1500)
        }
    } catch (_) {}
    running = false
}

// 全员签成 → 睡到下一个固定时点；有人没签成 → 30 分钟后重试
const msUntilNextFixed = () => {
    const now = new Date()
    for (const hour of FIXED_HOURS) {
        const next = new Date(now); next.setHours(hour, 5, 0, 0)
        if (next > now) return next - now
    }
    const next = new Date(now); next.setDate(next.getDate() + 1); next.setHours(FIXED_HOURS[0], 5, 0, 0)
    return next - now
}

let schedulerTimer = null
const armScheduler = async () => {
    if (schedulerTimer) { clearTimeout(schedulerTimer); schedulerTimer = null }
    await runDueCheckins()
    const today = todayKey()
    const pending = pool.getEnabledAccounts().some(account => account.token && account.checkin?.lastDate !== today)
    const delay = pending ? CHECK_RETRY_MS : msUntilNextFixed()
    schedulerTimer = setTimeout(() => { armScheduler().catch(() => {}) }, delay)
    schedulerTimer.unref?.()
    logger.info(pending
        ? `[自动签到] 还有账号未签成，${CHECK_RETRY_MS / 60_000} 分钟后重试`
        : `[自动签到] 今日全部完成，下次检查 ${new Date(Date.now() + delay).toLocaleString('zh-CN')}`, 'MINIMAX')
}

const startCheckinScheduler = () => {
    if (schedulerTimer) return { ok: true, message: '签到调度器已在运行' }
    logger.info('MiniMax 自动签到：启动立即检查（主机制）；服务持续运行时 00:05/08:05/16:05 补充对齐；未签成 30 分钟重试', 'MINIMAX')
    armScheduler().catch(() => {})
    return { ok: true }
}

module.exports = { checkInOne, checkInNow, runDueCheckins, startCheckinScheduler }
