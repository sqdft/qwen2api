const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const vm = require('vm')

// ===== pool.js 沙箱加载 =====
// pool.js 在模块顶层以固定路径读/写 data/kimi-accounts.json，且初始化即持久化。
// 用 vm 以假 __dirname 加载源码，让数据文件落到 tests/fixtures 下，不触碰真实账号数据。
const ROOT = path.join(__dirname, '..')
const SANDBOX_DIR = path.join(__dirname, 'fixtures', 'kimi-pool-sandbox', 'a', 'b', 'c')
const SANDBOX_DATA_FILE = path.resolve(SANDBOX_DIR, '../../../data/kimi-accounts.json')
const sandboxRequire = mod => mod === '../../utils/logger'
  ? require(path.join(ROOT, 'src', 'utils', 'logger.js'))
  : require(mod)

const loadSandboxPool = fixtureAccounts => {
    fs.mkdirSync(path.dirname(SANDBOX_DATA_FILE), { recursive: true })
    fs.writeFileSync(SANDBOX_DATA_FILE, JSON.stringify({ version: 1, accounts: fixtureAccounts }))
    const source = fs.readFileSync(path.join(ROOT, 'src', 'providers', 'kimi', 'pool.js'), 'utf8')
    const sandbox = {
        require: sandboxRequire, module: { exports: {} }, exports: {},
        __dirname: SANDBOX_DIR, __filename: path.join(SANDBOX_DIR, 'pool.js'),
        console, process, Buffer, setTimeout, clearTimeout
    }
    vm.runInNewContext(source, sandbox)
    return sandbox.module.exports
}

test('Kimi 账号池：初始化归一化、去重与公开字段脱敏', async () => {
    const pool = loadSandboxPool([
        { refreshToken: 'rt-alpha-token-000001', email: 'a@test.com', enabled: true },
        { refreshToken: 'rt-alpha-token-000001' }, // 同 token 指纹，应去重
        { token: '', enabled: true } // 无凭据，应剔除
    ])
    assert.equal(await pool.ready(), true)
    assert.equal(pool.getAllAccounts().length, 1)
    const account = pool.getAllAccounts()[0]
    assert.equal(account.email, 'a@test.com')
    assert.match(account.id, /^kimi-[0-9a-f]{16}$/)

    const pub = pool.getPublicAccounts()[0]
    assert.equal(pub.token, '••••••••')
    assert.equal(pub.hasRefreshToken, true)
    // refreshToken 绝不出现在公开视图
    assert.ok(!JSON.stringify(pub).includes('rt-alpha-token'))

    // 同指纹再次导入走更新路径，不新增账号
    const updated = pool.addRefreshToken('rt-alpha-token-000001', { email: 'a2@test.com' })
    assert.equal(updated.ok, true)
    assert.equal(updated.updated, true)
    assert.equal(pool.getAllAccounts().length, 1)
    assert.equal(pool.getAllAccounts()[0].email, 'a2@test.com')

    // 新 token 正常入池
    const added = pool.addRefreshToken('rt-beta-token-0000002', { displayName: 'Beta' })
    assert.equal(added.ok, true)
    assert.equal(added.updated, false)
    assert.equal(pool.getAllAccounts().length, 2)
})

test('Kimi 账号池：启停、删除与获取校验', async () => {
    const pool = loadSandboxPool([{ refreshToken: 'rt-gamma-token-00003' }])
    await pool.ready()
    const id = pool.getAllAccounts()[0].id

    assert.equal(pool.setEnabled(id, false).ok, true)
    assert.equal(pool.getEnabledAccounts().length, 0)
    assert.equal(pool.acquire(), null)

    assert.equal(pool.setEnabled(id, true).ok, true)
    assert.equal(pool.getEnabledAccounts().length, 1)

    assert.equal(pool.removeAccount('nope').ok, false)
    assert.equal(pool.removeAccount(id).ok, true)
    assert.equal(pool.getAllAccounts().length, 0)
})

