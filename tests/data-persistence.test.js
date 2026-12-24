const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

// 必须在 require 业务模块前固定 file 模式，避免受本机 .env 影响
process.env.DATA_SAVE_MODE = 'file'
process.env.ENABLE_FILE_LOG = 'false'

const DataPersistence = require('../src/utils/data-persistence')
const { updateJsonAtomic, writeJsonAtomicSync } = require('../src/utils/json-store')

const TMP_ROOT = path.join(__dirname, '../.tmp')

const makeWorkdir = () => {
  fs.mkdirSync(TMP_ROOT, { recursive: true })
  return fs.mkdtempSync(path.join(TMP_ROOT, 'persist-'))
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'))

const seed = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
}

const runWorker = (workerFile, args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [workerFile, ...args], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      DATA_SAVE_MODE: 'file',
      ENABLE_FILE_LOG: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', reject)
  child.on('exit', code => {
    if (code === 0) resolve()
    else reject(new Error(`worker exited with ${code}: ${stderr}`))
  })
})

const makeWorker = (dir) => {
  const modulePath = require.resolve('../src/utils/data-persistence')
  const workerFile = path.join(dir, 'worker.js')
  fs.writeFileSync(workerFile, `
const DataPersistence = require(${JSON.stringify(modulePath)})
const dp = new DataPersistence({ dataFilePath: process.argv[2] })
const email = process.argv[3]
const rounds = Number(process.argv[4]) || 6
;(async () => {
  for (let i = 0; i < rounds; i++) {
    await dp.saveAccount(email, {
      password: 'pw-' + i,
      token: 'tok-' + i,
      expires: 1000 + i,
      stats: { chat: { input: i, output: i }, cli: { calls: 0, input: 0, output: 0 } }
    })
  }
})().catch(error => {
  console.error(error && error.stack || error)
  process.exit(1)
})
`, 'utf8')
  return workerFile
}

test('并发保存不同账号不会互相丢更新（进程内）', async (t) => {
  const dir = makeWorkdir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'data.json')

  const writers = Array.from({ length: 12 }, (_, i) => {
    const dp = new DataPersistence({ dataFilePath: file })
    return dp.saveAccount(`u${i}@test.local`, {
      password: `pw-${i}`,
      token: `tok-${i}`,
      stats: { chat: { input: i, output: i }, cli: { calls: 0, input: 0, output: 0 } }
    })
  })
  const results = await Promise.all(writers)
  assert.ok(results.every(Boolean), '每次 saveAccount 都应成功')

  const data = readJson(file)
  assert.equal(data.accounts.length, 12)
  for (let i = 0; i < 12; i += 1) {
    const account = data.accounts.find(item => item.email === `u${i}@test.local`)
    assert.ok(account, `账号 u${i} 应存在`)
    assert.equal(account.token, `tok-${i}`)
  }
})

test('多个独立 Node 进程写同一文件，全部更新都保留', async (t) => {
  const dir = makeWorkdir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'data.json')
  const workerFile = makeWorker(dir)

  const emails = ['p1@test.local', 'p2@test.local', 'p3@test.local', 'p4@test.local']
  await Promise.all(emails.map(email => runWorker(workerFile, [file, email, '8'])))

  const data = readJson(file)
  for (const email of emails) {
    const account = data.accounts.find(item => item.email === email)
    assert.ok(account, `${email} 应写入成功，不能被其他进程覆盖丢失`)
    assert.equal(account.token, 'tok-7')
    assert.equal(account.stats.chat.input, 7)
  }
})

test('部分保存不会清空未传字段（在锁内合并磁盘最新值）', async (t) => {
  const dir = makeWorkdir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'data.json')
  seed(file, {
    accounts: [{ email: 'a@test.local', password: 'pw', token: 't0', stats: { chat: { input: 5, output: 6 }, cli: { calls: 1, input: 2, output: 3 } } }]
  })

  const dp = new DataPersistence({ dataFilePath: file })
  assert.ok(await dp.saveAccount('a@test.local', { token: 't1' }))

  const account = readJson(file).accounts[0]
  assert.equal(account.token, 't1')
  assert.equal(account.password, 'pw', '未传 password 不应被删除')
  assert.equal(account.stats.chat.input, 5, '未传 stats 不应被清零')
})

