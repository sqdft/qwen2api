/**
 * 组合多个 AbortSignal：任意一个触发即整体取消。
 *
 * 用途：上游请求同时受「单请求超时」和「下游客户端断开」两个条件约束，
 * 需要把两个 signal 合并后交给 fetch。
 *
 * 优先用原生 AbortSignal.any（Node 20.3+），低版本用事件监听兜底。
 */
const combineSignals = (...signals) => {
    const valid = signals.filter(Boolean)
    if (valid.length === 0) return undefined
    if (valid.length === 1) return valid[0]
    if (typeof AbortSignal.any === 'function') return AbortSignal.any(valid)

    const controller = new AbortController()
    for (const signal of valid) {
        if (signal.aborted) {
            controller.abort(signal.reason)
            break
        }
        signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
    }
    return controller.signal
}

/**
 * 为下游响应挂上「客户端断开即取消上游」的控制器。
 * 返回 controller.signal，供上游 fetch 使用。
 *
 * 注意：res 的 close 事件在正常结束时也会触发，因此用 writableEnded 区分
 * 「正常写完」与「客户端提前断开」。
 */
const abortOnClientClose = (res, onAbort) => {
    const controller = new AbortController()
    const handleClose = () => {
        if (res.writableEnded) return
        controller.abort(new Error('下游客户端已断开'))
        if (typeof onAbort === 'function') {
            try { onAbort() } catch (_) { /* 清理失败不影响主流程 */ }
        }
    }
    res.on('close', handleClose)
    return controller.signal
}

module.exports = { combineSignals, abortOnClientClose }
