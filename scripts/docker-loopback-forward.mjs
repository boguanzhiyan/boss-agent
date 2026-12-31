#!/usr/bin/env node
// Docker 端口发布的显式暴露边界：Docker Desktop 只能经容器 eth0 发布端口，
// 而 Owner Web / Harness 出于安全只监听容器内 loopback。本转发器在容器内把
// 0.0.0.0:<listenPort> 透明转发到 127.0.0.1:<targetPort>，真实服务仍保持
// loopback-only；compose 侧仅把端口发布到宿主机 loopback，不向局域网开放。
// 用法：node docker-loopback-forward.mjs <listenPort>[:<targetPort>] ...
import { connect, createServer } from 'node:net'

const forwards = process.argv.slice(2).map((spec) => {
  const [listenPort, targetPort = listenPort] = spec.split(':').map((value) => Number(value))
  if (!Number.isSafeInteger(listenPort) || listenPort < 1 || listenPort > 65535
    || !Number.isSafeInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new Error(`invalid forward spec: ${spec}`)
  }
  return { listenPort, targetPort }
})
if (forwards.length === 0) {
  process.stderr.write('usage: docker-loopback-forward.mjs <listenPort>[:<targetPort>] ...\n')
  process.exit(1)
}

for (const { listenPort, targetPort } of forwards) {
  const server = createServer((client) => {
    const upstream = connect(targetPort, '127.0.0.1')
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.pipe(upstream)
    upstream.pipe(client)
  })
  server.on('error', (error) => {
    process.stderr.write(`forward 0.0.0.0:${listenPort} -> 127.0.0.1:${targetPort} failed: ${error.message}\n`)
    process.exit(1)
  })
  server.listen(listenPort, '0.0.0.0', () => {
    process.stdout.write(`forward 0.0.0.0:${listenPort} -> 127.0.0.1:${targetPort}\n`)
  })
}
