const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')
const vm = require('vm')
const { EventEmitter } = require('events')
const { createBrowserJobQueue } = require('../src/providers/zai/browser-jobs.js')
const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }

test('browser jobs hold the lock through streaming and asynchronous cleanup', async () => {
    const queue = createBrowserJobQueue()
    const stream = deferred(), cleanup = deferred(), started = deferred()
    const events = []
    const first = queue.enqueue(async () => {
        events.push('first:start'); started.resolve()
        await stream.promise
        events.push('first:stream-ended')
        await cleanup.promise
        events.push('first:cleanup-ended')
    }, { timeoutMs: 1000 })
    const second = queue.enqueue(async () => events.push('second:start'), { timeoutMs: 1000 })
    await started.promise
    stream.resolve(); await tick()
    assert.deepEqual(events, ['first:start', 'first:stream-ended'])
    cleanup.resolve()
    await Promise.all([first.done, second.done])
    assert.deepEqual(events, ['first:start', 'first:stream-ended', 'first:cleanup-ended', 'second:start'])
})

test('an expired queued job never navigates or closes the active browser page', async () => {
    const queue = createBrowserJobQueue()
    const gate = deferred(), started = deferred()
    const first = queue.enqueue(async () => { started.resolve(); await gate.promise }, { timeoutMs: 1000 })
    await started.promise
    let ran = false, abortedPage = false
    const second = queue.enqueue(async () => { ran = true }, { timeoutMs: 15, onAbort: async () => { abortedPage = true } })
    await assert.rejects(second.done, error => error.code === 'ZAI_COMPLETION_TIMEOUT' && error.status === 504)
    assert.equal(abortedPage, false)
    gate.resolve(); await first.done; await tick()
    assert.equal(ran, false)
})

test('an active timeout returns promptly and keeps the lock until worker and cancellation finish', async () => {
    const queue = createBrowserJobQueue()
    const worker = deferred(), cleanup = deferred(), cancelStarted = deferred()
    let nextStarted = false
    const first = queue.enqueue(async () => { await worker.promise }, {
        timeoutMs: 15,
        onAbort: async () => { cancelStarted.resolve(); await cleanup.promise }
    })
    const second = queue.enqueue(async () => { nextStarted = true }, { timeoutMs: 1000 })
    await assert.rejects(first.done, error => error.code === 'ZAI_COMPLETION_TIMEOUT')
    await cancelStarted.promise
    worker.resolve(); await tick()
    assert.equal(nextStarted, false)
    cleanup.resolve(); await second.done
    assert.equal(nextStarted, true)
})

test('a failed browser job does not poison the queue', async () => {
    const queue = createBrowserJobQueue()
    const first = queue.enqueue(async () => { throw new Error('detached Frame') }, { timeoutMs: 1000 })
    await assert.rejects(first.done, /detached Frame/)
    const next = queue.enqueue(async () => 'recovered', { timeoutMs: 1000 })
    assert.equal(await next.done, 'recovered')
})

