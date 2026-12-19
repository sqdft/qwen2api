const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const zlib = require('zlib')
const axios = require('axios')
const { getProxyAgent } = require('../../utils/proxy-helper')
const { logger } = require('../../utils/logger')

/**
 * z.ai 网页聊天的人机验证参数（captcha_verify_param）生成 —— 纯 HTTP 移植
 *
 * 背景：chat.z.ai /api/v2/chat/completions 强制校验该参数，参数只能由
 * 阿里云验证码体系签发。本文件逐行移植参考项目 GLM-Free-API 的
 * internal/zbridge/captcha.go（InitCaptchaV3 → arg → 轨迹 aliHash →
 * zlib → encrypt → VerifyCaptchaV3），运行时不依赖浏览器。
 *
 * 每生成一个参数消耗一个"设备 token"（由 token-collector 采集自
 * chat.z.ai 页面的 window.z_um.getToken()），token 池见 token-pool.js。
 */

// 阿里云验证码 OpenAPI 常量（chat.z.ai 前端内置，对齐参考项目 config.go）
const ACCESS_KEY = 'LTAI5tSEBwYMwVKAQGpxmvTd'
const SECRET_KEY = 'YSKfst7GaVkXwZYvVihJsKF9r89koz'
const SCENE_ID = 'didk33e0'
const INIT_URL = 'https://no8xfe.captcha-open-southeast.aliyuncs.com/'
const VERIFY_URL = 'https://no8xfe-verify.captcha-open-southeast.aliyuncs.com/'
// z.ai 前端 SDK 请求中携带的固定应用 ID（缺失触发 F017 疑似攻击拒绝）
const AADUANE_ID = '111jdk439dJJIjd023823201'
// 设备数据（前端 SDK 生成的加密设备指纹，采集流程写入；缺失同样触发 F017）
const DEVICE_DATA_FILE = path.join(__dirname, '../../../data/zai-captcha-devicedata.json')
const getDeviceData = () => {
    try { return JSON.parse(fs.readFileSync(DEVICE_DATA_FILE, 'utf8')).deviceData || null } catch (_) { return null }
}

// RC4 变体置换表与密钥（对齐 captcha.go）
const ARG_PERM_TABLE = [
    32, 50, 10, 51, 6, 44, 37, 16, 46, 11, 62, 19, 43, 25, 23, 30,
    60, 33, 53, 34, 7, 26, 12, 48, 5, 2, 20, 4, 61, 13, 47, 49,
    18, 29, 27, 22, 1, 17, 39, 56, 41, 38, 55, 31, 15, 58, 52, 40,
    8, 57, 45, 35, 59, 36, 42, 54, 63, 3, 24, 28, 14, 9, 0, 21
]
const ARG_CONSTANT = '4xrihv8zb8tf1mfj'
const ENCRYPT_KEY = '3e627e1b4c63f913'

const HEX_UPPER = '0123456789ABCDEF'
const HEX_LOWER = '0123456789abcdef'
const SAFE_TABLE = (() => {
    const set = new Set()
    for (let i = 0; i < 256; i++) {
        const c = i
        if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
            c === 45 || c === 95 || c === 46 || c === 126) set.add(c)
    }
    return set
})()

/** RFC3986 百分号编码（大写十六进制，对齐 Go urlEncode） */
const urlEncode = (s) => {
    const bytes = Buffer.from(String(s), 'utf-8')
    let out = ''
    for (const byte of bytes) {
        if (SAFE_TABLE.has(byte)) out += String.fromCharCode(byte)
        else out += '%' + HEX_UPPER[byte >> 4] + HEX_UPPER[byte & 0x0F]
    }
    return out
}

const getTimestampUTC = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')

const hmacSHA1 = (key, msg) => crypto.createHmac('sha1', key).update(msg).digest()

