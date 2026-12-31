#!/usr/bin/env node
/**
 * 独立启动 mock 库存服务器（开发/手动联调用）。
 * 用法：node tools/mock-inventory-server/lib/server.js [port]，默认 8787。
 */
import { startMockInventoryServer } from './index.js'

const port = process.argv[2] ? Number(process.argv[2]) : 8787
const server = await startMockInventoryServer(port)
console.log(`MOCK_INVENTORY_URL=${server.url}`)
console.log('mock inventory server running; Ctrl-C to stop')

const shutdown = () => {
  void server.close().then(() => process.exit(0))
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
