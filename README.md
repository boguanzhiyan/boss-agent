# Boss Agent

用中文向业务数据库和企业文档提问。Boss Agent 支持只读查询 MySQL、PostgreSQL 和 SQLite，也可以检索知识库、配置 AI 专家、审批操作和查看审计记录。

**当前版本适合在个人电脑上用演示数据试用。** 默认使用开发模式，密钥和数据保存在同一个本地卷中。请勿直接对公网开放，或用它处理未经授权的业务数据。

[在本机启动](#在本机启动) · [首次登录](#首次登录) · [配置大模型](docs/model-setup.md) · [验证订单查询](#用两笔订单验证查询) · [参与开发](CONTRIBUTING.md) · [微信交流与部署咨询](#微信交流与部署咨询)

![使用合成数据的 Boss Agent 总览，展示已配置的 AI 专家、工具和企业系统](docs/images/overview.png)

## 项目动态

**2027 年 1 月 1 日** · Boss Agent [v0.1.0](https://github.com/boguanzhiyan/boss-agent/releases/tag/v0.1.0) 正式开源。查看[首版功能与试用示例](docs/releases/v0.1.0.md)。

## 在本机启动

安装并启动 Docker Desktop，或使用 Docker Engine 和支持 `--wait` 的 Compose v2 及以上版本。首次构建需要联网访问 GitHub、镜像仓库、npm 和 SheetJS。宿主机无需安装 Node.js。

```bash
git clone https://github.com/boguanzhiyan/boss-agent.git
cd boss-agent
./deploy.sh
```

下载源码压缩包的用户可解压后进入项目根目录，直接运行 `./deploy.sh`。Windows 或没有 Bash 时，使用以下命令代替脚本。

```bash
docker compose up --build -d --wait --wait-timeout 300
```

## 首次登录

1. 打开 [本机登录页](http://127.0.0.1:8080/login)，用户名为 `owner`。
2. 在项目目录执行下面的命令，复制初始密码到登录页。请勿分享终端输出。

   ```bash
   docker compose exec app cat /app/.runtime/data/initial-password.txt
   ```

3. 登录后设置至少 12 位的新密码，进入「总览」。以后使用新密码，原初始密码失效。已有账号升级后保持原密码。
4. 要使用 AI 对话，点击「配置大模型」，填写服务商、密钥和模型 ID，保存后在对话中选择模型。详见[配置与排错指南](docs/model-setup.md)。登录和查看总览无需密钥。

## 用两笔订单验证查询

在「Boss Agent」对话中发送下面的示例，按提示确认接入和授权。这里的账号和密码是随附的公开演示值，仅用于合成零售库。

> 请接入新的 MySQL 数据源，连接名 retail-mysql，主机 demo-mysql，端口 3306，数据库 retail，用户名 demo，密码 demo-pass。请先创建接入草稿并测试连接，等待我审批。

确认连接、核对数据映射并完成发布及授权后，问「王小明一共下了几单？请列出订单号和每单金额」。新建演示库的答案应为 **2 单，共 259.80 元**。订单 101 为 61.80 元，102 为 198.00 元。可对照 [演示数据](docker/mysql/seed.sql) 核验。

模型服务可能收到对话和相关业务数据。**不要将真实数据库密码、令牌或 API 密钥粘贴到对话中。** 使用其他数据源前请阅读[配置与数据保护说明](docs/local-deployment.md)。

## 常用操作

| 目的 | 在项目目录运行 |
| --- | --- |
| 查看服务状态 | `docker compose ps` |
| 查看应用最近的日志 | `docker compose logs --tail=80 app` |
| 停止服务并保留卷 | `docker compose down` |
| 用已有镜像重新启动 | `docker compose up -d --wait` |

**不要使用 `docker compose down -v`**，它会删除本项目的数据卷。端口冲突、备份和升级见[本地部署指南](docs/local-deployment.md)。

## 开发与反馈

- [贡献指南](CONTRIBUTING.md)介绍源码构建、项目结构和测试环境。
- [Capability API](apps/capability-api/README.md)介绍独立服务和 [OpenAPI 契约](docs/api/capability-api.openapi.yaml)。
- 发现安全问题请按[安全策略](SECURITY.md)私下报告，避免在公开 Issue 中附上日志原文或凭证。

## 微信交流与部署咨询

如果你对 Boss Agent 感兴趣，想一起交流，或需要我协助部署，欢迎扫码加我微信。添加时请备注 **Boss Agent + 交流** 或 **Boss Agent + 部署**。

<img src="docs/images/wechat.jpg" alt="Boss Agent 作者的个人微信二维码" width="240">

- **技术交流**　欢迎分享你用 Boss Agent 解决的业务问题，也可以一起聊模型接入、数据查询和二次开发。
- **部署咨询**　可以先告诉我你想解决什么问题、准备部署在哪里、需要接入哪些系统，方便一起评估方案和工作量。

请不要发送账号密码、API Key 或未经脱敏的业务数据。

## 许可

Boss Agent 采用 [MIT 许可](LICENSE)。[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.1.7-rc.1) 以独立子模块引入。版本、补丁与许可见[第三方说明](THIRD_PARTY_NOTICES.md)。