/** 阿里云 OpenAPI 签名（对齐 Go generateSignature） */
const generateSignature = (params, secretKey) => {
    const canonical = Object.keys(params).sort()
        .map(k => `${urlEncode(k)}=${urlEncode(params[k])}`)
        .join('&')
    const stringToSign = 'POST&' + urlEncode('/') + '&' + urlEncode(canonical)
    return hmacSHA1(Buffer.from(secretKey + '&'), stringToSign).toString('base64')
}

const buildQueryString = (params) => Object.keys(params).sort()
    .map(k => `${urlEncode(k)}=${urlEncode(params[k])}`)
    .join('&')

/**
 * RC4 变体流密码（KSA + PRGA，对齐 Go generateArg / encrypt ——
 * 两者结构相同，仅密钥不同；置换表按值拷贝，每次调用互不影响）
 */
const rc4Like = (inputBytes, keyStr) => {
    const r = [...ARG_PERM_TABLE]
    const n = keyStr
    const rlen = 64
    let i = 0
    let j = 0
    while (i < rlen) {
        j = (((i + j + r[i] + r[j]) >> 1) + n.charCodeAt(i % n.length)) & (rlen - 1)
        if (i !== j) {
            const t = r[i]
            r[i] = r[j]
            r[j] = t
        }
        i++
    }
    const t = []
    let e = 0
    let a = 0
    for (let idx = 0; idx < inputBytes.length; idx++) {
        a = ((e ^ a) + (r[e] ^ r[a])) & (rlen - 1)
        if (e !== a) {
            const tmp = r[e]
            r[e] = r[a]
            r[a] = tmp
        }
        let m = inputBytes[idx]
        m = m + e + r[e] - a - r[a]
        m = m ^ (r[e] + r[a])
        m = m ^ r[(r[e] + r[a]) & (rlen - 1)]
        m = m & 255
        t.push(m)
        e = (e + 1) & (rlen - 1)
    }
    return Buffer.from(t)
}

const generateArg = (certifyID) => rc4Like(Buffer.from(certifyID, 'latin1'), ARG_CONSTANT).toString('base64')

/** 自定义 16 字节状态哈希（对齐 Go aliHash，输入为 ASCII） */
const aliHash = (inputStr, saltStr) => {
    const o = inputStr
    const r = saltStr
    const aLen = o.length
    const m = r.length
    const e = new Array(16)
    for (let i = 0; i < 16; i++) e[i] = (i << 4) + (i % 16)
    const f = 16
    let i = 0
    let j = 0
    while (i < f) {
        j = (((i + j + e[i] + e[j]) >> 1) + r.charCodeAt(i % m)) & (f - 1)
        const t = e[i]
        e[i] = e[j]
        e[j] = t
        i++
    }
    let p = 0
    let q = 0
    let idx = 0
    while (idx < aLen) {
        q = ((p ^ q) + (e[p] ^ e[q])) & (f - 1)
        const t = e[p]
        e[p] = e[q]
        e[q] = t
        let C = o.charCodeAt(idx) & 255
        C = (C + p + q) ^ e[p] ^ e[q]
        C = C & 255
        e[p] = C
        p = (p + 1) & (f - 1)
        idx++
    }
    for (let step = 0; step < 2 * f; step++) {
        const pos = step % f
        if (pos !== 0) e[pos] ^= e[pos - 1]
        else e[0] ^= e[f - 1]
    }
    let out = ''
    for (let k = 0; k < 16; k++) {
        out += HEX_LOWER[(e[k] >> 4) & 0xF]
        out += HEX_LOWER[e[k] & 0xF]
    }
    return out
}

const encrypt = (plaintext) => rc4Like(plaintext, ENCRYPT_KEY).toString('base64')

const httpPostForm = async (url, body) => {
    const proxyAgent = getProxyAgent()
    const response = await axios.post(url, body, {
        timeout: 20000,
        validateStatus: () => true,
        ...(proxyAgent && { httpsAgent: proxyAgent, proxy: false }),
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' }
    })
    return typeof response.data === 'string' ? response.data : JSON.stringify(response.data)
}