test('删除账号会落盘，且延迟 stats 写入不会复活账号', async (t) => {
  const dir = makeWorkdir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'data.json')
  seed(file, { accounts: [{ email: 'gone@test.local', password: 'pw', token: 'tok' }] })

  const dp = new DataPersistence({ dataFilePath: file })
  assert.equal(dp.saveAccountStats('gone@test.local', { chat: { input: 9, output: 9 }, cli: { calls: 0, input: 0, output: 0 } }), true)
  assert.equal(dp.cancelPendingStats('gone@test.local'), true, '删除前应能取消待写 stats')

  assert.equal(await dp.deleteAccount('gone@test.local'), true)
  assert.equal(readJson(file).accounts.length, 0, '删除后文件里不应再有该账号')

  // 即使有迟到的 stats-only 写入，也不能把账号以“空壳”形式写回
  assert.ok(await dp.saveAccount('gone@test.local', { stats: { chat: { input: 1, output: 1 }, cli: { calls: 0, input: 0, output: 0 } } }))
  assert.equal(readJson(file).accounts.length, 0)
})

test('批量归档只更新已有账号，保留其他账号、设置与历史', async (t) => {
  const dir = makeWorkdir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'data.json')
  const yesterday = '2026-12-23'
  seed(file, {
    settings: { regularApiKeys: ['sk-keep-me'] },
    accounts: [
      { email: 'a@test.local', password: 'pw-a', token: 'ta', stats: { chat: { input: 10, output: 0 }, cli: { calls: 0, input: 0, output: 0 } }, statsHistory: { [yesterday]: { chat: { input: 100, output: 0 }, cli: { calls: 0, input: 0, output: 0 } } } },
      { email: 'b@test.local', password: 'pw-b', token: 'tb', stats: { chat: { input: 7, output: 0 }, cli: { calls: 0, input: 0, output: 0 } } }
    ]
  })

  const dp = new DataPersistence({ dataFilePath: file })
  await dp.saveAllAccounts([
    // 活跃 worker：把 a 清零，但它的内存历史为空（模拟空闲 worker 或已归档）
    { email: 'a@test.local', password: 'pw-a', token: 'ta', stats: { chat: { input: 0, output: 0 }, cli: { calls: 0, input: 0, output: 0 } }, statsHistory: {} },
    // 旧快照里还有一个已被删除的账号 c：不能写回
    { email: 'c@test.local', password: 'pw-c', token: 'tc', stats: { chat: { input: 1, output: 1 }, cli: { calls: 0, input: 0, output: 0 } } }
  ])

  const data = readJson(file)
  assert.deepEqual(data.settings, { regularApiKeys: ['sk-keep-me'] }, '设置不能被批量保存覆盖')
  assert.equal(data.accounts.length, 2, '不能新增旧快照里的 c，也不能删除 b')
  const a = data.accounts.find(item => item.email === 'a@test.local')
  assert.equal(a.token, 'ta')
  assert.equal(a.stats.chat.input, 0, 'a 的今日计数按传入值清零')
  assert.equal(a.statsHistory[yesterday].chat.input, 100, '磁盘上已有的昨日归档不能被空历史抹掉')
  const b = data.accounts.find(item => item.email === 'b@test.local')
  assert.equal(b.stats.chat.input, 7, '未出现在批量列表里的账号保持原样')
})

