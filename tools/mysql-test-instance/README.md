# MySQL 连接器测试实例

使用合成数据和只读账号测试 MySQL 连接器。该实例与 Compose 演示库相互独立。请在仓库根目录运行以下命令。

建议优先使用 `pnpm test:databases` 自动创建并回收临时实例。以下步骤供需要固定端口调试时使用。

## 启动

```bash
docker run -d --platform linux/amd64 --name boss-agent-mysql-test \
  -p 127.0.0.1:3307:3306 \
  -v "$(pwd)/tools/mysql-test-instance/init:/docker-entrypoint-initdb.d:ro" \
  -e MYSQL_ROOT_PASSWORD=boss-agent-test-root \
  -e MYSQL_DATABASE=boss_agent_inventory \
  -e MYSQL_USER=boss_agent_readonly \
  -e MYSQL_PASSWORD=boss-agent-readonly-pass \
  mysql:8.0
```

- 端口固定 `127.0.0.1:3307`（仅回环，避免宿主局域网暴露）。
- `init/001-schema.sql`：`boss_agent_inventory` 库的 Product / Warehouse / Inventory / Inventory_log
  合成 Schema 与数据（外键齐全，供关系映射与 JOIN 验收）。
- `init/002-grants.sql`：把 `MYSQL_USER` 自动创建的全权限账号 **DROP 重建为仅 SELECT**
  （REVOKE 对环境变量账号的通配转义授权不生效，必须重建）。

## 连接参数（供 boss-agent-connector-mysql 测试配置）

| 参数 | 值 |
|---|---|
| host / port | `127.0.0.1` / `3307` |
| database | `boss_agent_inventory` |
| 只读账号 | `boss_agent_readonly` / `boss-agent-readonly-pass`（仅 SELECT） |
| 管理账号（仅初始化/清理用） | `root` / `boss-agent-test-root` |

## 运行测试

待 MySQL 初始化完成后，在已构建的工作区运行以下命令。

```bash
export BOSS_AGENT_TEST_MYSQL_PUBLIC_KEY="$(docker exec boss-agent-mysql-test cat /var/lib/mysql/public_key.pem)"
BOSS_AGENT_TEST_MYSQL=1 pnpm exec vitest run tests/connector/mysql-integration.test.ts tests/integration/eip-p7-acceptance.test.ts
```

## 预期结果

- 只读账号 SELECT 正常（product=5、inventory=7、warehouse=3）
- 只读账号 INSERT 报 `ERROR 1142`（权限拒绝，无静默降级）
- 端口仅绑定 127.0.0.1

## 生命周期

```bash
docker stop boss-agent-mysql-test && docker rm boss-agent-mysql-test   # 停止并移除（数据不持久化，重建即重置）
```