/** InitCaptchaV3 → CertifyID */
const initCaptcha = async (aaduane) => {
    const params = {
        Action: 'InitCaptchaV3',
        Format: 'JSON',
        Language: 'cn',
        Mode: 'popup',
        SceneId: SCENE_ID,
        SignatureMethod: 'HMAC-SHA1',
        SignatureNonce: crypto.randomUUID(),
        SignatureVersion: '1.0',
        Timestamp: getTimestampUTC(),
        UpLang: 'true',
        ...(aaduane ? { AaduaneId: aaduane } : {}),
        ...(getDeviceData() ? { DeviceData: getDeviceData() } : {}),
        Version: '2023-03-05'
    }
    params.Signature = generateSignature(params, SECRET_KEY)
    const resp = await httpPostForm(INIT_URL, buildQueryString(params))
    let parsed = null
    try { parsed = JSON.parse(resp) } catch (_) { throw new Error(`InitCaptchaV3 响应解析失败: ${String(resp).slice(0, 120)}`) }
    if (!parsed || !parsed.CertifyId) throw new Error(`InitCaptchaV3 未返回 CertifyId: ${String(resp).slice(0, 120)}`)
    return parsed.CertifyId
}

/** VerifyCaptchaV3 → 最终 captcha_verify_param */
const verifyCaptcha = async (certifyID, dataValue, deviceToken, aaduane) => {
    const cvpJSON = JSON.stringify({
        certifyId: certifyID,
        data: dataValue,
        deviceToken,
        sceneId: SCENE_ID
    })
    const params = {
        Action: 'VerifyCaptchaV3',
        Format: 'JSON',
        SignatureMethod: 'HMAC-SHA1',
        SignatureVersion: '1.0',
        Timestamp: getTimestampUTC(),
        Version: '2023-03-05',
        SceneId: SCENE_ID,
        CertifyId: certifyID,
        CaptchaVerifyParam: cvpJSON,
        SignatureNonce: crypto.randomUUID(),
        ...(aaduane ? { AaduaneId: aaduane } : {})
    }
    params.Signature = generateSignature(params, SECRET_KEY)
    const resp = await httpPostForm(VERIFY_URL, buildQueryString(params))
    let parsed = null
    try { parsed = JSON.parse(resp) } catch (_) { throw new Error(`VerifyCaptchaV3 响应解析失败: ${String(resp).slice(0, 120)}`) }
    if (parsed.Success && parsed.Result && parsed.Result.VerifyResult) {
        const st = parsed.Result.securityToken
        const ci = parsed.Result.certifyId
        if (st && ci) {
            return Buffer.from(JSON.stringify({
                certifyId: ci,
                isSign: true,
                sceneId: SCENE_ID,
                securityToken: st
            })).toString('base64')
        }
        logger.warn('VerifyCaptchaV3 成功但 securityToken/certifyId 为空', 'ZAI')
        return null
    }
    logger.warn(`设备 token 验证未通过: ${String(resp).slice(0, 500)}`, 'ZAI')
    return null
}

/**
 * 用一个设备 token 计算最终 captcha_verify_param
 * （流程对齐 Go tryCompute；失败由调用方决定是否换 token 重试）
 * @returns {Promise<string|null>}
 */
const computeParamWithToken = async (deviceToken) => {
    const aaduane = AADUANE_ID
    const certifyID = await initCaptcha(aaduane)
    const argValue = generateArg(certifyID)
    const ct = Date.now()
    const trackJSON = JSON.stringify({
        TrackList: {
            fi: '',
            ks: '',
            mc: '',
            mp: '',
            mu: '',
            startTime: ct,
            tc: '',
            te: '',
            tmv: ''
        },
        TrackStartTime: ct,
        VerifyTime: ct + 300,
        arg: argValue
    })
    const h = aliHash(trackJSON, '0000')
    const combined = h + trackJSON
    const compressed = zlib.deflateSync(Buffer.from(combined, 'utf-8'))
    const fb64 = compressed.toString('base64')
    const finalVal = encrypt(fb64)
    return verifyCaptcha(certifyID, finalVal, deviceToken, aaduane)
}

module.exports = {
    computeParamWithToken
}
