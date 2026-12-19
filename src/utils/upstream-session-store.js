const fs = require('fs').promises
const path = require('path')
const { logger } = require('./logger')

const SESSION_FILE = path.join(__dirname, '../../data/upstream-chat-sessions.json')
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const SESSION_LIMIT = 1000

let state = null
let loadedMtimeMs = 0
let loadPromise = null
let writeQueue = Promise.resolve()
let operationQueue = Promise.resolve()

const normalizeState = value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const source = value.sessions && typeof value.sessions === 'object' ? value.sessions : value
  const result = {}
  for (const [key, session] of Object.entries(source)) {
    if (!key || !session || typeof session !== 'object' || !session.chatId) continue
    result[key] = {
      chatId: String(session.chatId),
      createdAt: Number(session.createdAt) || Date.now(),
      lastUsedAt: Number(session.lastUsedAt) || Date.now(),
      parentId: session.parentId ? String(session.parentId) : null,
      responseId: session.responseId ? String(session.responseId) : null,
      // A chat_id alone does not prove that the first completion received the
      // local history. Old records intentionally default to false so the next
      // request seeds them safely after an upgrade or interrupted first turn.
      seeded: session.seeded === true
    }
  }
  return result
}

const prune = sessions => {
  const now = Date.now()
  for (const [key, session] of Object.entries(sessions)) {
    if (now - session.lastUsedAt > SESSION_TTL_MS) delete sessions[key]
  }
  const keys = Object.keys(sessions)
  if (keys.length <= SESSION_LIMIT) return
  keys.sort((a, b) => sessions[a].lastUsedAt - sessions[b].lastUsedAt)
    .slice(0, keys.length - SESSION_LIMIT)
    .forEach(key => delete sessions[key])
}

const loadFromDisk = async () => {
  try {
    const stat = await fs.stat(SESSION_FILE)
    const content = await fs.readFile(SESSION_FILE, 'utf8')
    state = normalizeState(JSON.parse(content))
    loadedMtimeMs = stat.mtimeMs
    const before = Object.keys(state).length
    prune(state)
    if (Object.keys(state).length !== before) await persist()
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn(`读取上游会话持久化文件失败: ${error.message}`, 'CHAT')
    state = {}
    loadedMtimeMs = 0
  }
}

const ensureLoaded = async () => {
  if (loadPromise) return loadPromise
  loadPromise = loadFromDisk().finally(() => { loadPromise = null })
  return loadPromise
}

const refreshIfChanged = async () => {
  await ensureLoaded()
  try {
    const stat = await fs.stat(SESSION_FILE)
    if (stat.mtimeMs > loadedMtimeMs) await loadFromDisk()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

const persist = async () => {
  const snapshot = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), sessions: state }, null, 2)
  writeQueue = writeQueue.then(async () => {
    await fs.mkdir(path.dirname(SESSION_FILE), { recursive: true })
    const temporaryFile = `${SESSION_FILE}.${process.pid}.tmp`
    await fs.writeFile(temporaryFile, snapshot, 'utf8')
    await fs.rename(temporaryFile, SESSION_FILE)
    try {
      loadedMtimeMs = (await fs.stat(SESSION_FILE)).mtimeMs
    } catch (_) { /* best effort */ }
  }).catch(error => {
    logger.warn(`写入上游会话持久化文件失败: ${error.message}`, 'CHAT')
  })
  return writeQueue
}

const runExclusive = operation => {
  const next = operationQueue.then(operation)
  operationQueue = next.catch(() => {})
  return next
}

const get = key => runExclusive(async () => {
  await refreshIfChanged()
  const session = state[key]
  return session ? { ...session } : null
})

const set = (key, session) => runExclusive(async () => {
  await refreshIfChanged()
  state[key] = {
    chatId: String(session.chatId),
    createdAt: Number(session.createdAt) || Date.now(),
    lastUsedAt: Number(session.lastUsedAt) || Date.now(),
    parentId: session.parentId ? String(session.parentId) : null,
    responseId: session.responseId ? String(session.responseId) : null,
    seeded: session.seeded === true
  }
  prune(state)
  await persist()
})

const remove = key => runExclusive(async () => {
  await refreshIfChanged()
  if (!state[key]) return
  delete state[key]
  await persist()
})

module.exports = {
  SESSION_FILE,
  SESSION_TTL_MS,
  SESSION_LIMIT,
  get,
  set,
  remove,
  prune: () => runExclusive(async () => {
    await refreshIfChanged()
    prune(state)
    await persist()
  })
}
