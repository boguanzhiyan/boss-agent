import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 限制并发，减少检索延迟测试和浏览器联调互相争用 CPU。
    maxWorkers: 4,
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules/**', 'upstream/**'],
    coverage: {
      provider: 'v8',
      // 测试经包名导入构建产物 lib，统计交付物；upstream 与 node_modules 默认排除。
      include: [
        'packages/boss-agent-audit/lib/**/*.js',
        'packages/boss-agent-governance/lib/**/*.js',
        'packages/boss-agent-storage/lib/**/*.js',
        'packages/boss-agent-workflow/lib/**/*.js',
        'packages/boss-agent-contracts/lib/**/*.js',
        'packages/boss-agent-identity/lib/**/*.js',
        'packages/boss-agent-authn/lib/**/*.js',
        'packages/boss-agent-capabilities/lib/**/*.js',
        'plugins/boss-agent-audit-plugin/lib/**/*.js',
        'plugins/boss-agent-policy-plugin/lib/**/*.js',
        'plugins/boss-agent-context-plugin/lib/**/*.js',
        'plugins/boss-agent-business-tools/lib/**/*.js',
        'packages/boss-agent-connector-http/lib/**/*.js',
        'domains/*/lib/**/*.js',
        'plugins/boss-agent-supply-chain-tools/lib/**/*.js',
        'plugins/boss-agent-knowledge-tools/lib/**/*.js',
        'packages/boss-agent-knowledge/lib/**/*.js',
        // 阶段六 T10（评审实测：并入后全局 85.9/77.3/93.2/85.9 不破 75/65/75 门槛）
        'apps/capability-api/lib/**/*.js',
        'packages/boss-agent-workflow-service/lib/**/*.js',
      ],
      thresholds: {
        statements: 75,
        branches: 65,
        functions: 75,
        lines: 75,
        // 阶段六管理面新文件（T4–T7）：安全关键路径，逐文件高门槛（Spec 04 T10）。
        // glob 键只对该模式逐文件生效；不开启全局 perFile（既有文件只受全局聚合约束）。
        'apps/capability-api/lib/admin-*.js': {
          statements: 90,
          branches: 80,
          functions: 90,
          lines: 90,
        },
      },
    },
  },
})
