const express = require('express')
const router = express.Router()
const { apiKeyVerify } = require('../middlewares/authorization.js')
const { processRequestBody } = require('../middlewares/chat-middleware.js')
const { prepareResponsesRequest, handleResponses } = require('../controllers/responses.js')

router.post('/v1/responses',
  apiKeyVerify,
  prepareResponsesRequest,
  processRequestBody,
  handleResponses
)

module.exports = router
