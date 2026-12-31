# 参与 Boss Agent 开发

体验产品请用 [Docker 快速开始](README.md)。以下步骤面向修改源码、运行测试的贡献者。

## 准备开发环境

使用 Git、Bash、Node.js 22.19 及以上的 22.x 或 Node.js 24+、pnpm 11.29.1。上游原生模块构建需要 Python 3、Make 和 C/C++ 编译工具链。浏览器测试使用本机 Google Chrome，也可设置 `CHROME_PATH` 指向 Chromium 可执行文件。Windows 建议在 WSL 中使用 Linux 工具链。

在 Git 工作副本或解压后的源码根目录执行以下命令。首次安装需要联网，包含 [SheetJS 官方发布包](https://docs.sheetjs.com/docs/getting-started/installation/nodejs/)。

```bash
bash scripts/setup-harness.sh
(cd upstream/deepseek-harness && pnpm install --frozen-lockfile && pnpm build)
pnpm install --frozen-lockfile
pnpm test
pnpm check:boundaries
pnpm check:openapi
```

准备脚本会检查上游提交，并应用沙箱和依赖两份补丁。可以重复运行。源码包没有子模块记录时会下载相同版本。Git 工作副本中子模块显示有本地修改属正常现象。

升级前用 `git -C upstream/deepseek-harness diff` 检查并保存个人改动。确认只剩本仓库补丁时，先撤销补丁，再更新上游和对应的补丁。

```bash
git -C upstream/deepseek-harness apply -R ../../docker/harness-dependencies.patch
git -C upstream/deepseek-harness apply -R ../../docker/harness-seatbelt.patch
```

## 从哪里开始读代码

| 目录 | 职责 |
| --- | --- |
| [apps/owner-web](apps/owner-web) | 登录网关、用户与权限、会话、数据接入和只读查询 |
| [apps/capability-api](apps/capability-api/README.md) | 服务启动、依赖装配、工作流与 HTTP API |
| [plugins](plugins) | Web 界面和 Harness 工具适配 |
| [packages](packages) 与 [domains](domains) | 连接器、授权、审计、知识库、技能、工作流和业务领域 |
| [storage/migrations](storage/migrations) | 数据库迁移。已有迁移带校验值，变更请新增迁移 |
| [tests](tests) | 单元、集成和浏览器测试 |

命令行运行配置和凭证选项见[开发配置](profiles/development/README.md)。

## 测试与调试

`pnpm test` 会先构建各包，再运行 Vitest。测试需要监听本机临时端口。修改源码后单独跑用例也要先构建，部分测试导入的是 `lib/` 产物。

```bash
pnpm build
pnpm exec vitest run tests/owner-web/gateway.test.ts
pnpm exec vitest run tests/knowledge/knowledge-perf.test.ts --maxWorkers=1
```

## 发布前验证

完成上面的构建后，启动 Docker 并运行以下检查。全程使用合成数据，无需模型密钥。

| 命令 | 验证内容 |
| --- | --- |
| `pnpm check:release` | 补丁、API 契约、依赖边界、Compose 配置、两个工作区的完整依赖审计、上游解压测试及主项目全部测试。发现跳过的用例也会失败 |
| `pnpm smoke:docker` | 用独立的项目名和空卷启动应用，核对演示库只读权限和两笔订单，在 Chrome 中改密、进入总览、重启并重新登录。结束时清理本次创建的测试资源 |
| `pnpm smoke:owner-web --output /tmp/boss-agent-smoke-01` | 用 Chrome 验证不同用户与租户的数据隔离、授权和恢复，输出目录须尚未创建 |

要单独验证真实推理，请阅读[测试密钥与费用说明](docs/model-setup.md#可选的真实模型验收)并运行 `pnpm smoke:model`。

如改动运行时或权限边界，运行 `pnpm gate0:spike` 核对上游与运行环境，再用 `pnpm gate1:spike` 复查共享 Web 场景。

只复测含真实数据库的测试套件时可用 `pnpm test:databases`。它在本机随机端口启动临时 MySQL 8.4 和 PostgreSQL 16，导入合成数据，测试后停止并回收。普通 `pnpm test` 默认跳过这些用例。手动设置 `BOSS_AGENT_TEST_MYSQL`、`BOSS_AGENT_TEST_POSTGRES` 或 `BOSS_AGENT_W3_MYSQL_PASSWORD` 会启用相应测试，可能创建和删除测试角色，只能使用可丢弃的实例。参见 [MySQL 调试说明](tools/mysql-test-instance/README.md)。

[GitHub Actions](.github/workflows/ci.yml) 在主分支推送和 PR 时运行发布前检查。手动触发还会执行 Docker 验收。依赖审计范围及局限详见[安全策略](SECURITY.md)。

## 提交变更

- 报告问题请附操作系统、版本、最小复现步骤、期望结果和实际结果。涉及敏感信息请先看[安全策略](SECURITY.md)。
- PR 请说明改动目的和验证结果，标明跳过的测试。涉及页面改动可附脱敏截图。修复缺陷时请补回归用例。
- 修改公开 API 时同步更新[能力目录](apps/capability-api/src/capability-catalog.ts)和[对外契约](docs/api/capability-api.openapi.yaml)。提交前运行上面的测试与两项检查。
- 更新依赖时提交对应锁文件。分别运行 `pnpm audit` 和 `pnpm --dir upstream/deepseek-harness audit`，两个工作区的结果相互独立。
