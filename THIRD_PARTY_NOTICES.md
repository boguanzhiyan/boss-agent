# 第三方组件

本仓库自有代码的许可见 [LICENSE](LICENSE)。第三方组件各自保留原有许可。

## DeepSeek Harness

- [上游源码](https://github.com/deepseek-ai/deepseek-harness/tree/46a7f68b0922371ce7144b668b90e377d8e799f4)固定到 `dsh-v0.1.7-rc.1`，提交 `46a7f68b0922371ce7144b668b90e377d8e799f4`。
- [本地补丁](docker/harness-seatbelt.patch)调整 macOS 沙箱读取规则及其测试。[依赖补丁](docker/harness-dependencies.patch)更新包管理器、依赖约束和锁文件，并用上游已采用的 `@electron-internal/extract-zip` 取代 `extract-zip`，保留 Python 包目录校验。[容器构建脚本](docker/build-harness.cjs)在镜像构建阶段分批编译上游项目。
- 以下保留[上游 MIT 许可](https://github.com/deepseek-ai/deepseek-harness/blob/46a7f68b0922371ce7144b668b90e377d8e799f4/LICENSE)原文，涵盖补丁中来自上游的内容。

```text
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 依赖与镜像

主项目的 [pnpm 锁文件](pnpm-lock.yaml) 和上游的 [pnpm 锁文件](https://github.com/deepseek-ai/deepseek-harness/blob/46a7f68b0922371ce7144b668b90e377d8e799f4/pnpm-lock.yaml) 分别记录依赖版本。SheetJS CE 来自[官方发布站](https://docs.sheetjs.com/docs/getting-started/installation/nodejs/)，下载包的完整性校验值在主项目锁文件中。

Docker 构建基于 Node.js 镜像，Compose 另行拉取 MySQL 演示镜像。本页列出主要来源。分发构建产物或容器镜像前，请按实际包含的依赖和系统包核对许可与声明文件。
