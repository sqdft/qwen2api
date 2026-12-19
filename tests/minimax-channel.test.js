const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const vm = require('vm')

// ===== 签名算法：与参考 Python 实现（.tmp/minimaxM3-web2api/sign.py）交叉验证的固定向量 =====
const sign = require('../src/providers/minimax/sign.js')

const VECTOR_IDENTITY = {
    token: 'eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjo0Mn0.abc123def456',
    uuid: 'test-uuid-1234',
    deviceId: 'test-device-5678',
    userId: 42,
    screenWidth: 1920,
    screenHeight: 1080
}
const VECTOR_BODY = '{"content":"hello"}'
const VECTOR_PATH = '/archon/api/v1/session'
const VECTOR_TS = 1700000000

test('x-signature / yy / 签名路径 与 Python 参考实现逐字节一致', () => {
    const result = sign.signRequest({ bodyStr: VECTOR_BODY, identity: VECTOR_IDENTITY, urlPath: VECTOR_PATH, timestampSec: VECTOR_TS })
    assert.equal(result.headers['x-signature'], '175ea33b73d15a2923c109d5e6a858ba')
    assert.equal(result.headers.yy, '4c73f482a0a13aecb33dbb20b0c864c6')
    assert.equal(result.headers['x-timestamp'], '1700000000')
    assert.equal(result.signedPath, '/archon/api/v1/session?device_platform=web&biz_id=3&app_id=3001&version_code=22201&unix=1700000000000&timezone_offset=28800&sys_language=zh&lang=zh&uuid=test-uuid-1234&device_id=test-device-5678&os_name=Windows&browser_name=Chrome&user_id=42&screen_width=1920&screen_height=1080&token=eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyX2lkIjo0Mn0.abc123def456&client=web&region=cn')
})

test('POST 空请求体时 yy 按规范体 "{}" 计算', () => {
    const empty = sign.computeYy('/archon/api/v1/x', '', VECTOR_TS * 1000)
    const braces = sign.computeYy('/archon/api/v1/x', '{}', VECTOR_TS * 1000)
    assert.equal(empty, braces)
})

test('GET 语义下 yy 不受 bodyStr 影响', () => {
    const withBody = sign.computeYy('/archon/api/v1/x', '{"a":1}', VECTOR_TS * 1000, 'GET')
    const empty = sign.computeYy('/archon/api/v1/x', '', VECTOR_TS * 1000, 'GET')
    assert.equal(withBody, empty)
})

// ===== SSE 行解析 =====
const client = require('../src/providers/minimax/client.js')

test('SSE 解析：type6 增量/结束、type2 回退、非法行忽略', () => {
    const chunk = client.parseSseLine('data:{"type":6,"agent_message_chunk":{"msg_content":"你好"}}')
    assert.deepEqual(chunk, { delta: '你好', finished: false, fallback: '' })

    const done = client.parseSseLine('data:{"type":6,"agent_message_chunk":{"msg_content":"","finish":true}}')
    assert.equal(done.finished, true)

    const fallback = client.parseSseLine('data:{"type":2,"agent_message":{"role":"assistant","msg_content":"完整答案"}}')
    assert.equal(fallback.fallback, '完整答案')

    assert.equal(client.parseSseLine('event: ping'), null)
    assert.equal(client.parseSseLine('data:not-json'), null)
})

test('SSE 错误事件抛出带状态的异常', () => {
    assert.throws(() => client.parseSseLine('data:{"error":{"message":"boom"}}'), /boom/)
})

