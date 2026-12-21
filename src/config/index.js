const dotenv = require('dotenv')
dotenv.config()

/**
 * 解析API_KEY环境变量，支持逗号分隔的多个key
 * @returns {Object} 包含apiKeys数组和adminKey的对象
 */
const parseApiKeys = () => {
    const apiKeyEnv = process.env.API_KEY
    if (!apiKeyEnv) {
        return { apiKeys: [], adminKey: null }
    }

    const keys = apiKeyEnv.split(',').map(key => key.trim()).filter(key => key.length > 0)
    return {
        apiKeys: keys,
        adminKey: keys.length > 0 ? keys[0] : null
    }
}

const { apiKeys, adminKey } = parseApiKeys()

const config = {
    dataSaveMode: process.env.DATA_SAVE_MODE || "none",
    apiKeys: apiKeys,
    adminKey: adminKey,
    batchLoginConcurrency: Math.max(1, parseInt(process.env.BATCH_LOGIN_CONCURRENCY) || 5),
    // 模型列表缓存有效期（秒），过期后下次请求自动刷新；0 = 永不过期（旧版行为）
    modelsCacheTtl: process.env.MODELS_CACHE_TTL !== undefined ? Math.max(0, parseInt(process.env.MODELS_CACHE_TTL, 10) || 0) : 3600,
    // 默认只监听回环地址：此前默认 null 会让 app.listen(port) 绑定 0.0.0.0，
    // 局域网内任何设备都能访问管理面板，而启动日志却显示 localhost，预期与实际不符。
    // 需要局域网访问时显式设置 LISTEN_ADDRESS=0.0.0.0
    listenAddress: process.env.LISTEN_ADDRESS || '127.0.0.1',
    listenPort: process.env.SERVICE_PORT || 3000,
    searchInfoMode: process.env.SEARCH_INFO_MODE === 'table' ? "table" : "text",
    outThink: process.env.OUTPUT_THINK === 'true' ? true : false,
    // 推理输出格式：默认 false = 推理走 reasoning_content 字段；true = 旧版行为（<think> 并入 content）
    legacyReasoningInContent: process.env.LEGACY_REASONING_IN_CONTENT === 'true' ? true : false,
    redisURL: process.env.REDIS_URL || null,
    autoRefresh: true,
    autoRefreshInterval: 6 * 60 * 60,
    cacheMode: process.env.CACHE_MODE || "default",
    logLevel: process.env.LOG_LEVEL || "INFO",
    // 默认开启文件日志；显式 ENABLE_FILE_LOG=false 才关闭
    enableFileLog: process.env.ENABLE_FILE_LOG !== 'false',
    logDir: process.env.LOG_DIR || "./logs",
    maxLogFileSize: parseInt(process.env.MAX_LOG_FILE_SIZE) || 10,
    maxLogFiles: parseInt(process.env.MAX_LOG_FILES) || 5,
    // 自定义反代URL配置
    qwenChatProxyUrl: process.env.QWEN_CHAT_PROXY_URL || "https://chat.qwen.ai",
    qwenCliProxyUrl: process.env.QWEN_CLI_PROXY_URL || "https://portal.qwen.ai",
    // z.ai（国际版 GLM）provider 配置
    zaiBaseUrl: process.env.ZAI_BASE_URL || "https://chat.z.ai",
    // 上游前端改版后 WAF 可能因版本过旧拦截，可通过 ZAI_FE_VERSION 手动对齐
    zaiFeVersion: process.env.ZAI_FE_VERSION || null,
    // 代理配置
    proxyUrl: process.env.PROXY_URL || null,
    // CLI 账户初始化开关（OAuth 设备授权流程需要人工确认，默认关闭避免初始化失败刷屏）
    cliEnabled: process.env.ENABLE_CLI === 'true',
    // chat 请求重试配置（运行时可被 web UI 覆盖，见 src/utils/data-persistence.js#loadSettings）
    chatRetryCount: Math.max(0, parseInt(process.env.CHAT_RETRY_COUNT, 10) || 1),
    chatRetryBackoffMs: Math.max(0, parseInt(process.env.CHAT_RETRY_BACKOFF_MS, 10) || 400),
    // MiniMax 深度思考三态开关：auto=按模型名 -thinking 后缀 / on=全部强制开 / off=全部强制关
    // 运行时可被 web UI 覆盖并持久化（settings.setMinimaxThinking），请求体 minimax_thinking 优先级最高
    minimaxThinking: 'auto',
    // 模型别名 + 自动降级链：{ "gpt-4o": ["glm-5.2", "kimi-k2.5"] }
    // Web UI 可覆盖并持久化；请求命中别名时按顺序尝试，失败且尚未开始流式输出才切下一个
    modelAliases: {},
    // z.ai oracle 浏览器通道：请求间最小间隔（防连续请求触发阿里云验证码，0 关闭）
    zaiOracleCooldownMs: (() => {
        const v = parseInt(process.env.ZAI_ORACLE_COOLDOWN_MS, 10)
        return Number.isFinite(v) && v >= 0 ? v : 2000
    })(),
    // z.ai oracle 浏览器通道：同一账号连续使用多少次后切换下一个（cookie 轮换）
    zaiOracleRotateEvery: Math.max(1, parseInt(process.env.ZAI_ORACLE_ROTATE_EVERY, 10) || 10),
    zaiOracleHeadless: !['0', 'false', 'no', 'off'].includes(String(process.env.ZAI_ORACLE_HEADLESS ?? 'true').toLowerCase()),
    zaiOracleCompletionTimeoutMs: (() => {
        const v = parseInt(process.env.ZAI_ORACLE_COMPLETION_TIMEOUT_MS, 10)
        return Number.isFinite(v) && v >= 30_000 ? v : 180_000
    })(),
    // miora（miora.design 网页端 Agent）
    // 默认走本地 puppeteer 驱动（不依赖外部服务）；若显式配置 MIORA_BRIDGE_URL，
    // 则改为转发到该地址——保留为原生驱动出问题时的兜底开关。
    mioraBridgeUrl: (process.env.MIORA_BRIDGE_URL || '').replace(/\/+$/, ''),
    // 仅 bridge 模式下、且 Miora Bridge 开启 MIORA_REQUIRE_API_KEY 时才需要填
    mioraBridgeApiKey: process.env.MIORA_BRIDGE_API_KEY || null,
    // 原生驱动打开的页面地址
    mioraBrowserUrl: process.env.MIORA_BROWSER_URL || "https://miora.design/file/735251894274023",
    // 原生驱动是否后台运行；false 可显示窗口便于人工诊断
    mioraHeadless: !['0', 'false', 'no', 'off'].includes(String(process.env.MIORA_HEADLESS ?? 'true').toLowerCase()),
    // 单次补全最长等待时间（毫秒）。UI 自动化较慢，默认给足 300 秒。
    // MIORA_BRIDGE_TIMEOUT_MS 为旧名，保留兼容。
    mioraTimeoutMs: (() => {
        const v = parseInt(process.env.MIORA_TIMEOUT_MS || process.env.MIORA_BRIDGE_TIMEOUT_MS, 10)
        return Number.isFinite(v) && v >= 30_000 ? v : 300_000
    })()
}

module.exports = config
