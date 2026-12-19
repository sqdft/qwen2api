// 轻量 Markdown 渲染器（零依赖）
// 安全策略：先整体转义 HTML 再解析，模型输出里的任何原始标签都只会显示为文本。
// 支持：标题、分隔线、引用、无序/有序列表（两级嵌套）、表格、围栏代码块（带语言标注与复制原文）、
//       行内代码、加粗、斜体、删除线、http(s) 链接。
// 图片/视频语法不在这里处理 —— 上游 parseMessageContent 已优先抽取为媒体卡片。

const escapeHtml = text => String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

/** 行内解析：行内代码优先占位，避免加粗/链接规则污染代码内容 */
const renderInline = (escaped, stash) => {
    let text = escaped.replace(/`([^`\n]+)`/g, (_, code) => {
        stash.push(`<code>${code}</code>`)
        return `\u0000${stash.length - 1}\u0000`
    })
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
        (_, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`)
    return text.replace(/\u0000(\d+)\u0000/g, (_, index) => stash[Number(index)])
}

const renderTableRow = (escapedLine, tag, stash) => {
    const cells = escapedLine
        .replace(/^\s*\|/, '')
        .replace(/\|\s*$/, '')
        .split('|')
        .map(cell => `<${tag}>${renderInline(cell.trim(), stash)}</${tag}>`)
        .join('')
    return `<tr>${cells}</tr>`
}

const isTableSeparator = line => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(line)

const FENCE_OPEN = /^\s*```\s*([A-Za-z0-9_+#.-]*)\s*$/
const FENCE_CLOSE = /^\s*```\s*$/
const HEADING = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/
const HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
const QUOTE = /^\s*&gt;\s?(.*)$/ // 文本已整体转义，> 在这里是 &gt;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/

/**
 * 渲染 Markdown 为 HTML 字符串。
 * @param {string} source - 原始文本
 * @param {{ copyLabel?: string }} [options] - 代码块复制按钮文案
 * @returns {string} HTML
 */
export const renderMarkdown = (source, options = {}) => {
    const copyLabel = options.copyLabel || '复制'
    const escaped = escapeHtml(source)
    const lines = escaped.split(/\r?\n/)
    const out = []
    const stash = []
    let index = 0

    while (index < lines.length) {
        const line = lines[index]

        if (!line.trim()) { index += 1; continue }

        const fence = line.match(FENCE_OPEN)
        if (fence) {
            const lang = fence[1] || ''
            const body = []
            index += 1
            while (index < lines.length && !FENCE_CLOSE.test(lines[index])) { body.push(lines[index]); index += 1 }
            index += 1 // 吃掉收尾围栏（或越界）
            const code = body.join('\n')
            out.push(
                `<div class="code-block"><div class="code-block-head">` +
                `<span class="code-lang">${escapeHtml(lang || 'code')}</span>` +
                // code 已经过一次 HTML 转义：作为属性值与 <pre> 内容都恰好安全，浏览器读取 data-code 时自动还原原文
                `<button type="button" class="code-copy" data-code="${code}">${escapeHtml(copyLabel)}</button>` +
                `</div><pre><code>${code}</code></pre></div>`
            )
            continue
        }

        const heading = line.match(HEADING)
        if (heading) {
            const level = heading[1].length
            out.push(`<h${level}>${renderInline(heading[2], stash)}</h${level}>`)
            index += 1
            continue
        }

        if (HR.test(line)) { out.push('<hr>'); index += 1; continue }

        if (QUOTE.test(line)) {
            const quoted = []
            while (index < lines.length && QUOTE.test(lines[index])) {
                quoted.push(QUOTE.exec(lines[index])[1]); index += 1
            }
            out.push(`<blockquote>${renderInline(quoted.join('<br>'), stash)}</blockquote>`)
            continue
        }

        // 表格：表头行含 |，下一行是分隔行
        if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1])) {
            const header = renderTableRow(line, 'th', stash)
            index += 2
            const bodyRows = []
            while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
                bodyRows.push(renderTableRow(lines[index], 'td', stash)); index += 1
            }
            out.push(`<div class="md-table-wrap"><table><thead>${header}</thead><tbody>${bodyRows.join('')}</tbody></table></div>`)
            continue
        }

        const item = line.match(LIST_ITEM)
        if (item) {
            const stack = [] // 已打开的列表标签栈，最多两级
            const closeAll = () => { while (stack.length) out.push(`</li></${stack.pop()}>`) }
            let lastDepth = 0
            while (index < lines.length && LIST_ITEM.test(lines[index])) {
                const match = LIST_ITEM.exec(lines[index])
                const indent = match[1].replace(/\t/g, '  ').length
                const depth = indent >= 2 ? 1 : 0
                const type = /\d/.test(match[2]) ? 'ol' : 'ul'
                while (stack.length - 1 > depth) out.push(`</li></${stack.pop()}>`) // 收口比当前项更深的层级
                if (stack.length === depth + 1 && stack[stack.length - 1] === type) {
                    out.push('</li>')                                // 同级同类型：先关上一条目的 li
                } else {
                    while (stack.length > depth) out.push(`</li></${stack.pop()}>`) // 同级但类型不同：关旧列表开新列表
                    out.push(`<${type}>`); stack.push(type)
                }
                out.push(`<li>${renderInline(match[3], stash)}`)
                lastDepth = depth
                index += 1
            }
            closeAll()
            continue
        }

        // 段落：连续普通行，空行或块级结构终止
        const paragraph = [line]
        index += 1
        while (index < lines.length && lines[index].trim() && !FENCE_OPEN.test(lines[index]) && !HEADING.test(lines[index]) && !HR.test(lines[index]) && !QUOTE.test(lines[index]) && !LIST_ITEM.test(lines[index]) && !(lines[index].includes('|') && isTableSeparator(lines[index + 1] || ''))) {
            paragraph.push(lines[index]); index += 1
        }
        out.push(`<p>${renderInline(paragraph.join('<br>'), stash)}</p>`)
    }

    return out.join('')
}

/** 代码块复制按钮的统一取值逻辑（事件委托用） */
export const codeFromCopyButton = button => {
    try { return button?.getAttribute('data-code') ?? '' } catch (_) { return '' }
}
