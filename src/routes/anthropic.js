const express = require('express');
const router = express.Router();
const { apiKeyVerify } = require('../middlewares/authorization.js');
const { handleAnthropicMessages } = require('../controllers/anthropic.js');
const { isZaiModel } = require('../providers/zai/models.js');
const { handleZaiAnthropicMessages } = require('../providers/zai/anthropic.js');
const { isKimiModel, handleKimiAnthropicMessages } = require('../providers/kimi/anthropic.js');
const { isMinimaxModel, handleMinimaxAnthropicMessages } = require('../providers/minimax/anthropic.js');

// zai 分流：zai: 前缀或裸 GLM 名走 z.ai provider，其余进 qwen 链路
const dispatchByModel = (req, res, next) => {
  if (isZaiModel(req.body?.model)) {
    return handleZaiAnthropicMessages(req, res);
  }
  if (isKimiModel(req.body?.model)) {
    return handleKimiAnthropicMessages(req, res);
  }
  if (isMinimaxModel(req.body?.model)) {
    return handleMinimaxAnthropicMessages(req, res);
  }
  next();
};

router.post('/v1/messages',
  apiKeyVerify,
  dispatchByModel,
  handleAnthropicMessages
);

module.exports = router;
