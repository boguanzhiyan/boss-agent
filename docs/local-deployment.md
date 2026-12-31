# 本地部署与数据保护

按照[快速开始](../README.md)启动后，Compose 会运行应用和演示 MySQL 两个容器。应用容器内包含 Owner Web、DeepSeek Harness 和 Capability API。宿主机仅发布 Web 入口，默认地址为 `127.0.0.1:8080`。

## 资源准备

建议给 Docker 分配至少 4 GB 内存，首次编译时留出额外磁盘空间。内存较小的环境先检查是否已有其他项目在运行，分开执行镜像构建、数据库测试与部署验收。演示 MySQL 限制为 320 MB、最多 25 个连接，关闭了性能统计。应用中每个 Node.js 进程的老生代堆上限为 768 MB，容器实际内存还包括其他进程和非堆分配。

## 修改配置

在根目录把 [`.env.example`](../.env.example) 复制为 `.env`。如果已存在，直接编辑原文件。更改后运行 `docker compose up -d --wait`。修改代码或升级版本时才需要重新构建。

| 变量 | 默认值 | 用法 |
| --- | --- | --- |
| `BOSS_AGENT_PORT` | `8080` | 端口冲突时可改成 `8088`，同时改用 `http://127.0.0.1:8088/login`。避开内部使用的 3080、8788、18080 |
| `BOSS_AGENT_OWNER_MYSQL_ALLOWED_HOSTS` | `demo-mysql` | 以英文逗号分隔主机名，不带端口。留空会回退到演示主机 |
| `BOSS_AGENT_OWNER_POSTGRES_ALLOWED_HOSTS` | 空 | 留空拒绝所有 PostgreSQL 主机 |
| `BOSS_AGENT_OWNER_MYSQL_ALLOW_PRIVATE`、`BOSS_AGENT_OWNER_POSTGRES_ALLOW_PRIVATE` | `off` | 只在隔离测试环境中按需设为 `on`，仍需配置白名单 |
| `BOSS_AGENT_KNOWLEDGE_BRIDGE_SECRET` | 自动生成 | 保存在应用卷中。一般无需覆盖，手动指定时使用至少 32 字节的随机值并单独备份 |

### 试用其他数据源

只用已获授权的测试数据。给 MySQL 或 PostgreSQL 创建仅能读取指定表的独立账号。只放行你控制的主机，例如以下配置会保留演示库并允许另一台测试主机。

```dotenv
BOSS_AGENT_OWNER_MYSQL_ALLOWED_HOSTS=demo-mysql,db.example.org
```

- 容器内的 `127.0.0.1` 指向容器自身。网络策略按配置的主机字符串检查，不能保证域名解析后的地址属于公网。需要隔离时应同时限制容器出站网络。
- SQLite 使用容器目录 `/app/.runtime/sqlite`。可用 `docker compose cp ./sample.sqlite app:/app/.runtime/sqlite/sample.sqlite` 复制已关闭、独立完整的测试库，再使用容器内的绝对路径。
- 只通过专用凭据字段提交秘密。当前界面如未提供对应数据库的独立密码输入框，请继续使用演示数据。对话内容、附件、查询结果和错误信息都可能进入模型上下文。

## 数据、备份和升级

| Compose 卷 | 内容 |
| --- | --- |
| `boss-agent-runtime` | 用户、会话、审计、知识库、工作区、凭证、开发密钥及 SQLite 文件 |
| `demo-mysql-data` | MySQL 数据。初始化脚本只在空卷上运行，旧卷保留旧版演示数据 |

模型服务商及模型目录保存在应用卷内的 `harness-home/profiles/web/cordis.patch.yml`，首次启动时写入默认值。重启或重新构建会保留该文件。升级如涉及默认配置变更，先备份整个应用卷，再对照新版本模板合并差异。旧版本若已覆盖自定义配置，请重新添加服务商。

1. 先运行 `docker compose stop`，避免复制写入中的数据库。用 `docker compose config --volumes` 查看卷名，实际名称通常带 Compose 项目前缀。
2. 使用 Docker Desktop 的卷导出功能或已有备份工具保存两个卷和自定义配置，限制备份访问并验证可恢复性。仅保存代码或单个数据库文件无法完整恢复。
3. 更新代码后，在原项目目录用原 Compose 项目名运行 `./deploy.sh`。Git 用户如已初始化子模块，应先按[贡献指南](../CONTRIBUTING.md)核对上游版本及本地补丁。
4. 检查 `docker compose ps`，确认可用原账号登录并读取已有数据。更换目录或项目名可能生成另一套空卷，遇到首次登录页时先核对卷名。

## 排查启动问题

- **构建失败**　核对 Docker 是否运行，能否下载 GitHub 子模块、基础镜像、npm 依赖和 SheetJS 发布包。构建被系统终止时检查 Docker 可用内存及磁盘空间。
- **无法登录**　用 `docker compose port app 18080` 核对地址。网关核对 Host 和 Origin，请使用脚本输出的 `127.0.0.1` 地址。连续 5 次密码错误会锁定 15 分钟。初始密码文件不能重置已修改的密码。
- **服务未就绪**　先看 `docker compose ps -a` 和 `docker compose logs --tail=80 app`。内部进程日志在容器的 `/app/.runtime/data/`，包括 `harness.log`、`capability-api.log` 和 `port-forward.log`。仅在本机检查，分享前请脱敏。
