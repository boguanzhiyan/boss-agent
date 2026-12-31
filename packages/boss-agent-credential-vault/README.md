# Boss Agent Credential Vault

生产凭据仓按 `data-source` 与 `harness-bridge` 分库、分 KMS 配置。每条凭据使用独立 DEK 和 AES-256-GCM；DEK 由部署方提供的 `MasterKeyProvider` 包裹，密文与业务数据库分离。

部署适配器必须实现当前密钥标识、DEK 包裹与解包，并负责 KMS 权限、密钥轮换、备份与删除。包内没有文件主密钥、环境变量主密钥或开发密钥默认值。KMS 轮换后调用 `rewrapActiveKeys()`，失败时不修改已存密文。