test('Kimi 账号池：round-robin 选取、冷却跳过与 allowed 过滤', async () => {
    const pool = loadSandboxPool([
        { refreshToken: 'rt-r1-token-00000001' },
        { refreshToken: 'rt-r2-token-00000002' },
        { refreshToken: 'rt-r3-token-00000003' }
    ])
    await pool.ready()
    const [a, b, c] = pool.getAllAccounts()

    // 顺序轮换
    assert.equal(pool.acquire().id, a.id)
    assert.equal(pool.acquire().id, b.id)
    assert.equal(pool.acquire().id, c.id)
    assert.equal(pool.acquire().id, a.id)

    // allowed 过滤：仅允许 c 时反复选取 c
    assert.equal(pool.acquire([c.id]).id, c.id)
    assert.equal(pool.acquire([c.id]).id, c.id)

    // 冷却中的账号被跳过
    pool.markCooldown(b, 50)
    const picked = new Set([pool.acquire().id, pool.acquire().id])
    assert.ok(!picked.has(b.id))
    await new Promise(resolve => setTimeout(resolve, 60))
    // 冷却过期后恢复可选（用 allowed 过滤精确定位 b，不依赖游标位置）
    assert.equal(pool.acquire([b.id]).id, b.id)
})

test('Kimi 账号池：release 归还并发计数并累计用量', async () => {
    const pool = loadSandboxPool([{ refreshToken: 'rt-rel-token-0000001' }])
    await pool.ready()
    const account = pool.acquire()
    assert.equal(pool.inFlight.get(account.id), 1)

    pool.release(account, { success: false, usage: { input: 10, output: 5 } })
    assert.equal(account.usage.lastResult, 'error')
    assert.equal(account.stats.chat.input, 10)
    assert.equal(account.stats.chat.output, 5)
    assert.equal(pool.inFlight.get(account.id), undefined)

    pool.release(account, { success: true }) // 重复释放不应崩、计数不变为负
    assert.equal(pool.inFlight.get(account.id), undefined)
})

test('Kimi 账号池：每日历史累计、90 天滚动清理与统计页伪账号视图', async () => {
    const pool = loadSandboxPool([{ refreshToken: 'rt-hist-token-000001' }])
    await pool.ready()
    const account = pool.getAllAccounts()[0]

    // 注入 100 天前的旧桶，验证滚动清理
    const old = new Date(); old.setDate(old.getDate() - 100)
    const oldKey = `${old.getFullYear()}-${String(old.getMonth() + 1).padStart(2, '0')}-${String(old.getDate()).padStart(2, '0')}`
    account.statsHistory[oldKey] = { chat: { input: 9, output: 9 } }

    pool.accumulateStats(account.id, { input: 100, output: 30 })
    pool.accumulateStats(account.id, { input: 50, output: 20 })

    const now = new Date()
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    assert.equal(account.statsHistory[todayKey].chat.input, 150)
    assert.equal(account.statsHistory[todayKey].chat.output, 50)
    assert.equal(account.statsHistory[oldKey], undefined) // 超 90 天被清理
    assert.equal(account.stats.chat.input, 150) // 生命周期计数同步累计

    const pseudo = pool.getDailyHistoryAccounts()
    assert.equal(pseudo.length, 1)
    assert.match(pseudo[0].email, /^kimi:/)
    assert.equal(pseudo[0].history[todayKey].chat.input, 150)
    // 深拷贝：改动返回值不影响池内数据
    pseudo[0].history[todayKey].chat.input = 0
    assert.equal(account.statsHistory[todayKey].chat.input, 150)
})

// ===== client.js 帧编解码与事件映射 =====
const client = require('../src/providers/kimi/client.js')

test('Kimi client：encodeFrame/parseFrames 跨分包还原，压缩帧跳过，error 帧抛错', async () => {
    const events = [{ chat: { id: 'c1' } }, { block: { text: { content: 'he' } } }, { heartbeat: true }]
    const frame = Buffer.concat(events.map(client.encodeFrame))
    // 逐字节喂入，验证跨 chunk 缓冲
    const chunks = async function* () { for (const byte of frame) yield Buffer.from([byte]) }
    const parsed = []
    for await (const event of client.parseFrames(chunks())) parsed.push(event)
    assert.deepEqual(parsed, events)

    // flag 0x80 压缩帧应被跳过
    const compressed = Buffer.from([0x80, 0, 0, 0, 2, 0x1f, 0x8b])
    const empty = async function* () { yield compressed }
    const out = []
    for await (const event of client.parseFrames(empty())) out.push(event)
    assert.equal(out.length, 0)

    // error 事件应带状态抛出
    const errPayload = JSON.stringify({ error: { message: 'boom' } })
    const errFrame = Buffer.alloc(5 + Buffer.byteLength(errPayload))
    errFrame[0] = 0; errFrame.writeUInt32BE(Buffer.byteLength(errPayload), 1)
    errFrame.set(Buffer.from(errPayload), 5)
    const bad = async function* () { yield errFrame }
    await assert.rejects(async () => { for await (const _ of client.parseFrames(bad())) { /* drain */ } }, /boom/)
})

