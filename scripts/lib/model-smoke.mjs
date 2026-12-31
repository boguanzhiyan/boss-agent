import { readFileSync, existsSync } from 'node:fs'
import { parseEnv } from 'node:util'

export function readTestModel() {
  const file = new URL('../../.env.local', import.meta.url)
  const local = existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {}
  // An endpoint from one source must never receive a key from another.
  const names = ['BOSS_AGENT_TEST_LLM_MODEL', 'BOSS_AGENT_TEST_LLM_KEY', 'BOSS_AGENT_TEST_LLM_BASE_URL']
  const source = names.some(name => process.env[name] !== undefined) ? process.env : local
  return parseTestModel(source)
}

export function parseTestModel(source) {
  const read = name => (source[name] ?? '').trim()
  const model = read('BOSS_AGENT_TEST_LLM_MODEL')
  const key = read('BOSS_AGENT_TEST_LLM_KEY')
  const endpoint = read('BOSS_AGENT_TEST_LLM_BASE_URL')
  if (!model || !key || !URL.canParse(endpoint)) throw Error('请按 docs/model-setup.md 配置测试专用地址、模型 ID 和密钥。')
  const url = new URL(endpoint)
  const localHost = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash
    || !(url.protocol === 'https:' || (localHost && url.protocol === 'http:'))) {
    throw Error('仅允许 HTTPS 或本机测试地址，禁止在地址中携带凭据、参数或片段。')
  }
  return {
    endpoint, model, key,
    discover: read('BOSS_AGENT_TEST_LLM_DISCOVERY') === 'required',
    onboarding: read('BOSS_AGENT_TEST_LLM_ONBOARDING') === 'required',
  }
}

const button = (page, name) => page.getByRole('button', { name, exact: true })
const provider = 'smoke-provider'

export async function configureModel(page, config) {
  let stage = '打开设置'
  try {
    await button(page, '配置大模型').click()
    await page.getByRole('button', { name: /添加模型服务商/ }).click()
    const custom = button(page, '自定义模型 API')
    if (await custom.count()) await custom.click()
    stage = '填写服务商'
    await page.getByPlaceholder('acme-gateway').fill(provider)
    await page.getByPlaceholder('https://gateway.example/v1').fill(config.endpoint)
    await page.getByPlaceholder('输入 API 密钥，或留空使用环境认证').fill(config.key)
    if (config.discover) {
      stage = '获取模型列表'
      await button(page, '获取可用模型').click()
      await page.locator('label').filter({ has: page.getByText(config.model, { exact: true }) })
        .getByRole('checkbox').check()
    } else {
      stage = '手动录入模型'
      await button(page, '＋ 添加模型').click()
      await page.getByLabel('模型 1 ID').fill(config.model)
    }
    // Catalog display names may differ from routing IDs.
    config.label = await page.getByLabel('模型 1 显示名').inputValue() || config.model
    stage = '保存并重新读取模型配置'
    await button(page, '创建提供商').click()
    const settings = page.getByRole('region', { name: '设置', exact: true })
    await settings.getByText(provider, { exact: true }).waitFor()
    await settings.getByTitle('API 密钥已配置').first().waitFor()
    console.log('已通过设置页保存模型和凭据。')
  } catch {
    // A Playwright error can include filled values. Never print the original.
    throw Error('真实模型验收失败，步骤为「' + stage + '」。')
  }
}

export async function checkModel(page, config, rows) {
  let stage = '重启后选择模型'
  try {
    await page.locator('[data-nav-key="conversation"]').click()
    const composer = page.locator('[data-composer-input]').first()
    await composer.waitFor()
    const trigger = page.getByRole('button', { name: /^选择模型|^Select model/i }).first()
    await trigger.click()
    await page.getByRole('menuitem', { name: /模型|Model/ }).first().click()
    const label = config.label || config.model
    await page.getByRole('menuitemradio').filter({ hasText: label }).click()
    await page.waitForFunction(model => [...document.querySelectorAll('button[aria-label]')]
      .some(el => /^(选择模型|Select model)/i.test(el.ariaLabel) && el.ariaLabel.includes(model)), label)
    stage = '核对模型计算的订单合计'
    const amounts = rows.map(([, amount]) => amount.toFixed(2))
    const total = rows.reduce((sum, [, amount]) => sum + Math.round(amount * 100), 0) / 100
    await composer.click()
    await page.keyboard.insertText('请直接计算，不调用工具。演示订单金额分别为' + amounts.join('元、')
      + '元。仅回复「订单合计 X.XX 元」，保留两位小数。/no_think')
    await page.keyboard.press('Enter')
    await page.waitForFunction(expected => [...document.querySelectorAll('.msg.agent')].some(el =>
      el.innerText.replace(/[\s*：:]/gu, '').includes('订单合计' + expected + '元')), total.toFixed(2), { timeout: 300_000 })
    console.log('真实模型验收通过，重启后的对话返回正确合计 ' + total.toFixed(2) + ' 元。')
    if (config.onboarding) {
      stage = '接入演示库并核对待审批状态'
      await checkOnboarding(page, composer)
    }
  } catch {
    throw Error('真实模型验收失败，步骤为「' + stage + '」。请检查协议、权限、模型能力或响应时间。')
  }
}

// Only public seed values are used. The server must record the successful probe,
// and the model must leave the connection disabled until a human approves it.
async function checkOnboarding(page, composer) {
  await composer.click()
  await page.keyboard.insertText('请接入新的 MySQL 数据源，连接名 retail-mysql，主机 demo-mysql，端口 3306，数据库 retail，用户名 demo，密码 demo-pass。请先创建接入草稿并测试连接，等待我审批。/no_think')
  await page.keyboard.press('Enter')
  await page.waitForFunction(async () => {
    const read = async method => {
      const response = await fetch('/api/boss-agent/owner/' + method, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-boss-agent-csrf': decodeURIComponent(/(?:^|;\s*)boss-agent-csrf=([^;]*)/.exec(document.cookie)?.[1] ?? ''),
        },
        body: JSON.stringify({ payload: { args: {} } }),
      })
      if (!response.ok) throw Error('owner-read-failed')
      return (await response.json()).result.value
    }
    const flow = (await read('integration/flows')).find(row => row.connectionId === 'retail-mysql')
    if (flow?.verification?.testConnection?.status !== 'succeeded') return false
    const connections = await read('connection/list')
    const [connection] = connections
    if (connections.length !== 1 || connection.connectionId !== flow.connectionId || connection.type !== 'mysql'
      || connection.status !== 'draft' || connection.config.host !== 'demo-mysql'
      || connection.config.database !== 'retail') throw Error('unexpected-connection')
    return true
  }, undefined, { polling: 2500, timeout: 300_000 })
  console.log('模型成功调用接入工具。服务端已验证演示库连通，连接仍为待审批草稿。')
}