test('设置并发合并保存不会互相覆盖', async (t) => {
  const dir = makeWorkdir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'data.json')
  seed(file, { settings: { outThink: true }, accounts: [] })

  const dpA = new DataPersistence({ dataFilePath: file })
  const dpB = new DataPersistence({ dataFilePath: file })

  await Promise.all([
    dpA.mutateSettings(settings => {
      const keys = Array.isArray(settings.regularApiKeys) ? settings.regularApiKeys : []
      settings.regularApiKeys = [...keys, 'sk-a']
      settings.searchInfoMode = 'table'
      return settings
    }),
    dpB.mutateSettings(settings => {
      const keys = Array.isArray(settings.regularApiKeys) ? settings.regularApiKeys : []
      settings.regularApiKeys = [...keys, 'sk-b']
      settings.minimaxThinking = 'on'
      return settings
    }),
    dpA.saveSettings({ chatRetryCount: 3 }),
    dpB.saveSettings({ chatRetryBackoffMs: 250 })
  ])

  const settings = readJson(file).settings
  assert.deepEqual([...settings.regularApiKeys].sort(), ['sk-a', 'sk-b'], '两个 Key 都应保留')
  assert.equal(settings.outThink, true, '未涉及的旧设置保留')
  assert.equal(settings.searchInfoMode, 'table')
  assert.equal(settings.minimaxThinking, 'on')
  assert.equal(settings.chatRetryCount, 3)
  assert.equal(settings.chatRetryBackoffMs, 250)
})

test('残留锁可被回收，文件损坏时报错而不是覆盖', async (t) => {
  const dir = makeWorkdir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'data.json')
  seed(file, { accounts: [] })

  // 伪造一个“持有者已死且已过期”的锁
  const lockPath = `${file}.lock`
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: 999999,
    hostname: require('os').hostname(),
    token: 'stale-token',
    createdAt: Date.now() - 60000
  }), 'utf8')

  const updated = await updateJsonAtomic(file, data => {
    data.accounts = [{ email: 'after-recovery@test.local', token: 'ok' }]
    return data
  }, { timeoutMs: 2000, staleMs: 100 })
  assert.equal(updated.accounts[0].email, 'after-recovery@test.local')
  assert.equal(fs.existsSync(lockPath), false, '事务结束后锁应被释放')

  // 损坏的 JSON：写入应失败且原文件不被覆盖
  const brokenFile = path.join(dir, 'broken.json')
  fs.writeFileSync(brokenFile, '{ not json', 'utf8')
  const dp = new DataPersistence({ dataFilePath: brokenFile })
  assert.equal(await dp.saveAccount('x@test.local', { token: 't', password: 'p' }), false)
  assert.equal(fs.readFileSync(brokenFile, 'utf8'), '{ not json', '解析失败时不能拿空数据覆盖原文件')

  // 原子写本身应留下合法 JSON
  const atomicFile = path.join(dir, 'atomic.json')
  writeJsonAtomicSync(atomicFile, { ok: true })
  assert.deepEqual(readJson(atomicFile), { ok: true })
  assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.tmp')), false, '不应残留临时文件')
})

test('持有者仍存活的锁不会被抢占，等锁超时后报错', async (t) => {
  const dir = makeWorkdir()
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'data.json')
  seed(file, { accounts: [] })

  // 起一个真实存活的进程作为锁持有者
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore' })
  t.after(() => { try { holder.kill() } catch (_) {} })
  await new Promise(resolve => setTimeout(resolve, 200))

  fs.writeFileSync(`${file}.lock`, JSON.stringify({
    pid: holder.pid,
    hostname: require('os').hostname(),
    token: 'live-token',
    createdAt: Date.now()
  }), 'utf8')

  await assert.rejects(
    () => updateJsonAtomic(file, data => data, { timeoutMs: 400, staleMs: 50 }),
    /等待数据文件锁超时/
  )
  assert.deepEqual(readJson(file), { accounts: [] }, '拿不到锁时不能写文件')
  assert.equal(JSON.parse(fs.readFileSync(`${file}.lock`, 'utf8')).token, 'live-token', '不能删除别人的锁')
})
