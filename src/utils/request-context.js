const { AsyncLocalStorage } = require('async_hooks')

/**
 * 请求上下文：用 AsyncLocalStorage 把 requestId 带进异步调用链，
 * 这样 provider / 账号池 / 上游请求里的 logger 不需要逐个透传参数，
 * 也能在日志里关联到同一次 HTTP 请求。
 *
 * 另外承载 apiKeyId（admin / key2 / ...）与请求模型，供用量台账按维度记账。
 */
const storage = new AsyncLocalStorage()

const runWithRequestId = (requestId, fn) => storage.run({ requestId }, fn)

const getRequestId = () => storage.getStore()?.requestId || null

const setApiKeyId = keyId => {
  const store = storage.getStore()
  if (store) store.apiKeyId = keyId || null
}

const getApiKeyId = () => storage.getStore()?.apiKeyId || null

const setRequestModel = model => {
  const store = storage.getStore()
  if (store) store.model = model || null
}

const getRequestModel = () => storage.getStore()?.model || null

module.exports = { runWithRequestId, getRequestId, setApiKeyId, getApiKeyId, setRequestModel, getRequestModel }
