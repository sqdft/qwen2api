/** Serialize browser work through streaming and cleanup; include queue waiting in the deadline. */
const createBrowserJobQueue = () => {
    let tail = Promise.resolve()
    const enqueue = (task, { timeoutMs, onAbort = async () => {} }) => {
        const controller = new AbortController()
        let running = false
        let settled = false
        let cleanup = Promise.resolve()
        let resolveResult, rejectResult
        const done = new Promise((resolve, reject) => {
            resolveResult = resolve
            rejectResult = reject
        })
        const cancel = error => {
            if (settled || controller.signal.aborted) return
            controller.abort(error)
            settled = true
            rejectResult(error)
            // A queued job owns no page and must never close the active job's page.
            if (running) cleanup = Promise.resolve().then(() => onAbort(error)).catch(() => {})
        }
        const timer = setTimeout(() => {
            const error = new Error('z.ai 请求超过等待上限（含排队），请稍后重试')
            error.status = 504
            error.code = 'ZAI_COMPLETION_TIMEOUT'
            cancel(error)
        }, timeoutMs)
        const execution = tail.then(async () => {
            if (controller.signal.aborted) return
            running = true
            try {
                const value = await task(controller.signal)
                controller.signal.throwIfAborted()
                settled = true
                resolveResult(value)
            } catch (error) {
                settled = true
                rejectResult(error)
            } finally {
                clearTimeout(timer)
                // Keep the lock until the worker and its abort cleanup have both finished.
                await cleanup
            }
        })
        tail = execution.catch(() => {})
        done.finally(() => clearTimeout(timer)).catch(() => {})
        return { done, cancel }
    }
    return { enqueue }
}
module.exports = { createBrowserJobQueue }