test('多轮历史折叠：系统/用户/助手前缀 + 工具提示注入 + 最后一问', async () => {
    const { buildToolSystemPrompt } = require('../src/utils/tool-prompt.js')
    const tools = [{ type: 'function', function: { name: 'get_time', parameters: { type: 'object', properties: {} } } }]
    const content = client.buildFlattenedContent({
        messages: [
            { role: 'system', content: '你是助手' },
            { role: 'user', content: '你好' },
            { role: 'assistant', content: '你好呀' },
            { role: 'user', content: '现在几点' }
        ],
        tools,
        tool_choice: 'auto'
    }, true)
    assert.match(content, /^系统指令: 你是助手\n\n用户: 你好\n\n助手: 你好呀\n\n/)
    assert.match(content, /# Tools/)
    assert.match(content, /用户说: 现在几点$/)
})

// ===== 模型分流 =====
const { isMinimaxModel } = require('../src/providers/minimax/controller.js')

test('MiniMax 模型识别：minimax- / minimax: 前缀大小写不敏感', () => {
    assert.equal(isMinimaxModel('minimax-m3'), true)
    assert.equal(isMinimaxModel('minimax:m3'), true)
    assert.equal(isMinimaxModel('MiniMax-M3'), true)
    assert.equal(isMinimaxModel('minimax'), false)
    assert.equal(isMinimaxModel('kimi-k3'), false)
    assert.equal(isMinimaxModel('qwen3-coder-plus'), false)
    assert.equal(isMinimaxModel(''), false)
    assert.equal(isMinimaxModel(undefined), false)
})

// ===== 账号池（vm 沙箱隔离，不触碰真实 data/minimax-accounts.json） =====
const ROOT = path.join(__dirname, '..')
const SANDBOX_DIR = path.join(__dirname, 'fixtures', 'minimax-pool-sandbox', 'a', 'b', 'c')
const SANDBOX_DATA_FILE = path.resolve(SANDBOX_DIR, '../../../data/minimax-accounts.json')
const sandboxRequire = mod => mod === '../../utils/logger'
    ? require(path.join(ROOT, 'src', 'utils', 'logger.js'))
    : require(mod)

const loadSandboxPool = fixtureAccounts => {
    fs.mkdirSync(path.dirname(SANDBOX_DATA_FILE), { recursive: true })
    fs.writeFileSync(SANDBOX_DATA_FILE, JSON.stringify({ version: 1, accounts: fixtureAccounts }))
    const source = fs.readFileSync(path.join(ROOT, 'src', 'providers', 'minimax', 'pool.js'), 'utf8')
    const sandbox = {
        require: sandboxRequire, module: { exports: {} }, exports: {},
        __dirname: SANDBOX_DIR, __filename: path.join(SANDBOX_DIR, 'pool.js'),
        console, process, Buffer, setTimeout, clearTimeout
    }
    vm.runInNewContext(source, sandbox)
    return sandbox.module.exports
}

const FIXTURE_IDENTITY = { uuid: 'u-1', deviceId: 'd-1', userId: 7, agentId: 'agent-001' }

test('MiniMax 账号池：身份字段保留、去重与公开脱敏', async () => {
    const pool = loadSandboxPool([
        { token: 'mt-token-alpha-000001', uuid: 'u-1', agentId: 'agent-001', email: 'a@test.com' },
        { token: 'mt-token-alpha-000001' } // 同指纹去重
    ])
    assert.equal(await pool.ready(), true)
    assert.equal(pool.getAllAccounts().length, 1)
    const account = pool.getAllAccounts()[0]
    assert.equal(account.uuid, 'u-1')
    assert.equal(account.agentId, 'agent-001')

    const pub = pool.getPublicAccounts()[0]
    assert.equal(pub.token, '••••••••')
    assert.ok(!JSON.stringify(pub).includes('mt-token-alpha'))

    // 同指纹再次导入走更新路径，身份参数刷新
    const updated = pool.addAccount('mt-token-alpha-000001', { ...FIXTURE_IDENTITY, email: 'a2@test.com' })
    assert.equal(updated.ok, true)
    assert.equal(updated.updated, true)
    assert.equal(pool.getAllAccounts().length, 1)
    assert.equal(pool.getAllAccounts()[0].agentId, 'agent-001')

    const added = pool.addAccount('mt-token-beta-00000002', { displayName: 'Beta' })
    assert.equal(added.ok, true)
    assert.equal(added.updated, false)
    assert.equal(pool.getAllAccounts().length, 2)
})

test('MiniMax 账号池：启停、删除与冷却跳过', async () => {
    const pool = loadSandboxPool([{ token: 'mt-token-gamma-000003' }])
    await pool.ready()
    const id = pool.getAllAccounts()[0].id

    assert.equal(pool.setEnabled(id, false).ok, true)
    assert.equal(pool.acquire(), null)
    assert.equal(pool.setEnabled(id, true).ok, true)
    assert.ok(pool.acquire())

    pool.markCooldown(pool.getAllAccounts()[0], 50)
    assert.equal(pool.acquire(), null)
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.ok(pool.acquire())

    assert.equal(pool.removeAccount('nope').ok, false)
    assert.equal(pool.removeAccount(id).ok, true)
    assert.equal(pool.getAllAccounts().length, 0)
})

test('MiniMax 账号池：serialize 同账号串行、会话存取与每日历史伪账号', async () => {
    const pool = loadSandboxPool([{ token: 'mt-token-delta-000004', displayName: '主号' }])
    await pool.ready()
    const account = pool.getAllAccounts()[0]

    pool.setSessionId(account, 'sess-1')
    assert.equal(pool.getSessionId(account), 'sess-1')
    pool.dropSession(account)
    assert.equal(pool.getSessionId(account), null)

    // serialize：同一账号的任务按顺序执行
    const order = []
    const task = delay => pool.serialize(account, async () => {
        order.push(`${delay}:start`)
        await new Promise(resolve => setTimeout(resolve, delay))
        order.push(`${delay}:end`)
    })
    await Promise.all([task(30), task(5)])
    assert.deepEqual(order, ['30:start', '30:end', '5:start', '5:end'])

    // 每日历史累计 + 90 天清理 + 伪账号视图
    const old = new Date(); old.setDate(old.getDate() - 100)
    const oldKey = `${old.getFullYear()}-${String(old.getMonth() + 1).padStart(2, '0')}-${String(old.getDate()).padStart(2, '0')}`
    account.statsHistory[oldKey] = { chat: { input: 9, output: 9 } }
    pool.accumulateStats(account.id, { input: 100, output: 30 })

    const now = new Date()
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    assert.equal(account.statsHistory[todayKey].chat.input, 100)
    assert.equal(account.statsHistory[oldKey], undefined)

    const pseudo = pool.getDailyHistoryAccounts()
    assert.match(pseudo[0].email, /^minimax:/)
    assert.equal(pseudo[0].history[todayKey].chat.input, 100)
    pseudo[0].history[todayKey].chat.input = 0
    assert.equal(account.statsHistory[todayKey].chat.input, 100) // 深拷贝
})

// ===== HAR 导入解析 =====
const { parseHar } = require('../src/providers/minimax/har.js')

test('HAR 解析：从 archon 请求 URL 提取 token/agentId 与全部签名参数', () => {
    const sampleUrl = 'https://agent.minimaxi.com/archon/api/v1/agent/agt123456/session?device_platform=web&biz_id=3&app_id=3001&version_code=22201&unix=1700000000000&timezone_offset=28800&sys_language=zh&lang=zh&uuid=uu-1234&device_id=dev-5678&os_name=Windows&browser_name=Chrome&user_id=42&screen_width=1920&screen_height=1080&token=eyJtok.abc.sig&client=web&region=cn'
    const har = JSON.stringify({ log: { entries: [{ request: { url: sampleUrl, headers: [] } }, { request: { url: 'https://agent.minimaxi.com/', headers: [] } }] } })
    const parsed = parseHar(har)
    assert.equal(parsed.error, undefined)
    assert.equal(parsed.identity.token, 'eyJtok.abc.sig')
    assert.equal(parsed.identity.agentId, 'agt123456')
    assert.equal(parsed.identity.uuid, 'uu-1234')
    assert.equal(parsed.identity.deviceId, 'dev-5678')
    assert.equal(parsed.identity.userId, 42)
    assert.equal(parsed.identity.screenWidth, 1920)
    assert.deepEqual(parsed.missing, [])
})

test('HAR 解析：无 token 时报错并提示', () => {
    const har = JSON.stringify({ log: { entries: [{ request: { url: 'https://agent.minimaxi.com/', headers: [] } }] } })
    const parsed = parseHar(har)
    assert.match(parsed.error, /token/)
})

test('HAR 解析：非法 JSON 报错', () => {
    assert.match(parseHar('not-json').error, /JSON/)
})
