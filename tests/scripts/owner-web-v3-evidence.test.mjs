import { assertNoSecretInV3, emptyV3Proof, readRealLlmApproval, redactV3Text, v3Index } from '../../scripts/lib/owner-web-v3-evidence.mjs'
import assert from 'node:assert/strict'

assert.equal(emptyV3Proof().model, null)
assert.equal(redactV3Text('Authorization: Bearer abc.def password=hunter2'), 'secret: [REDACTED] [REDACTED] secret=[REDACTED]')
assert.throws(() => readRealLlmApproval({}), /owner-real-llm-approval-incomplete/u)
assert.deepEqual(readRealLlmApproval({
  BOSS_AGENT_REAL_LLM_APPROVED_BY: 'approver',
  BOSS_AGENT_REAL_LLM_APPROVED_AT: '2026-11-11T00:00:00Z',
  BOSS_AGENT_REAL_LLM_APPROVAL_SCOPE: 'T1/T2-native-chat-candidate',
  BOSS_AGENT_REAL_LLM_APPROVAL_RECORD: 'decision-log#PR-R1',
  BOSS_AGENT_REAL_LLM_MODEL: 'controlled-model',
  BOSS_AGENT_REAL_LLM_CONFIG_HASH: 'a'.repeat(64),
}).model, 'controlled-model')
const index = v3Index({
  realLlmRequested: false,
  nativeRealtime: 'not_tested',
  nativeCordisPanel: 'not_tested',
  commands: [], negativeCases: [], leakScan: 'pending_real_execution',
  sourceHashes: {}, configHashes: {}, migrationHashes: {},
  harnessCommit: '46a7f68b0922371ce7144b668b90e377d8e799f4',
  records: [], pageErrors: [], consoleErrorCategories: {}, unexpectedConsoleErrors: [],
  screenshots: [], t1: 'NOT_RUN', t2: 'NOT_RUN',
})
assert.equal(index.t1, 'NOT_RUN')
assert.equal(index.t2, 'NOT_RUN')
assert.equal(assertNoSecretInV3(index, ['synthetic-canary']), 'passed')
assert.throws(() => assertNoSecretInV3({ token: 'live-secret-value' }, []), /owner-v3-secret-pattern-detected/u)
assert.throws(() => assertNoSecretInV3({ note: 'synthetic-canary' }, ['synthetic-canary']), /owner-v3-secret-canary-detected/u)
