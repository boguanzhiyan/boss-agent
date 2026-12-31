# Capability API

服务端 HTTP 入口，负责验证工作台 JWT、检查权限和数据范围、调用业务服务并记录审计。使用 [Docker 快速开始](../../README.md) 时它已在容器内部运行，无需另起进程或发布端口。

## 接口文档

[对外 OpenAPI 契约](../../docs/api/capability-api.openapi.yaml)覆盖供应链只读查询、知识库、工作流和健康检查。公开路由以[能力目录](src/capability-catalog.ts)为准，运行 `pnpm check:openapi` 检查一致性。

[供应链接口补充契约](contract/openapi.yaml)描述两条查询接口的响应结构、追踪头、错误码和兼容探针 `/__health`。新接入建议用 `GET /api/health` 检查存活。业务请求使用 `Authorization: Bearer <JWT>`，本地测试票据可用[签发工具](../../tools/authn-sign-token/README.md)生成。

## 独立调试

完成[源码构建](../../CONTRIBUTING.md)后，在仓库根目录打开两个终端。

```bash
# 终端 A，模拟库存服务
node tools/mock-inventory-server/lib/server.js 8787
```

```bash
# 终端 B，Capability API
bash scripts/start-capability-api.sh
```

另开终端执行 `curl -fsS http://127.0.0.1:8788/api/health`。该探针只检查进程存活。两个服务均可用 Ctrl+C 停止。

## 配置边界

| `BOSS_AGENT_OPERATION_MODE` | 行为 |
| --- | --- |
| `development` | 独立调试脚本使用公开测试凭证和本机模拟服务。管理与调试路由默认关闭 |
| `skeleton-acceptance` | 需显式提供 JWT、连接器和审计配置，拒绝内置开发凭证 |
| `production` | 当前版本拒绝启动 |

直接启动进程时需显式设置模式。配置项见 [config.ts](src/config.ts)。当前验证器支持 Workbench JWT，OIDC、SAML 和网关证书适配器尚未启用。工作台 JWT 未提供逐票实时撤销，详情见[身份验证模块](../../packages/boss-agent-authn/README.md)。
