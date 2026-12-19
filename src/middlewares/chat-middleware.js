const { generateUUID } = require('../utils/tools.js')
const { isChatType, isThinkingEnabled, parserModel, parserMessages } = require('../utils/chat-helpers.js')
const { buildToolSystemPrompt, foldToolMessages } = require('../utils/tool-prompt.js')
const { logger } = require('../utils/logger')
const { getLatestModels } = require('../models/models-map.js')

const SUPPORTED_CHAT_TYPES = new Set(['t2t', 'search', 't2i', 't2v', 'image_edit'])
const normalizeModelIdentifier = value => String(value || '').trim().toLowerCase()

const resolveChatType = (model, requestedChatType) => {
  if (requestedChatType === undefined || requestedChatType === null || requestedChatType === '') {
    return isChatType(model)
  }
  const normalized = String(requestedChatType).trim().toLowerCase()
  return SUPPORTED_CHAT_TYPES.has(normalized) ? normalized : null
}

const validateDetectedModelCapability = async (model, parsedModel, chatType) => {
  const models = await getLatestModels()
  if (!Array.isArray(models) || models.length === 0) return { valid: true }

  const candidates = new Set([normalizeModelIdentifier(model), normalizeModelIdentifier(parsedModel)])
  const detectedModel = models.find(item =>
    candidates.has(normalizeModelIdentifier(item?.id)) || candidates.has(normalizeModelIdentifier(item?.name))
  )
  if (!detectedModel) return { valid: true }

  const chatTypes = Array.isArray(detectedModel?.info?.meta?.chat_type)
    ? detectedModel.info.meta.chat_type.filter(Boolean)
    : []
  const valid = chatType === 't2t' ? chatTypes.length === 0 || chatTypes.includes('t2t') : chatTypes.includes(chatType)
  return { valid, chatTypes, model: detectedModel.id }
}

/**
 * 处理聊天请求体的中间件
 * 解析和转换请求参数为内部格式
 */
