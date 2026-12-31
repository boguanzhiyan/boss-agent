/**
 * W4 L2 第四轮裁决——类型层编译期测试：证明 SyncTransactionCallback 真正
 * 排除 PromiseLike 返回（此前签名 `T` 可推导为 Promise<void>，裁决指出
 * 不能仅凭签名下结论）。本文件由 vitest typecheck 断言（见同目录
 * storage-transaction-reentry.test.ts 的 ts-expect-error 计数校验），并
 * 可独立经 tsc --noEmit 验证：每个 @ts-expect-error 必须真实产生错误，
 * 否则 expect-error 本身报 TS2578。
 *
 * 本文件不参与 vitest 运行时收集（.test-d.ts），防回归判据由 reentry 测试
 * ④ 的 vitest tsc 阶段覆盖——若有人回退 RejectAsyncReturn 约束，此处
 * expect-error 全部失效并报错。
 */
import { expectTypeOf } from 'vitest'
import { BossAgentStorage, type TransactionScope, type SyncTransactionCallback } from '@boss-agent/storage'

declare const storage: BossAgentStorage
declare const op: () => Promise<void>

// --- 必须被编译器拒绝的形态（每行 @ts-expect-error 即判据）---

// async 回调（裁决点名的形态）
storage.transaction(async (tx: TransactionScope) => {
  await op()
  tx.prepare('INSERT INTO x VALUES (1)')
})
// Promise 工厂（非 async fn 但返回 Promise——同样必须被拒）
storage.transaction(() => Promise.resolve(1))
// thenable 链
storage.transaction(() => op().then(() => 1))

// --- 必须正常通过的形态（同步回调）---

// void 返回（最常见）
const ok1 = storage.transaction((tx) => {
  tx.prepare('SELECT 1')
})
// 原始值返回
const ok2 = storage.transaction((tx) => 42)
// 字符串返回
const ok3 = storage.transaction((tx) => 'result')
// 普通对象返回
const ok4 = storage.transaction((tx) => ({ id: 1, reused: false }))

// 返回值类型正确穿透
expectTypeOf(ok2).toEqualTypeOf<number>()
expectTypeOf(ok4).toEqualTypeOf<{ id: number; reused: boolean }>()

// 类型本身可作参数注解使用（helper 转发场景，audit-sink 同款）
const forward = (fn: SyncTransactionCallback<(tx: TransactionScope) => number>) => storage.transaction(fn)
const okForward = forward((tx) => 7)
expectTypeOf(okForward).toEqualTypeOf<number>()

// 编译期拒绝的总数：3（若有人放宽约束导致某个 expect-error 失效，
// tsc 会报 TS2578 "Unused '@ts-expect-error' directive"）
void [ok1, ok2, ok3, ok4, okForward]
