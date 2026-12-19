const MEDIA_MARKDOWN_PATTERN = /(!?)\[([^\]\r\n]*)\]\(\s*(https?:\/\/[^\s)]+)\s*(?:["'][^"']*["'])?\)/gi
const VIDEO_EXTENSION_PATTERN = /\.(?:mp4|webm|mov|m4v|ogv|ogg|avi|mkv)(?:$|[?#])/i
const IMAGE_EXTENSION_PATTERN = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif)(?:$|[?#])/i
const SECURITY_CHALLENGE_MARKERS = ['/punish', 'x5secdata', 'action=captcha', 'purecaptcha', 'fail_sys_user_validate', 'rgv587_error']

const appendTextPart = (parts, text) => {
  if (!text) return
  const previous = parts[parts.length - 1]
  if (previous?.type === 'text') previous.text += text
  else parts.push({ type: 'text', text })
}

export const isSecurityChallengeMediaUrl = (value = '') => {
  let normalized = String(value).toLowerCase()
  try { normalized = decodeURIComponent(normalized) } catch (error) { /* 保留原始地址继续检查 */ }
  return SECURITY_CHALLENGE_MARKERS.some(marker => normalized.includes(marker))
}

export const normalizePublicMediaUrl = (value = '') => {
  try {
    const url = new URL(String(value))
    if (!['http:', 'https:'].includes(url.protocol)) return ''
    return url.href
  } catch (error) {
    return ''
  }
}

const detectMediaKind = ({ url, label, imageSyntax }) => {
  const normalizedLabel = String(label || '').toLowerCase()
  if (VIDEO_EXTENSION_PATTERN.test(url) || /(?:^|\b)(?:video|视频)(?:\b|$)/i.test(normalizedLabel)) return 'video'
  if (imageSyntax || IMAGE_EXTENSION_PATTERN.test(url) || /(?:^|\b)(?:image|img|图片|图像)(?:\b|$)/i.test(normalizedLabel)) return 'image'
  return ''
}

export const parseMessageContent = (content = '') => {
  const source = String(content || '')
  if (!source) return []

  const parts = []
  let cursor = 0
  MEDIA_MARKDOWN_PATTERN.lastIndex = 0

  for (const match of source.matchAll(MEDIA_MARKDOWN_PATTERN)) {
    appendTextPart(parts, source.slice(cursor, match.index))
    const rawMarkdown = match[0]
    const imageSyntax = match[1] === '!'
    const label = match[2]?.trim() || (imageSyntax ? '生成图片' : '生成媒体')
    const url = normalizePublicMediaUrl(match[3])
    const kind = url ? detectMediaKind({ url, label, imageSyntax }) : ''

    if (url && kind && isSecurityChallengeMediaUrl(url)) {
      parts.push({ type: 'blocked', text: '已拦截 Qwen 上游安全验证地址，请先在官网完成验证后重试。' })
    } else if (url && kind) {
      parts.push({ type: kind, url, alt: label })
    } else {
      appendTextPart(parts, rawMarkdown)
    }
    cursor = match.index + rawMarkdown.length
  }

  appendTextPart(parts, source.slice(cursor))
  return parts.length ? parts : [{ type: 'text', text: source }]
}

export const mapChatModelOption = (item = {}) => {
  const value = String(item.id || '')
  const label = String(item.display_name || item.name || value)
  const chatTypes = Array.isArray(item?.info?.meta?.chat_type) ? item.info.meta.chat_type.filter(Boolean) : []
  const abilities = item?.info?.meta?.abilities || {}

  return {
    value,
    label,
    chatTypes,
    abilities,
    ownedBy: String(item.owned_by || ''),
    supportsThinking: Boolean(abilities.thinking || item?.info?.meta?.think_skip?.enable === false)
  }
}

/** Parse SSE data without swallowing a structured upstream error. */
export const parseChatStreamPayload = payload => {
  if (payload === '[DONE]') return null
  let parsed
  try { parsed = JSON.parse(payload) } catch (_) { return null }
  if (parsed?.error) {
    const detail = parsed.error
    const error = new Error(typeof detail === 'string' ? detail : detail.message || '聊天上游返回错误')
    error.code = detail.code || null
    throw error
  }
  return parsed
}
