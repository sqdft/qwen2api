// MiniMax HAR 导入解析：从用户自己浏览器导出的 HAR 里提取签名所需的全部运行时参数
// （与参考项目 har_parser.py 的思路一致：参数就躺在每条 API 请求的 URL 查询串里）

const REQUIRED_HINTS = {
    token: 'token（JWT）',
    agentId: 'agentId',
    uuid: 'uuid（UNIQUE_USER_ID）',
    deviceId: 'deviceId（tab_device_id）'
}

/** 从 HAR JSON（对象或字符串）提取 MiniMax 账号身份信息 */
const parseHar = har => {
    let log
    try { log = typeof har === 'string' ? JSON.parse(har) : har } catch (_) { return { error: 'HAR 内容不是合法 JSON，请重新导出' } }
    const entries = log?.log?.entries || log?.entries || []
    if (!Array.isArray(entries.length === 0 ? [] : entries) || !entries.length) return { error: 'HAR 里没有请求记录，请确认导出的是 Network 面板的完整 HAR' }

    const identity = {}
    let agentId = ''
    let sampledUrl = ''

    for (const entry of entries) {
        let rawUrl = entry?.request?.url || ''
        if (!rawUrl) continue
        let decoded = rawUrl
        // HAR 里的 URL 可能被转义过，尽量还原再解析
        for (let i = 0; i < 2 && /%3A|%2F|%3F|%26|%3D/i.test(decoded); i++) {
            try { decoded = decodeURIComponent(decoded) } catch (_) { break }
        }
        // agentId：建会话请求 /minimax-cloud/api/v1/agent/{id}/session（旧版为 /archon/api/v1/agent/{id}/session）
        if (!agentId) {
            const agentMatch = decoded.match(/\/(?:minimax-cloud|archon)\/api\/v1\/agent\/([A-Za-z0-9_-]{6,})\/session/)
            if (agentMatch) agentId = agentMatch[1]
        }
        // 只解析 Agent API 请求的查询串
        if (!decoded.includes('/minimax-cloud/api/v1/') && !decoded.includes('/archon/api/v1/') && !decoded.includes('device_platform=web')) continue
        let url
        try { url = new URL(decoded) } catch (_) { continue }
        const get = key => (url.searchParams.get(key) || '').trim()
        identity.token = identity.token || get('token')
        identity.uuid = identity.uuid || get('uuid')
        identity.deviceId = identity.deviceId || get('device_id')
        identity.userId = identity.userId || Number(get('user_id')) || 0
        identity.opTicket = identity.opTicket || get('op_ticket')
        identity.screenWidth = identity.screenWidth || Number(get('screen_width')) || 0
        identity.screenHeight = identity.screenHeight || Number(get('screen_height')) || 0
        identity.deviceMemory = identity.deviceMemory || Number(get('device_memory')) || 0
        identity.cpuCoreNum = identity.cpuCoreNum || Number(get('cpu_core_num')) || 0
        identity.browserLanguage = identity.browserLanguage || get('browser_language')
        identity.browserPlatform = identity.browserPlatform || get('browser_platform')
        if (!sampledUrl && identity.token) sampledUrl = decoded.slice(0, 120)
    }

    // token 兜底：请求头里的 token 字段
    if (!identity.token) {
        for (const entry of entries) {
            const headers = entry?.request?.headers || []
            const found = headers.find(header => String(header?.name || '').toLowerCase() === 'token')
            if (found?.value && /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/.test(found.value.trim())) { identity.token = found.value.trim(); break }
        }
    }

    if (!identity.token) return { error: 'HAR 里没有找到 token。请确认导出 HAR 前已在 MiniMax Agent 页面发过消息（token 在请求 URL 的查询参数里）' }

    const full = { ...identity, agentId }
    const missing = Object.entries(REQUIRED_HINTS)
        .filter(([key]) => key !== 'token' && !full[key])
        .map(([key]) => REQUIRED_HINTS[key])
    if (!agentId) missing.push('agentId（HAR 里没有 /agent/{id}/session 请求，请在 Agent 会话页发一条消息后重新导出）')

    return { identity: full, missing }
}

module.exports = { parseHar }
