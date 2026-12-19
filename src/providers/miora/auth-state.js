const fs = require('fs')
const path = require('path')
const os = require('os')
const { logger } = require('../../utils/logger')

/**
 * miora 登录凭证（Cookie + localStorage）的读写。
 *
 * 文件格式与 Miora Bridge 的 miora_auth_state.json 保持一致，
 * 既便于首次直接从它那里导入，也方便两边互换排查。
 */

const AUTH_STATE_FILE = path.join(__dirname, '../../../data/miora-auth.json')

/** Miora Bridge 的凭证位置：仅用于首次导入，不做运行时依赖 */
const LEGACY_STATE_FILE = path.join(
    process.env.LOCALAPPDATA || os.homedir(),
    'MioraBridge',
    'miora_auth_state.json'
)

// 已登录的 miora 页面必定带有其中之一
const LOGIN_COOKIE = 'authToken'
const LOGIN_STORAGE_KEY = 'authToken'

const BROWSER_CANDIDATES = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
]

const detectBrowserPath = () => BROWSER_CANDIDATES.find(candidate => {
    try { return candidate && fs.existsSync(candidate) } catch (_) { return false }
}) || null

const readJson = file => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (_) { return null }
}

const isValidState = state => Boolean(state && Array.isArray(state.cookies))

const hasToken = state => {
    if (!isValidState(state)) return false
    if (state.cookies.some(cookie => cookie && cookie.name === LOGIN_COOKIE)) return true
    const storage = state.local_storage || {}
    return Object.values(storage).some(values =>
        values && typeof values === 'object' && values[LOGIN_STORAGE_KEY]
    )
}

const saveAuthState = state => {
    try {
        fs.mkdirSync(path.dirname(AUTH_STATE_FILE), { recursive: true })
        const temporary = `${AUTH_STATE_FILE}.${process.pid}.tmp`
        fs.writeFileSync(temporary, JSON.stringify(state, null, 2))
        fs.renameSync(temporary, AUTH_STATE_FILE)
        return true
    } catch (error) {
        logger.error(`保存 miora 登录凭证失败: ${error.message}`, 'MIORA')
        return false
    }
}

/**
 * 读取本服务的凭证。若本地还没有，则尝试从 Miora Bridge 导入一次并落盘，
 * 这样从旧方案迁移过来时不需要重新登录。
 */
const loadAuthState = () => {
    const own = readJson(AUTH_STATE_FILE)
    if (isValidState(own)) return own
    const legacy = readJson(LEGACY_STATE_FILE)
    if (isValidState(legacy)) {
        saveAuthState(legacy)
        logger.info('已从 Miora Bridge 导入 miora 登录凭证', 'MIORA')
        return legacy
    }
    return null
}

/** 凭证摘要，供控制台与 /api/miora/status 展示 */
const describeState = () => {
    const state = readJson(AUTH_STATE_FILE)
    if (!isValidState(state)) {
        return { exists: false, saved_at: null, cookies: 0, has_token: false, source_url: null, path: AUTH_STATE_FILE }
    }
    return {
        exists: true,
        saved_at: state.saved_at || null,
        cookies: state.cookies.length,
        has_token: hasToken(state),
        source_url: state.source_url || null,
        path: AUTH_STATE_FILE
    }
}

module.exports = {
    AUTH_STATE_FILE,
    LEGACY_STATE_FILE,
    LOGIN_COOKIE,
    LOGIN_STORAGE_KEY,
    detectBrowserPath,
    loadAuthState,
    saveAuthState,
    hasToken,
    describeState
}
