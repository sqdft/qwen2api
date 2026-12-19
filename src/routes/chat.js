const express = require('express')
const multer = require('multer')
const router = express.Router()
const { apiKeyVerify } = require('../middlewares/authorization.js')
const { processRequestBody } = require('../middlewares/chat-middleware.js')
const { handleChatCompletion } = require('../controllers/chat.js')
const { isZaiModel } = require('../providers/zai/models.js')
const { handleZaiChatCompletion } = require('../providers/zai/controller.js')
const { isKimiModel, handleKimiChatCompletion } = require('../providers/kimi/controller.js')
const { isMinimaxModel, handleMinimaxChatCompletion } = require('../providers/minimax/controller.js')
const { isMioraModel } = require('../providers/miora/models.js')
const { handleMioraChatCompletion } = require('../providers/miora/controller.js')
const {
    handleImageVideoCompletion,
    handleOpenAIImagesGeneration,
    handleOpenAIImagesEdit,
    handleOpenAIVideoGeneration
} = require('../controllers/chat.image.video.js')

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 100 * 1024 * 1024
    }
})

/**
 * 模型分流：zai: 前缀或裸 GLM 名走 z.ai provider，miora: 前缀走本地 Miora Bridge，
 * 其余原样进入 qwen 链路（middleware/controller 不感知其他 provider 的存在）
 */
const dispatchByModel = (req, res, next) => {
    if (isZaiModel(req.body?.model)) {
        return handleZaiChatCompletion(req, res)
    }
    if (isKimiModel(req.body?.model)) {
        return handleKimiChatCompletion(req, res)
    }
    if (isMinimaxModel(req.body?.model)) {
        return handleMinimaxChatCompletion(req, res)
    }
    if (isMioraModel(req.body?.model)) {
        return handleMioraChatCompletion(req, res)
    }
    next()
}

const selectChatCompletion = (req, res, next) => {
    const ChatCompletionMap = {
        't2t': handleChatCompletion,
        'search': handleChatCompletion,
        't2i': handleImageVideoCompletion,
        't2v': handleImageVideoCompletion,
        'image_edit': handleImageVideoCompletion,
        //   'deep_research': handleDeepResearchCompletion
    }

    const chatType = req.body.chat_type
    const chatCompletion = ChatCompletionMap[chatType]
    if (chatCompletion) {
        chatCompletion(req, res, next)
    } else {
        handleImageVideoCompletion(req, res, next)
    }
}

router.post('/v1/chat/completions',
    apiKeyVerify,
    dispatchByModel,
    processRequestBody,
    selectChatCompletion
)

router.post('/v1/images/generations',
    apiKeyVerify,
    handleOpenAIImagesGeneration
)

router.post('/v1/images/edits',
    apiKeyVerify,
    upload.any(),
    handleOpenAIImagesEdit
)

router.post('/v1/videos',
    apiKeyVerify,
    upload.any(),
    handleOpenAIVideoGeneration
)


module.exports = router