function oracleFixture(options = {}) {
    const filename = path.resolve(__dirname, '../src/providers/zai/oracle.js')
    const events = [], pages = [], launchGate = options.launchGate
    let state = { profileDir: path.resolve(__dirname, '../.tmp/old-auth-profile'), email: 'test@example.test' }
    const config = { zaiOracleHeadless: true, zaiOracleCompletionTimeoutMs: options.timeoutMs || 1000, zaiOracleRotateEvery: 10, zaiOracleCooldownMs: 0 }
    const account = { email: 'test@example.test', token: 'test-session', cookie: 'test-cookie=test-value' }
    const pool = {
        getAllAccounts: () => [account], getAccount: () => account,
        getHealthStats: () => ({ accounts: [{ email: account.email, status: { available: true } }] })
    }
    let navCount = 0, launchOptions, launches = 0
    function pageMock() {
        const id = pages.length
        let closed = false, url = 'about:blank', sent = false, pumpCalls = 0
        const page = {
            isClosed: () => closed, url: () => url,
            setDefaultNavigationTimeout() {}, evaluateOnNewDocument: async () => {},
            cookies: async () => [], deleteCookie: async () => {}, setCookie: async () => {},
            keyboard: { press: async () => {} },
            goto: async value => {
                assert.equal(closed, false, 'must not navigate a closed page')
                navCount++; events.push('goto:' + id); url = value
                if (options.detached && navCount === 2) throw new Error('Attempted to use detached Frame')
            },
            reload: async () => {},
            close: async () => { closed = true; events.push('close:' + id); options.pumpGate?.reject(new Error('Target closed')) },
            evaluate: async (expr, arg) => {
                assert.equal(closed, false, 'must not evaluate a closed page')
                const code = String(expr)
                if (code.includes('localStorage.clear()')) { events.push('storage-cleared:' + id); return true }
                if (code.includes('hasToken:')) return { loaded: true, hasToken: true }
                if (code.includes('aliyunCaptcha-window-popup')) return Boolean(options.challenge)
                if (code.includes('return { chunks, done:')) {
                    pumpCalls++
                    if (options.partial && pumpCalls > 1) throw new Error('Target closed')
                    if (options.pumpGate && id === 0) await options.pumpGate.promise
                    return { chunks: ['data: {"data":{"delta_content":"ok"}}\n\n'], done: !options.partial }
                }
                if (code.includes('const b = document.querySelector')) { if (options.disabledSend) return false; sent = true; events.push('send:' + id); return true }
                if (code.includes('HTMLTextAreaElement')) return true
                if (code.includes('fetch(`/api/v1/chats/')) { events.push('cleanup:' + id); if (options.cleanupGate && id === 0) await options.cleanupGate.promise; return true }
                if (code.includes('window.__zaiLastChatId') && !code.includes('window.__zaiLastChatId =')) return sent ? 'test-chat' : null
                if (code.includes('found:')) return { found: false }
                if (code.includes('window.__zaiHookInstalled')) return undefined
                if (code.includes('document.querySelector')) return true
                return true
            }
        }
        pages.push(page)
        return page
    }
    const browser = new EventEmitter()
    browser.isConnected = () => true
    browser.pages = async () => pages.length ? pages : [pageMock()]
    browser.newPage = async () => pageMock()
    browser.close = async () => { for (const page of pages) if (!page.isClosed()) await page.close(); browser.emit('disconnected') }
    const fakeFs = {
        readFileSync: file => { if (String(file).endsWith('DevToolsActivePort')) throw new Error('missing port'); return JSON.stringify(state) },
        existsSync: () => true, mkdirSync() {}, writeFileSync: (file, text) => { state = JSON.parse(text) }
    }
    const puppeteer = { launch: async value => { launches++; launchOptions = value; if (launchGate) await launchGate.promise; return browser } }
    const logger = new Proxy({}, { get: () => () => {} })
    const moduleObject = { exports: {} }
    const mocks = {
        fs: fakeFs, path, stream: require('stream'), '../../config/index.js': config,
        '../../utils/logger': { logger }, './protocol.js': { getZaiBaseUrl: () => 'https://chat.z.ai', ZAI_USER_AGENT: 'test' },
        './models.js': { getZaiModels: async () => [{ id: 'glm-5.3', name: 'GLM-5.3' }] },
        './browser-jobs.js': { createBrowserJobQueue }, 'puppeteer-core': puppeteer
    }
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        require: name => { assert.ok(name in mocks, 'unexpected dependency: ' + name); return mocks[name] },
        __dirname: path.dirname(filename), module: moduleObject, Buffer, process: { env: {} }, console,
        setTimeout: (fn, ms) => setTimeout(fn, ms === 800 ? 0 : Math.min(ms, 2)), clearTimeout
    }, { filename })
    return { oracle: moduleObject.exports, events, pages, pool, launchOptions: () => launchOptions, launches: () => launches }
}

const params = pool => ({ pool, model: 'glm-5.3', messages: [{ role: 'user', content: 'hello' }] })
const consume = stream => new Promise((resolve, reject) => { let text = ''; stream.on('data', chunk => { text += chunk }); stream.on('end', () => resolve(text)); stream.on('error', reject) })

test('simultaneous browser startup launches once and defaults to a separate headless profile', async () => {
    const launchGate = deferred()
    const f = oracleFixture({ launchGate })
    const one = f.oracle.ensureAlive(), two = f.oracle.ensureAlive()
    assert.equal(f.launches(), 1)
    launchGate.resolve()
    assert.deepEqual(await Promise.all([one, two]), [true, true])
    assert.equal(f.launchOptions().headless, true)
    assert.ok(f.launchOptions().userDataDir.endsWith('zai-chat-profile'))
})

