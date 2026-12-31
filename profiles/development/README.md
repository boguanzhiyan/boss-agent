# 命令行开发配置

完成[源码构建](../../CONTRIBUTING.md)后，从仓库根目录运行以下命令。脚本使用本目录作为 `DSH_HOME`，加载 [boss-agent 配置](profiles/boss-agent/cordis.patch.yml)。这条命令会调用实际模型，请先配置开发专用凭证并确认可用额度。

```bash
pnpm start:boss-agent "请调用 boss_agent_list_readable_regions 工具"
```

脚本会读取根目录 `.env` 中以 `BOSS_AGENT_`、`DEEPSEEK_`、`DSH_` 开头的变量。已导出的环境变量优先，文件中的 Shell 语句不会执行。不要提交凭证、会话或运行数据。

如需复用已有 Harness 凭证，可显式设置 `BOSS_AGENT_LINK_DSH_CREDENTIALS=1`。在配置目录缺少凭证文件时，脚本会创建指向 `~/.dsh/.credentials.yaml` 的符号链接。链接会一直保留，关闭开关不会移除老版本已创建的链接。
