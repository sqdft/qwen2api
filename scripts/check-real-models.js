/**
 * 真实模型列表检测：绕过网关缓存，直连两家上游拉原始目录 + 网关实测可用性
 * 用法: node scripts/check-real-models.js
 *   Kimi   —— 对每个启用账号直拉 GetAvailableModels（上游动态目录，真实来源）
 *   MiniMax—— 对每个启用账号直拉 agent 列表（上游没有模型目录 API，
 *              网关的 m3 / m3-thinking / agent 三个条目都是同一 agent 的不同 mode）
 *   实测   —— 通过本机网关 /v1/chat/completions 逐个模型发一条最小消息验证真实可用性
 *             （含 kimi-k2.5 / kimi:k2.5 两个隐藏别名；会真实的标记会员墙，不冷却账号）
 * 注意: 只读上游; 唯一可能的写是 Kimi token 将过期时的刷新落盘(与服务同行为)
 */
require('dotenv').config()

const kimiPool = require('../src/providers/kimi/pool.js')
const kimiClient = require('../src/providers/kimi/client.js')
const minimaxPool = require('../src/providers/minimax/pool.js')
const minimaxClient = require('../src/providers/minimax/client.js')

const KIMI_MODELS_PATH = '/apiv2/kimi.gateway.config.v1.ConfigService/GetAvailableModels'

async function checkKimi() {
  console.log('\n===== Kimi 上游真实模型目录（直连 GetAvailableModels，绕过 5 分钟缓存）=====')
  await kimiPool.ready()
  const accounts = kimiPool.getEnabledAccounts()
  console.log(`启用账号: ${accounts.length} 个`)
  for (const account of accounts) {
    console.log(`\n--- 账号 ${account.id} ---`)
    try {
      const token = await kimiClient.getAccessToken(account)
      const resp = await kimiClient.http(`${kimiClient.BASE_URL}${KIMI_MODELS_PATH}`, {
        method: 'POST',
        headers: { ...kimiClient.headers(token), Accept: 'application/json', 'Content-Type': 'application/json' },
        body: '{}'
      })
      if (!resp.ok) {
        const text = await resp.text().catch(() => '')
        console.log(`  x 上游 HTTP ${resp.status}: ${text.slice(0, 200)}`)
        continue
      }
      const data = await resp.json()
      const models = data.availableModels || data.available_models || []
      console.log(`  defaultChatModel=${data.defaultChatModel || data.default_chat_model || '-'}`)
      console.log(`  defaultAgentModel=${data.defaultAgentModel || data.default_agent_model || '-'}`)
      console.log(`  模型数: ${models.length}`)
      for (const m of models) {
        console.log(`  - key=${m.key ?? m.modelId ?? m.model_id ?? '?'} | name=${m.displayName || m.display_name || '-'} | scenario=${m.scenario || '-'} | thinking=${m.thinking ?? '-'} | kimiPlusId=${m.kimiPlusId || m.kimi_plus_id || '-'} | agentMode=${m.agentMode || m.agent_mode || '-'}`)
        if (m.description) console.log(`      desc: ${m.description}`)
      }
    } catch (error) {
      console.log(`  x 查询失败: ${error.message}`)
    }
  }
}

async function checkMinimax() {
  console.log('\n===== MiniMax 账号真实 agent 列表（上游无模型目录 API）=====')
  await minimaxPool.ready()
  const accounts = minimaxPool.getEnabledAccounts()
  console.log(`启用账号: ${accounts.length} 个`)
  for (const account of accounts) {
    console.log(`\n--- 账号 ${account.id} (${account.display_name || '未命名'}) agentId=${account.agentId || '未准备'} ---`)
    try {
      const info = await minimaxClient.fetchUserInfo(account)
      console.log(`  账号: ${info.name || info.email || info.phone || info.realUserID || '未知'}`)
    } catch (error) {
      console.log(`  x user/info 失败: ${error.message}`)
    }
    try {
      const agents = await minimaxClient.fetchAgents(account)
      if (!agents.length) console.log('  (上游未返回 agent)')
      for (const a of agents) console.log(`  - agent id=${a.id} role=${a.role || '-'}`)
    } catch (error) {
      console.log(`  x agent 列表失败: ${error.message}`)
    }
  }
}

const LIVE_MODELS = [
  'kimi-k3', 'kimi-k28-preview', 'kimi-k2d6', 'kimi-k2.5', 'kimi:k2.5',
  'minimax-m3', 'minimax-m3-thinking', 'minimax-agent'
]

async function liveTest() {
  const base = `http://127.0.0.1:${process.env.SERVICE_PORT || 3031}`
  const adminKey = String(process.env.API_KEY || '').split(',')[0].trim()
  if (!adminKey) { console.log('\n(未配置 API_KEY，跳过网关实测)'); return }
  console.log(`\n===== 网关实测（${base}/v1/chat/completions，每条只发"只回复两个字：正常"）=====`)
  for (const model of LIVE_MODELS) {
    try {
      const resp = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复两个字：正常' }], max_tokens: 64, stream: false }),
        signal: AbortSignal.timeout(180_000)
      })
      const data = await resp.json().catch(() => ({}))
      if (data.error) console.log(`  x ${model}: ${String(data.error.message || JSON.stringify(data.error)).slice(0, 120)}`)
      else console.log(`  ✓ ${model}: ${JSON.stringify((data.choices?.[0]?.message?.content || '').slice(0, 40))}`)
    } catch (error) {
      console.log(`  x ${model}: ${error.message}`)
    }
    await new Promise(r => setTimeout(r, 2000))
  }
}

;(async () => {
  await checkKimi().catch(e => console.log('Kimi 检测异常:', e.message))
  await checkMinimax().catch(e => console.log('MiniMax 检测异常:', e.message))
  await liveTest().catch(e => console.log('网关实测异常(服务可能未启动):', e.message))
  console.log('\n检测完成')
  process.exit(0)
})()