test('real oracle request serialization waits for the previous chat cleanup', async () => {
    const cleanupGate = deferred()
    const f = oracleFixture({ cleanupGate })
    const first = await f.oracle.chatViaPage(params(f.pool))
    const firstText = consume(first.stream)
    const secondReady = f.oracle.chatViaPage(params(f.pool))
    await firstText
    await tick()
    assert.equal(f.events.filter(event => event.startsWith('send:')).length, 1)
    cleanupGate.resolve()
    const second = await secondReady
    assert.match(await consume(second.stream), /ok/)
    assert.equal(f.events.filter(event => event.startsWith('send:')).length, 2)
    assert.ok(f.events.indexOf('cleanup:0') < f.events.lastIndexOf('goto:0'))
})

test('rebinding the same email clears the chat profile before applying the replacement token', async () => {
    const f = oracleFixture()
    const first = await f.oracle.chatViaPage(params(f.pool))
    await consume(first.stream)
    assert.equal(f.events.filter(event => event.startsWith('storage-cleared:')).length, 1)

    f.oracle.rememberSession(path.resolve(__dirname, '../.tmp/new-auth-profile'), 'test@example.test')
    f.pool.getAllAccounts()[0].token = 'replacement-session'
    const second = await f.oracle.chatViaPage(params(f.pool))
    await consume(second.stream)

    assert.equal(f.events.filter(event => event.startsWith('storage-cleared:')).length, 2)
    assert.equal(f.events.filter(event => event.startsWith('send:')).length, 2)
})

test('a detached Frame is retried on a new page and produces a single answer', async () => {
    const f = oracleFixture({ detached: true })
    const result = await f.oracle.chatViaPage(params(f.pool))
    const text = await consume(result.stream)
    assert.equal((text.match(/ok/g) || []).length, 1)
    assert.equal(f.pages.length, 2)
    assert.ok(f.events.indexOf('close:0') < f.events.indexOf('goto:1'))
})

test('an oracle stream timeout reaches the consumer and the next request gets a usable page', async () => {
    const pumpGate = deferred()
    const f = oracleFixture({ pumpGate, timeoutMs: 40 })
    const result = await f.oracle.chatViaPage(params(f.pool))
    await assert.rejects(consume(result.stream), error => error.code === 'ZAI_COMPLETION_TIMEOUT')
    const next = await f.oracle.chatViaPage(params(f.pool))
    assert.match(await consume(next.stream), /ok/)
    assert.equal(f.pages[0].isClosed(), true)
})

function authFixture({ networkOnly = false, guestOnly = false } = {}) {
    const filename = path.resolve(__dirname, '../src/providers/zai/auth.js')
    const events = [], launches = [], accounts = [], deletedDirs = []
    const token = 'eyJ.test.signature'
    const page = new EventEmitter()
    page.isClosed = () => false
    page.url = () => 'https://chat.z.ai/'
    page.setExtraHTTPHeaders = async () => {}
    page.goto = async () => { if (networkOnly) page.emit('request', { headers: () => ({ authorization: 'Bearer ' + token }) }) }
    page.evaluate = async () => networkOnly ? '' : token
    page.cookies = async () => [{ name: 'token', value: token }, { name: 'session', value: 'test-value' }]
    const browser = { pages: async () => [page], close: async () => { events.push('login:closed') } }
    const logger = new Proxy({}, { get: () => () => {} })
    const mocks = {
        fs: { existsSync: () => true, mkdirSync() {}, rmSync: dir => deletedDirs.push(dir) },
        path, crypto: require('crypto'), '../../utils/logger': { logger },
        './protocol.js': { getZaiBaseUrl: () => 'https://chat.z.ai', decodeZaiJwt: () => ({ email: guestOnly ? 'guest-test@guest.com' : 'test@example.test', userId: guestOnly ? 'guest-test' : 'test-user', exp: null }) },
        './binding-log.js': { bindingLog: () => {} },
        './pool.js': { addAccount: (value, name, identity) => { accounts.push({ token: value, identity }); return { ok: true } } },
        'puppeteer-core': { launch: async options => { launches.push(options); return browser } },
        './oracle.js': { rememberSession: (dir, email) => { events.push('session:saved'); assert.ok(events.includes('login:closed')); assert.equal(email, 'test@example.test') } }
    }
    const moduleObject = { exports: {} }
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        require: name => { assert.ok(name in mocks, 'unexpected dependency: ' + name); return mocks[name] },
        __dirname: path.dirname(filename), module: moduleObject, process: { env: {} }, setTimeout, clearTimeout
    }, { filename })
    return { auth: moduleObject.exports, launches, accounts, deletedDirs, events }
}

