# @boss-agent/authn-sign-token — 开发/联调用 JWT 签发工具

仅供开发、手动冒烟与自动化测试签发 WorkbenchJwt 票据；**生产环境由工作台后端持密钥签名，本工具不参与部署**。

## 用法

```bash
# HS256（开发默认；未设 BOSS_AGENT_WORKBENCH_JWT_SECRET 时仅 development/test 允许内置密钥，WARN）
NODE_ENV=development node tools/authn-sign-token/lib/cli.js \
  --issuer boss-agent-workbench --audience boss-agent-capability-api \
  --subject emp-001 --tenant t-dev --clientId workbench-backend \
  --scopes F01 --permissions stock:read,purchase:read

# RS256（非对称；底座只持公钥）
node tools/authn-sign-token/lib/cli.js --alg RS256 --kid rk1 \
  --private-key-file /path/private.pem \
  --issuer boss-agent-workbench --audience boss-agent-capability-api \
  --subject emp-001 --tenant t-dev --clientId workbench-backend \
  --scopes F01,F001 --permissions stock:read
```

参数：`--issuer --audience --subject --tenant --clientId` 必填；
`--scopes/--permissions/--roles` 逗号分隔；`--kid`（默认 k1）、`--ttl-seconds`（默认 300）、
`--subject-type`（user|service）可选。stdout 只输出裸 token，诊断信息走 stderr。

`NODE_ENV=production` 且未显式提供密钥时退出码 1，不使用内置开发密钥。
