import { parentPort, workerData } from 'node:worker_threads'
import { OwnerService, OwnerSessionAdapter } from '@boss-agent/owner-web'
import { BossAgentStorage } from '@boss-agent/storage'

const storage = BossAgentStorage.open(workerData.dbPath)
const service = new OwnerService(storage, {
  now: () => new Date('2026-12-03T00:00:00.000Z'),
})
const principal = {
  tenantId: workerData.tenantId,
  userId: workerData.actorUserId,
  role: 'admin',
}
const barrier = new Int32Array(workerData.barrier)

function send(message) {
  parentPort.postMessage(message)
}

try {
  if (workerData.mode === 'disable') {
    send({ type: 'ready' })
    Atomics.wait(barrier, 0, 0, 15_000)
    try {
      service.disablePrincipal(principal, workerData.targetUserId)
      send({ type: 'result', ok: true })
    } catch (error) {
      send({ type: 'result', ok: false, code: error instanceof Error ? error.message : String(error) })
    }
  } else if (workerData.mode === 'rename') {
    const original = service.assertActive.bind(service)
    let paused = false
    service.assertActive = (value, tx) => {
      original(value, tx)
      if (!paused && value.userId === workerData.targetUserId) {
        paused = true
        send({ type: 'checked' })
        Atomics.wait(barrier, 0, 0, 15_000)
      }
    }
    try {
      service.renameDisplay(principal, workerData.displayName)
      send({ type: 'result', ok: true })
    } catch (error) {
      send({ type: 'result', ok: false, code: error instanceof Error ? error.message : String(error) })
    }
  } else if (workerData.mode === 'save-message') {
    const original = service.assertAdmin.bind(service)
    let paused = false
    service.assertAdmin = (value, tx) => {
      original(value, tx)
      if (!paused && value.userId === workerData.targetUserId) {
        paused = true
        send({ type: 'checked' })
        Atomics.wait(barrier, 0, 0, 15_000)
      }
    }
    try {
      service.saveMessage(principal, workerData.displayName)
      send({ type: 'result', ok: true })
    } catch (error) {
      send({ type: 'result', ok: false, code: error instanceof Error ? error.message : String(error) })
    }
  } else if (workerData.mode === 'issue-ticket') {
    const runtime = {
      metadata: () => ({
        runtimeGeneration: 'generation-1',
        profileVersion: 'owner-v1',
        harnessCommit: 'race-worker',
      }),
    }
    const sessions = new OwnerSessionAdapter(storage, service, runtime)
    const original = sessions.assertCurrentSession.bind(sessions)
    let paused = false
    sessions.assertCurrentSession = (value, sessionId, tx) => {
      const row = original(value, sessionId, tx)
      if (!paused) {
        paused = true
        send({ type: 'checked' })
        Atomics.wait(barrier, 0, 0, 15_000)
      }
      return row
    }
    try {
      sessions.issueCapabilityTicket(principal, {
        employeeSessionId: workerData.employeeSessionId,
        turnRequestId: 'turn-race',
        runtimeCallId: 'call-race',
      })
      send({ type: 'result', ok: true })
    } catch (error) {
      send({ type: 'result', ok: false, code: error instanceof Error ? error.message : String(error) })
    }
  } else {
    throw new Error(`unknown worker mode: ${workerData.mode}`)
  }
} finally {
  storage.close()
}