test('binding automatically saves page token and cookies, closes the login window and preserves its profile', async t => {
    const f = authFixture()
    t.after(() => f.auth.cancelZaiBinding())
    assert.equal((await f.auth.startZaiBinding()).ok, true)
    for (let i = 0; i < 20 && f.auth.getZaiBindingStatus().state !== 'success'; i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(f.auth.getZaiBindingStatus().state, 'success')
    assert.equal(f.launches.length, 1, 'binding must never launch the chat browser')
    assert.equal(f.launches[0].headless, false)
    assert.equal(f.launches[0].defaultViewport, null, 'binding should use the actual desktop viewport')
    assert.ok(f.launches[0].args.includes('--start-maximized'))
    assert.ok(!f.launches[0].args.some(arg => arg.startsWith('--window-size=')))
    assert.deepEqual(f.events, ['login:closed', 'session:saved'])
    assert.equal(f.accounts[0].token, 'eyJ.test.signature')
    assert.equal(f.accounts[0].identity.cookie, 'token=eyJ.test.signature; session=test-value')
    assert.equal(f.accounts[0].identity.browserProfileDir, f.launches[0].userDataDir)
    assert.equal(f.deletedDirs.length, 0)
    const firstProfile = f.launches[0].userDataDir
    assert.equal((await f.auth.startZaiBinding()).ok, true)
    assert.notEqual(f.launches[1].userDataDir, firstProfile)
    await f.auth.cancelZaiBinding()
    assert.equal(f.deletedDirs.includes(firstProfile), false)
})

test('automatic binding retains Authorization listening as a fallback when localStorage is empty', async t => {
    const f = authFixture({ networkOnly: true })
    t.after(() => f.auth.cancelZaiBinding())
    await f.auth.startZaiBinding()
    for (let i = 0; i < 20 && f.auth.getZaiBindingStatus().state !== 'success'; i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(f.auth.getZaiBindingStatus().state, 'success')
    assert.equal(f.accounts[0].token, 'eyJ.test.signature')
})

test('automatic binding ignores guest sessions and keeps waiting for a real account', async t => {
    const f = authFixture({ guestOnly: true })
    t.after(() => f.auth.cancelZaiBinding())
    await f.auth.startZaiBinding()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(f.auth.getZaiBindingStatus().state, 'waiting_login')
    assert.match(f.auth.getZaiBindingStatus().message, /游客会话/)
    assert.equal(f.accounts.length, 0)
})

test('a partial response is never retried or appended to a second answer', async () => {
    const f = oracleFixture({ partial: true })
    const result = await f.oracle.chatViaPage(params(f.pool))
    let text = ''
    result.stream.on('data', chunk => { text += chunk })
    await assert.rejects(consume(result.stream), /Target closed/)
    assert.equal((text.match(/ok/g) || []).length, 1)
    assert.equal(f.events.filter(event => event.startsWith('send:')).length, 1)
})

test('a visible security challenge returns an actionable error without automatic retry', async () => {
    const f = oracleFixture({ challenge: true })
    const result = await f.oracle.chatViaPage(params(f.pool))
    await assert.rejects(consume(result.stream), error => error.code === 'ZAI_CAPTCHA_CHALLENGED')
    assert.equal(f.events.filter(event => event.startsWith('send:')).length, 0)
    assert.equal(f.pages.length, 1)
})

test('an unavailable native send button fails explicitly instead of starting an endless wait', async () => {
    const f = oracleFixture({ disabledSend: true })
    const result = await f.oracle.chatViaPage(params(f.pool))
    await assert.rejects(consume(result.stream), /发送按钮.*未就绪/)
    assert.equal(f.events.filter(event => event.startsWith('send:')).length, 0)
})
