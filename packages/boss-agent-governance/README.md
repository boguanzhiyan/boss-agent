# @boss-agent/governance

Boss Agent 确定性授权服务（阶段二最小实现）：主体 × 权限 × 数据范围的纯判定，无 I/O、无 Harness 依赖。身份缺失、工具无策略、越出数据范围均拒绝；治理服务自身异常的失败关闭由调用方（policy 插件）执行。
