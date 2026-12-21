const config = require('../config')
const { logger } = require('./logger')

/**
 * 模型别名与自动降级。
 *
 * config.modelAliases 形如：
 *   { "gpt-4o": ["glm-5.2", "kimi-k2.5", "Qwen3.6-Plus"] }
 * 命中别名时按顺序尝试，只有「尚未向客户端写出任何字节」的失败才会切到下一个候选，
 * 流式一旦开始就保持原样，避免重复输出。
 */

const cloneBody = body => {
  try { return JSON.parse(JSON.stringify(body || {})) } catch (_) { return { ...(body || {}) } }
}

const normalizeAliases = raw => {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [alias, targets] of Object.entries(raw)) {
    const key = String(alias || '').trim()
    if (!key || key.length > 64) continue
    const list = (Array.isArray(targets) ? targets : [targets])
      .map(item => String(item || '').trim())
      .filter(Boolean)
    if (list.length) out[key] = [...new Set(list)].slice(0, 5)
    if (Object.keys(out).length >= 50) break
  }
  return out
}

// config 里的别名可能在启动时由持久化设置回填，这里每次读取都做一次轻量规范化
const getAliases = () => normalizeAliases(config.modelAliases)

const resolveCandidates = model => {
  const id = String(model || '').trim()
  const aliases = getAliases()
  const targets = aliases[id]
  if (!targets || !targets.length) return { alias: null, candidates: [id] }
  return { alias: id, candidates: targets }
}

const RETRYABLE_STATUS = new Set([403, 404, 408, 425, 429, 500, 501, 502, 503, 504])

/**
 * 捕获型 response：在真正写出第一个字节前，把 status/json 暂存在内存里，
 * 使上层可以判断「这次失败是否可以换下一个候选」。
 */
const createCaptureResponse = realRes => {
  let statusCode = 200
  let headers = {}
  let started = false
  let ended = false
  let payload = null

  const applyHeaders = () => {
    realRes.status(statusCode)
    if (Object.keys(headers).length) realRes.set(headers)
  }

  const proxy = {
    get headersSent() { return started || Boolean(payload) },
    get writableEnded() { return ended },
    status(code) { statusCode = code; return proxy },
    set(name, value) {
      if (typeof name === 'string') headers[name] = value
      else if (name && typeof name === 'object') Object.assign(headers, name)
      return proxy
    },
    setHeader(name, value) { headers[name] = value; return proxy },
    flushHeaders() {
      if (started) return
      started = true
      applyHeaders()
      if (typeof realRes.flushHeaders === 'function') realRes.flushHeaders()
    },
    json(body) {
      payload = { statusCode, body }
      if (statusCode >= 400 || body?.error) return proxy
      started = true
      applyHeaders()
      realRes.json(body)
      ended = true
      return proxy
    },
    send(body) {
      payload = { statusCode, body }
      started = true
      applyHeaders()
      realRes.send(body)
      ended = true
      return proxy
    },
    write(chunk) {
      if (!started) {
        started = true
        applyHeaders()
      }
      realRes.write(chunk)
      return true
    },
    end(chunk) {
      if (!started) {
        started = true
        applyHeaders()
      }
      if (chunk !== undefined) realRes.write(chunk)
      realRes.end()
      ended = true
      return proxy
    },
    // provider 里偶尔会挂事件（如 res.on('close')），这里不做真实绑定；
    // 需要断连感知的控制器会走到真实 res 的公开方法（见 chat.js abortOnClientClose 的接入点）。
    on() { return proxy },
    once() { return proxy }
  }

  return {
    proxy,
    outcome: () => ({ statusCode, payload, started, ended })
  }
}

/**
 * 按候选顺序执行 attempt(candidate, captureRes)。
 * attempt 可以是 provider controller，也可以是 qwen 的中间件链。
 * @returns {Promise<{ candidate: string, delivered: boolean }>}
 */
const runWithFallback = async ({ req, res, candidates, attempt, label = '' }) => {
  let lastFailure = null
  const list = Array.isArray(candidates) && candidates.length ? candidates : ['']
  for (let i = 0; i < list.length; i++) {
    const candidate = list[i]
    const { proxy, outcome } = createCaptureResponse(res)
    try {
      await attempt(candidate, proxy)
    } catch (error) {
      lastFailure = { statusCode: Number(error?.status) || 502, payload: { error: { message: error?.message || 'upstream error' } } }
    }

    const result = outcome()
    if (result.started) return { candidate, delivered: true }
    if (result.payload && result.statusCode < 400 && !result.payload.body?.error) {
      return { candidate, delivered: true }
    }

    lastFailure = result.payload
      ? { statusCode: result.statusCode, payload: result.payload.body }
      : (lastFailure || { statusCode: 502, payload: { error: { message: 'upstream failed without response' } } })

    const retryable = !result.payload || RETRYABLE_STATUS.has(result.statusCode)
    const hasNext = i < list.length - 1
    if (!retryable || !hasNext) break
    logger.warn(`模型候选 ${candidate} 失败（HTTP ${result.statusCode || 'unknown'}），切换到 ${list[i + 1]}${label ? ` [${label}]` : ''}`, 'ROUTE')
  }

  const status = lastFailure?.statusCode >= 400 ? lastFailure.statusCode : 502
  res.status(status).json(lastFailure?.payload || { error: { message: 'all model candidates failed' } })
  return { candidate: null, delivered: false }
}

module.exports = {
  normalizeAliases,
  getAliases,
  resolveCandidates,
  createCaptureResponse,
  runWithFallback,
  cloneBody
}