test('Kimi client：deltaFromEvent 区分思考/正文/心跳', () => {
    assert.deepEqual(client.deltaFromEvent({ heartbeat: true }), {})
    assert.deepEqual(client.deltaFromEvent({ mask: 'block.think', block: { think: { content: '想' } } }), { reasoning: '想' })
    assert.deepEqual(client.deltaFromEvent({ block: { text: { content: '答' } } }), { content: '答' })
    assert.deepEqual(client.deltaFromEvent({}), {})
})

test('Kimi client：formatMessages 折叠多模态文本块并回写 tool 结果', () => {
    const out = client.formatMessages([
        { role: 'system', content: 'sys' },
        { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:...' } }, { type: 'text', text: '回答' }] },
        { role: 'assistant', content: '' },
        { role: 'tool', tool_call_id: 'call_1', content: '42' }
    ])
    assert.match(out, /^system:sys\n/)
    assert.match(out, /user:看图\n回答/)
    assert.match(out, /user:\[TOOL_RESULT for call_1\] 42$/)
    assert.ok(!out.includes('assistant:'))
})

test('Kimi client：parseJwt 解出 payload，headers 携带 Bearer 与设备指纹', () => {
    const payload = { typ: 'access', exp: 1893456000, email: 'x@test.com' }
    const token = `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`
    assert.deepEqual(client.parseJwt(token), payload)
    assert.equal(client.parseJwt('not-a-jwt'), null)

    const h = client.headers(token)
    assert.equal(h.Authorization, `Bearer ${token}`)
    assert.equal(h['X-Msh-Platform'], 'web')
    assert.ok(/^\d{16,}$/.test(h['X-Msh-Device-Id']))
})

// ===== 模型分流识别 =====
const { isKimiModel } = require('../src/providers/kimi/controller.js')

test('Kimi 模型识别：kimi- / kimi: 前缀大小写不敏感，不误吞其他通道', () => {
    assert.equal(isKimiModel('kimi-k2.5'), true)
    assert.equal(isKimiModel('kimi:k2.5'), true)
    assert.equal(isKimiModel('KIMI-K2D5-Instant'), true)
    assert.equal(isKimiModel('kimi'), false)
    assert.equal(isKimiModel('glm-4.6'), false)
    assert.equal(isKimiModel('qwen3-coder-plus'), false)
    assert.equal(isKimiModel(''), false)
    assert.equal(isKimiModel(undefined), false)
})

// ===== OpenAI tools 支持 =====
const { requiresToolCall, buildRequiredRetryHint } = require('../src/providers/kimi/client.js')

test('Kimi tools：tool_choice 校验与强约束重试提示', () => {
    assert.equal(requiresToolCall('required'), true)
    assert.equal(requiresToolCall({ type: 'function', function: { name: 'get_weather' } }), true)
    assert.equal(requiresToolCall('auto'), false)
    assert.equal(requiresToolCall('none'), false)
    assert.equal(requiresToolCall(undefined), false)

    assert.match(buildRequiredRetryHint('required'), /exactly one tool/)
    assert.match(buildRequiredRetryHint('required'), /<tool_call>/)
    assert.match(buildRequiredRetryHint({ type: 'function', function: { name: 'get_weather' } }), /`get_weather`/)
})

test('Kimi tools：complete() 工具注入走 fold + 系统提示词前缀', async () => {
    // 通过 formatMessages 验证 prepared 消息的拼接形态：fold 后 tool 结果回链、系统提示在最前
    const { buildToolSystemPrompt, foldToolMessages } = require('../src/utils/tool-prompt.js')
    const tools = [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }]
    const prepared = [
        { role: 'system', content: buildToolSystemPrompt(tools, { tool_choice: 'required' }) },
        ...foldToolMessages([
            { role: 'user', content: '查北京天气' },
            { role: 'assistant', tool_calls: [{ id: 'call_x', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
            { role: 'tool', tool_call_id: 'call_x', content: '晴 25度' }
        ])
    ]
    const flattened = client.formatMessages(prepared)
    assert.match(flattened, /^system:# Tools/)
    assert.match(flattened, /- get_weather\{ city: string \}/)
    assert.match(flattened, /user:查北京天气/)
    assert.match(flattened, /<tool_call>\n\{"id":"call_x","name":"get_weather"/)
    assert.match(flattened, /<tool_response tool_call_id="call_x" name="get_weather">\n晴 25度\n<\/tool_response>/)
    assert.ok(!flattened.includes('TOOL_RESULT'))
})
