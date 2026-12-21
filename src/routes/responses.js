const express = require('express')
const router = express.Router()
const { apiKeyVerify } = require('../middlewares/authorization.js')
const { processRequestBody } = require('../middlewares/chat-middleware.js')
const { prepareResponsesRequest, handleResponses, ResponsesResponseAdapter } = require('../controllers/responses.js')
const { isZaiModel } = require('../providers/zai/models.js')
const { handleZaiChatCompletion } = require('../providers/zai/controller.js')
const { isKimiModel, handleKimiChatCompletion } = require('../providers/kimi/controller.js')
const { isMinimaxModel, handleMinimaxChatCompletion } = require('../providers/minimax/controller.js')
const { isMioraModel } = require('../providers/miora/models.js')
const { handleMioraChatCompletion } = require('../providers/miora/controller.js')
const { resolveCandidates, runWithFallback, cloneBody } = require('../utils/model-fallback.js')
const { setRequestModel } = require('../utils/request-context.js')

/**
 * Responses 协议的多通道路由：
 * prepareResponsesRequest 已把 Responses 请求转成 OpenAI chat 格式，
 * 这里按模型前缀直接交给对应 provider；qwen 链路继续走 processRequestBody + handleResponses。
 * provider controller 写出的 OpenAI 响应由 ResponsesResponseAdapter 转回 Responses 事件。
 */
const dispatchByModel = (req, res, next) => {
  const adapter = new ResponsesResponseAdapter(res, req.responsesMeta)
  if (isZaiModel(req.body?.model)) {
    return handleZaiChatCompletion(req, adapter)
  }
  if (isKimiModel(req.body?.model)) {
    return handleKimiChatCompletion(req, adapter)
  }
  if (isMinimaxModel(req.body?.model)) {
    return handleMinimaxChatCompletion(req, adapter)
  }
  if (isMioraModel(req.body?.model)) {
    return handleMioraChatCompletion(req, adapter)
  }
  next()
}

/** 一次候选尝试；ResponsesResponseAdapter 写出的内容同样由回退器捕获，未开始流式即可换下一个 */
const attemptResponses = async (req, res) => {
  if (isZaiModel(req.body?.model)) return handleZaiChatCompletion(req, res)
  if (isKimiModel(req.body?.model)) return handleKimiChatCompletion(req, res)
  if (isMinimaxModel(req.body?.model)) return handleMinimaxChatCompletion(req, res)
  if (isMioraModel(req.body?.model)) return handleMioraChatCompletion(req, res)
  let advanced = false
  await processRequestBody(req, res, () => { advanced = true })
  if (!advanced) return
  return handleResponses(req, res)
}

const aliasDispatch = async (req, res, next) => {
  const { alias, candidates } = resolveCandidates(req.body?.model)
  if (!alias) return dispatchByModel(req, res, next)
  const rawBody = cloneBody(req.body)
  await runWithFallback({
    req,
    res,
    candidates,
    label: `responses-alias:${alias}`,
    attempt: (candidate, proxy) => {
      req.body = cloneBody(rawBody)
      req.body.model = candidate
      setRequestModel(candidate)
      return attemptResponses(req, proxy)
    }
  })
}

router.post('/v1/responses',
  apiKeyVerify,
  prepareResponsesRequest,
  (req, res, next) => { setRequestModel(req.body?.model); next() },
  aliasDispatch,
  processRequestBody,
  handleResponses
)

module.exports = router
