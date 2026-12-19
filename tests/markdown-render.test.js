const test = require('node:test')
const assert = require('node:assert/strict')

test('标题/加粗/行内代码/链接 行内渲染', async () => {
    const { renderMarkdown } = await import('../public/src/utils/markdown.js')
    const html = renderMarkdown('### **总结建议**\n这是 `code` 片段和 [文档](https://example.com/a) 链接')
    assert.match(html, /<h3><strong>总结建议<\/strong><\/h3>/)
    assert.match(html, /<code>code<\/code>/)
    assert.match(html, /<a href="https:\/\/example.com\/a" target="_blank" rel="noopener noreferrer">文档<\/a>/)
})

test('围栏代码块：语言标注、原文进入 data-code 且可还原', async () => {
    const { renderMarkdown, codeFromCopyButton } = await import('../public/src/utils/markdown.js')
    const source = '```python\nprint("hi")\nprint("<b>raw</b>")\n```'
    const html = renderMarkdown(source, { copyLabel: '复制' })
    assert.match(html, /<span class="code-lang">python<\/span>/)
    assert.match(html, /<button[^>]*class="code-copy"[^>]*>/)
    // data-code 中的实体在 DOM 读取时会被浏览器还原为原文
    const match = html.match(/data-code="([^"]*)"/)
    const restored = codeFromCopyButton({ getAttribute: name => name === 'data-code' ? match[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&') : '' })
    assert.equal(restored, 'print("hi")\nprint("<b>raw</b>")')
    assert.match(html, /复制<\/button>/)
})

test('XSS 防护：原始 HTML 被转义为文本', async () => {
    const { renderMarkdown } = await import('../public/src/utils/markdown.js')
    const html = renderMarkdown('hello <script>alert(1)</script> & "quotes"')
    assert.ok(!html.includes('<script>'))
    assert.match(html, /&lt;script&gt;/)
    assert.match(html, /&amp;/)
})

test('表格渲染为 thead/tbody', async () => {
    const { renderMarkdown } = await import('../public/src/utils/markdown.js')
    const html = renderMarkdown('| 模型 | 优势 |\n|---|---|\n| kimi-k3 | 全能 |')
    assert.match(html, /<thead><tr><th>模型<\/th><th>优势<\/th><\/tr><\/thead>/)
    assert.match(html, /<tbody><tr><td>kimi-k3<\/td><td>全能<\/td><\/tr><\/tbody>/)
})

test('列表：有序/无序与二级嵌套正确收口', async () => {
    const { renderMarkdown } = await import('../public/src/utils/markdown.js')
    const html = renderMarkdown('- 甲\n- 乙\n  - 乙一\n  - 乙二\n1. 第一\n2. 第二')
    assert.match(html, /<ul><li>甲<\/li><li>乙<ul><li>乙一<\/li><li>乙二<\/li><\/ul><\/li><\/ul><ol><li>第一<\/li><li>第二<\/li><\/ol>/)
    assert.match(html, /<ol><li>第一<\/li><li>第二<\/li><\/ol>/)
})

test('引用与分隔线', async () => {
    const { renderMarkdown } = await import('../public/src/utils/markdown.js')
    const html = renderMarkdown('> 引用一句\n\n---\n后面正文')
    assert.match(html, /<blockquote>引用一句<\/blockquote>/)
    assert.match(html, /<hr>/)
    assert.match(html, /<p>后面正文<\/p>/)
})
