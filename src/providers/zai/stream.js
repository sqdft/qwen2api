/**
 * z.ai 上游 SSE 解析与推理块分离
 *
 * 上游事件语义（HTTP 200，SSE data 行，JSON 载荷在 data 字段）：
 *   - delta_content：追加文本（主流事件）
 *   - content：全量替换累积文本
 *   - edit_content + edit_index：补丁——text.slice(0, edit_index) + edit_content
 *     （edit_index 为 UTF-16 code unit 偏移，JS slice 语义天然一致）
 *   - phase === 'done'：完成
 *   - error 字段：HTTP 200 内嵌错误（detail/message/code）
 *
 * 推理内容不在独立字段，而是混在 content 流里的 <details ...>...</details> 块，
 * 块内正文每行带 "> " Markdown 引用前缀。splitter 状态机实时分离为
 * content / reasoning 两个流（标签可能被 chunk 切断，需 hold 尾部）。
 */

const isSecurityChallengeLike = (payload) => {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload || '')
    return text.includes('captcha') && (text.includes('aliyun') || text.includes('WAF') || text.includes('blocked'))
}

/**
 * 文本累积器：把上游三种文本事件归一化为"新增可输出文本"
 * replace/edit 场景下，已流出的部分无法撤回，只能安全追加新增尾部
 * （z.ai 主流为 delta_content；edit_content 为修正性事件，出现时记日志）
 */
const createZaiTextAccumulator = (logger) => {
    let text = ''
    return {
        apply(event) {
            if (typeof event.delta_content === 'string' && event.delta_content.length > 0) {
                text += event.delta_content
                return event.delta_content
            }
            if (typeof event.content === 'string') {
                if (event.content.startsWith(text)) {
                    const appended = event.content.slice(text.length)
                    text = event.content
                    return appended
                }
                logger?.warn?.('z.ai content 全量替换与累积不一致，近似处理为追加', 'ZAI')
                const appended = event.content
                text += event.content
                return appended
            }
            if (typeof event.edit_content === 'string') {
                const index = Number.isFinite(event.edit_index) ? Math.max(0, Math.trunc(event.edit_index)) : 0
                const next = text.slice(0, index) + event.edit_content
                if (next.startsWith(text)) {
                    const appended = next.slice(text.length)
                    text = next
                    return appended
                }
                logger?.warn?.('z.ai edit_content 补丁与累积不一致，近似处理为追加', 'ZAI')
                const appended = next
                text += next
                return appended
            }
            return ''
        },
        getText: () => text
    }
}

const OPEN_TAG = '<details'
const CLOSE_TAG = '</details>'
const SUMMARY_TAG = '<summary'
const SUMMARY_CLOSE = '</summary>'

/** buffer 尾部可能是 tag 前缀的最长长度（这些字节必须 hold，不能提前输出） */
const partialTagLength = (buffer, tag) => {
    const maxCheck = Math.min(buffer.length, tag.length - 1)
    for (let len = maxCheck; len > 0; len--) {
        if (buffer.endsWith(tag.slice(0, len))) return len
    }
    return 0
}

/**
 * <details> 推理块分离状态机
 * push(text) → { content, reasoning } 本次新增（两者可为空串）
 * flush()    → 结束时冲刷 hold 的残余
 */