const processRequestBody = async (req, res, next) => {
  try {
    // 获取请求体原始数据
    let {
      messages,            // 消息历史
      model,               // 模型
      stream,              // 流式输出
      enable_thinking,     // 是否启用思考
      thinking_budget,      // 思考预算
      size,                  //图片尺寸
      tools,                // 工具列表（OpenAI function calling）
      tool_choice,          // 工具调用控制
      chat_type,            // chat type
      conversation_id       // local conversation binding
    } = req.body

    const now = Math.floor(Date.now() / 1000)
    const fid = generateUUID()
    const resolvedChatType = resolveChatType(model, chat_type)
    if (!resolvedChatType) {
      return res.status(400).json({
        error: `不支持的 chat_type: ${chat_type}. Supported: ${[...SUPPORTED_CHAT_TYPES].join(', ')}`
      })
    }

    const parsedModel = await parserModel(model)
    const capability = await validateDetectedModelCapability(model, parsedModel, resolvedChatType)
    if (!capability.valid) {
      return res.status(400).json({
        error: `模型 ${capability.model || model} 未检测到 ${resolvedChatType} capability`,
        model: capability.model || model,
        requested_chat_type: resolvedChatType,
        available_chat_types: capability.chatTypes || []
      })
    }

    const thinkingConfig = await isThinkingEnabled(model, enable_thinking, thinking_budget)

    // 构造上游请求体
    const body = {
      stream: stream !== false,
      version: '2.1',
      incremental_output: true,
      chat_id: null,                    // 由 sendChatRequest 填充
      chatId: null,
      chat_mode: 'normal',
      model: parsedModel,
      parent_id: null,
      parentId: null,
      messages: [{
        id: null,
        fid: fid,
        parentId: null,
        parent_id: null,
        childrenIds: [generateUUID()],
        role: 'user',                   // 取最后一条消息的角色
        content: '',                    // 由下方 parserMessages 填充
        user_action: 'chat',
        files: [],
        timestamp: now,
        models: [parsedModel],
        model: '',
        chat_type: resolvedChatType,
        feature_config: {
          output_schema: 'phase', // 必需：缺失时上游不再返回 delta.phase，chat.js 会丢弃全部增量（completion=0）
          thinking_enabled: thinkingConfig.thinking_enabled,
          research_mode: 'normal',
          auto_thinking: true,
          thinking_mode: 'Auto',
          thinking_format: 'summary', // 与官方 FE + Max 模型 meta 一致
          auto_search: true
        },
        extra: { meta: { subChatType: resolvedChatType } },
        sub_chat_type: resolvedChatType
      }],
      timestamp: now
    }

    // 处理 stream 参数
    if (stream === true || stream === 'true') {
      body.stream = true
    } else {
      body.stream = false
    }

    // 处理 tools 参数 : 通过提示词为网页版模型注入工具调用能力
    const chatType = resolvedChatType
    const hasTools = Array.isArray(tools) && tools.length > 0 && chatType === 't2t'
    let preparedMessages = messages
    let toolSystemPrompt = ''
    if (hasTools) {
      toolSystemPrompt = buildToolSystemPrompt(tools, { tool_choice })
      preparedMessages = foldToolMessages(messages || [])
      req.has_tools = true
      req.tool_choice = tool_choice || 'auto'
    } else {
      req.has_tools = false
    }

    // 处理 messages 参数 : 消息历史（返回 OpenAI 格式消息数组）
    const parsedMessages = await parserMessages(preparedMessages, thinkingConfig, chatType)
    // A reused upstream chat receives only the latest local message. Full local history
    // is reserved for seeding a newly created or recovered upstream chat.
    const latestSourceMessage = Array.isArray(preparedMessages) && preparedMessages.length > 0
      ? preparedMessages[preparedMessages.length - 1]
      : null
    const latestParsedMessages = latestSourceMessage
      ? await parserMessages([latestSourceMessage], thinkingConfig, chatType)
      : []

    // 将解析后的消息填充到 React UI 格式的消息对象中
    // 取最后一条用户消息作为主消息内容，历史消息通过 content 传递
    const lastMessage = parsedMessages[parsedMessages.length - 1] || { role: 'user', content: '' }
    body.messages[0].role = lastMessage.role || 'user'
    body.messages[0].content = lastMessage.content || ''
    body.messages[0].chat_type = chatType
    body.messages[0].sub_chat_type = chatType
    body.messages[0].feature_config.thinking_enabled = thinkingConfig.thinking_enabled

    // 工具提示词拼接到用户消息内容上
    const applyToolPrompt = message => {
      if (!message || !hasTools || !toolSystemPrompt) return
      const msgContent = message.content
      if (typeof msgContent === 'string') {
        message.content = `${toolSystemPrompt}\n\n${msgContent}`
      } else if (Array.isArray(msgContent)) {
        const textIdx = msgContent.findIndex(c => c?.type === 'text')
        if (textIdx >= 0) {
          msgContent[textIdx].text = `${toolSystemPrompt}\n\n${msgContent[textIdx].text || ''}`
        } else {
          msgContent.unshift({ type: 'text', text: toolSystemPrompt })
        }
      }
    }
    applyToolPrompt(body.messages[0])
    const latestMessage = latestParsedMessages[0] || body.messages[0]
    applyToolPrompt(latestMessage)

    // 保存完整消息历史供下游使用（用于多轮对话上下文）
    // Keep the local conversation ID for upstream-session binding; request.js strips it before forwarding.
    req.parsed_messages = parsedMessages
    // Keep local conversation metadata on the final body object. Previously these
    // fields were assigned to the old req.body and then discarded by req.body = body,
    // which made every request look stateless and created a new upstream chat.
    const headerConversationId = req.get?.('X-Qwen-Conversation-Id') || req.headers?.['x-qwen-conversation-id'] || ''
    body.conversation_id = (typeof conversation_id === 'string' ? conversation_id : headerConversationId).trim()
    // Internal metadata; request.js removes these fields before forwarding upstream.
    body.__qwen_seed_message = body.messages[0]
    body.__qwen_latest_message = latestMessage
    req.enable_thinking = thinkingConfig.thinking_enabled
    req.enable_web_search = chatType === 'search' ? true : false

    // 顶层 chat_type 供路由选择器使用 (selectChatCompletion)
    body.chat_type = chatType

    // 处理图片尺寸
    if (size) {
      body.size = size
    }

    // 处理请求体,将body赋值给req.body
    req.body = body

    next()
  } catch (e) {
    logger.error('处理请求体时发生错误', 'MIDDLEWARE', '', e)
    res.status(500)
      .json({
        status: 500,
        message: "在处理请求体时发生错误 ~ ~ ~"
      })
  }
}

module.exports = {
  processRequestBody,
  resolveChatType,
  validateDetectedModelCapability
}
