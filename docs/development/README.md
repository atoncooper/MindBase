# 本地开发与工程

> [← 返回文档索引](../README.md)

本目录面向**开发者**：本地环境、仓库结构与测试矩阵、MikroORM、VS Code 多语言单仓。

| 文档 | 内容 |
|---|---|
| [getting-started.md](getting-started.md) | 本地开发：前置依赖、克隆/安装、最小 .env、容器后端 + 本地 app-ts/frontend、全 Docker、验证与测试 |
| [project-structure.md](project-structure.md) | 仓库目录、代码落位、依赖方向与测试矩阵 |
| [mikro-orm.md](mikro-orm.md) | app-ts MongoDB 的 MikroORM 采用说明与分阶段迁移计划 |
| [vscode-setup.md](vscode-setup.md) | VS Code 多语言单仓配置：Java 自动构建、任务与工作区 |

## 开发速记

- 规范与红线以仓库根 `AGENTS.md`（本地维护，不入 git）为准；目录落位/测试矩阵见 [project-structure.md](project-structure.md)。
- 提交前按受影响的模块执行检查：app-ts `npm run typecheck` 与 `npm test`；Go 服务在各自目录运行 `go test ./...`；用户端运行 `npx tsc --noEmit`、`npm run lint` 和 `npm run build`；管理端运行 `pnpm build`。完整矩阵及评测范围见 [项目结构与测试](project-structure.md)。
- 不提交 `.env`、密钥或构建产物；镜像构建安全见 [deploy/standard.md](../deploy/standard.md) §3。

## 相关

- 只想用 Docker 跑起来：[deploy/quick-start.md](../deploy/quick-start.md)
- 生产部署：[deploy/standard.md](../deploy/standard.md)
- 架构/配置：[architecture/README.md](../architecture/README.md)
