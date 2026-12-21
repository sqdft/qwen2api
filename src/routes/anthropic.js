const express = require('express');
const router = express.Router();
const { apiKeyVerify } = require('../middlewares/authorization.js');
const { handleAnthropicMessages } = require('../controllers/anthropic.js');
const { isZaiModel } = require('../providers/zai/models.js');
const { handleZaiAnthropicMessages } = require('../providers/zai/anthropic.js');
const { isKimiModel, handleKimiChatCompletion } = require('../providers/kimi/controller.js');
const { isMinimaxModel, handleMinimaxChatCompletion } = require('../providers/minimax/controller.js');
const { isMioraModel } = require('../providers/miora/models.js');
const { handleMioraChatCompletion } = require('../providers/miora/controller.js');
const { handleOpenAIAsAnthropic } = require('../utils/anthropic-adapter.js');
const { resolveCandidates } = require('../utils/model-fallback.js');
const { setRequestModel } = require('../utils/request-context.js');

// 按模型前缀分流：z.ai 走自带 Anthropic 适配器；kimi/minimax/miora 走通用适配器
const dispatchByModel = (req, res, next) => {
  if (isZaiModel(req.body?.model)) {
    return handleZaiAnthropicMessages(req, res);
  }
  if (isKimiModel(req.body?.model)) {
    return handleOpenAIAsAnthropic(req, res, handleKimiChatCompletion);
  }
  if (isMinimaxModel(req.body?.model)) {
    return handleOpenAIAsAnthropic(req, res, handleMinimaxChatCompletion);
  }
  if (isMioraModel(req.body?.model)) {
    return handleOpenAIAsAnthropic(req, res, handleMioraChatCompletion);
  }
  next();
};

// Anthropic 协议先解析别名到首个候选（暂不做跨候选流式回退，避免重复内容）
const resolveAlias = (req, res, next) => {
  const { candidates } = resolveCandidates(req.body?.model);
  if (candidates[0]) req.body.model = candidates[0];
  setRequestModel(req.body.model);
  next();
};

router.post('/v1/messages',
  apiKeyVerify,
  resolveAlias,
  dispatchByModel,
  handleAnthropicMessages
);

module.exports = router;