const createDetailsSplitter = () => {
    let buffer = ''
    // outside: 正文态 / openTag: 开标签内 / summary: summary 标签内 / inside: 推理块正文
    let state = 'outside'

    /**
     * 输出 reasoning 正文行：剥离 "> " / ">" 引用前缀
     * 只处理完整行（以 \n 结尾），最后一行留在 buffer 等待
     */
    const drainReasoningLines = (emit, keepLastLine) => {
        let output = ''
        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex !== -1) {
            let line = buffer.slice(0, newlineIndex)
            line = line.replace(/^>{1,2}\s?/, '')
            output += line + '\n'
            buffer = buffer.slice(newlineIndex + 1)
            newlineIndex = buffer.indexOf('\n')
        }
        if (!keepLastLine && buffer.length > 0) {
            output += buffer.replace(/^>{1,2}\s?/, '')
            buffer = ''
        }
        if (output) emit(output)
    }

    const process = (emitContent, emitReasoning) => {
        let progressed = true
        while (progressed) {
            progressed = false
            if (state === 'outside') {
                const index = buffer.indexOf(OPEN_TAG)
                if (index !== -1) {
                    if (index > 0) emitContent(buffer.slice(0, index))
                    buffer = buffer.slice(index)
                    state = 'openTag'
                    progressed = true
                } else {
                    const hold = partialTagLength(buffer, OPEN_TAG)
                    const safe = buffer.length - hold
                    if (safe > 0) {
                        emitContent(buffer.slice(0, safe))
                        buffer = buffer.slice(safe)
                    }
                }
            }

            if (state === 'openTag') {
                const gt = buffer.indexOf('>')
                if (gt !== -1) {
                    buffer = buffer.slice(gt + 1)
                    state = buffer.toUpperCase().startsWith(SUMMARY_TAG.toUpperCase())
                        ? 'summary'
                        : 'inside'
                    progressed = true
                }
            }

            if (state === 'summary') {
                const end = buffer.indexOf(SUMMARY_CLOSE)
                if (end !== -1) {
                    buffer = buffer.slice(end + SUMMARY_CLOSE.length)
                    state = 'inside'
                    progressed = true
                } else {
                    const hold = partialTagLength(buffer.toUpperCase(), SUMMARY_CLOSE.toUpperCase())
                    if (buffer.length - hold > 0) buffer = buffer.slice(buffer.length - hold)
                }
            }

            if (state === 'inside') {
                const closeIndex = buffer.indexOf(CLOSE_TAG)
                if (closeIndex !== -1) {
                    const body = buffer.slice(0, closeIndex)
                    buffer = buffer.slice(closeIndex + CLOSE_TAG.length)
                    buffer = body + buffer
                    drainReasoningLines(emitReasoning, false)
                    state = 'outside'
                    progressed = true
                } else {
                    const hold = partialTagLength(buffer, CLOSE_TAG)
                    const processable = buffer.length - hold
                    if (processable > 0) {
                        const keep = buffer.slice(processable)
                        buffer = buffer.slice(0, processable)
                        drainReasoningLines(emitReasoning, true)
                        buffer += keep
                    }
                }
            }
        }
    }

    return {
        push(text) {
            const parts = { content: '', reasoning: '' }
            buffer += text
            process(
                value => { parts.content += value },
                value => { parts.reasoning += value }
            )
            return parts
        },
        flush() {
            const parts = { content: '', reasoning: '' }
            if (state === 'inside' || state === 'openTag' || state === 'summary') {
                // 流在推理块内结束：残余按推理输出
                let output = ''
                if (state === 'inside' || state === 'summary') {
                    let line = buffer.replace(/^>{1,2}\s?/, '')
                    output = line
                } else {
                    output = buffer
                }
                parts.reasoning = output.replace(/^<details[^>]*>?/, '')
            } else {
                parts.content = buffer
            }
            buffer = ''
            state = 'outside'
            return parts
        }
    }
}

/**
 * 读取 axios stream 响应，切分 SSE data 行，逐事件回调
 * @param {object} response - axios responseType:'stream' 响应
 * @param {(event:Object, raw:string)=>void} onEvent - 每个 data 事件（JSON 解析失败则 null）
 * @param {(raw:string)=>void} [onRaw] - 非 JSON 的原始 data 行（WAF/验证码页等）
 * @returns {Promise<void>}
 */
const parseZaiSSEStream = (response, onEvent, onRaw) => new Promise((resolve, reject) => {
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let processing = Promise.resolve()

    response.on('data', chunk => {
        processing = processing.then(() => {
            buffer += decoder.decode(chunk, { stream: true })
            const events = []
            let startIndex = 0
            while (true) {
                const dataStart = buffer.indexOf('data: ', startIndex)
                if (dataStart === -1) break
                const dataEnd = buffer.indexOf('\n', dataStart)
                if (dataEnd === -1) break
                events.push(buffer.substring(dataStart + 6, dataEnd).trim())
                startIndex = dataEnd + 1
            }
            if (startIndex > 0) buffer = buffer.substring(startIndex)

            for (const raw of events) {
                try {
                    if (raw === '[DONE]') continue
                    let parsed = null
                    try { parsed = JSON.parse(raw) } catch (_) { /* 非 JSON */ }
                    if (parsed !== null) onEvent(parsed, raw)
                    else if (onRaw) onRaw(raw)
                } catch (error) {
                    // 单事件失败不中断整个流
                }
            }
        })
        processing.catch(reject)
    })

    response.on('end', () => { processing.then(() => resolve(), reject) })
    response.on('error', err => reject(err))
})

/**
 * 从 SSE 事件 JSON 中提取内嵌错误（HTTP 200 携带）
 * v2 端点的错误事件多一层嵌套：{data:{data:{error:{...}}}}
 * @returns {string|null}
 */
const extractZaiStreamError = (event) => {
    const error = event?.error?.detail
        || event?.error?.message
        || event?.data?.error?.detail
        || event?.data?.error?.message
        || event?.data?.data?.error?.detail
        || event?.data?.data?.error?.message
    if (error) {
        const code = event?.error?.code || event?.data?.error?.code || event?.data?.data?.error?.code
        return code ? `${error} (code: ${code})` : String(error)
    }
    return null
}

module.exports = {
    createZaiTextAccumulator,
    createDetailsSplitter,
    parseZaiSSEStream,
    extractZaiStreamError,
    isSecurityChallengeLike
}
