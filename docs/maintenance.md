# 无限画布依赖维护

| 环节 | 当前基线 | 升级时验证 |
| --- | --- | --- |
| 前端 | Node.js 26 LTS、npm 锁文件 | 在干净目录先运行 `npm ci`，再运行 `npm test` 和 `npm run build` |
| 后端 | Go 1.27 最新补丁 | 在 `backend` 运行 `go mod verify`、`go mod tidy -diff`、`go test -race ./...` 和 `go vet ./...` |
| 服务商脚本 | Node.js、`typescript-runtime` | 在仓库根目录运行 `node .github/scripts/check-provider.mjs` |
| 容器 | Debian Trixie 构建环境、NGINX 1.30 Alpine | PR 修改镜像或依赖清单时由 `containers` 工作流构建两个镜像，隔离网络后验证前端响应和服务商脚本 |

前端类型检查使用 TypeScript 7 的原生编译器。服务商脚本继续使用 TypeScript 6 的 `transpileModule` 接口。发布包和 API 镜像均需携带 `node_modules/typescript-runtime`。CI 在独立目录执行带类型注解的示例，避免误用工作区依赖或 JavaScript 兼容模式。

根目录运行 `npm audit` 检查锁文件。Monaco 0.58.0 仍固定引用 DOMPurify 3.4.17，目前通过 `overrides` 复用项目的 3.5.2。升级 Monaco 时应检查能否去掉该覆盖，并复测编辑器加载和搜索。图标按文件从 SVG 包引入，避免为单个标志加载另一套 UI 依赖。

采用 systemd 部署时，发布包沿用主机上的 Node.js。升级 CI 或容器不会自动更换主机运行时。可通过 `PROVIDER_TS_RUNNER_NODE` 指定 Node.js 可执行文件路径。版本基线见 [Node.js 发布计划](https://nodejs.org/en/about/previous-releases)、[Go 发行版](https://go.dev/dl/) 和 [NGINX 镜像](https://hub.docker.com/_/nginx)。

## 更新流程

Dependabot 配置合入默认分支后，每周检查 npm、Go、GitHub Actions 和 Docker 基础镜像。npm 与 Go 的次版本和补丁更新按生态分组，主版本分别审查。升级服务商编译器前单独核对转译接口。Actions 固定完整提交 SHA，注释标明发布版本。PostgreSQL、Redis 的持久化数据版本单独维护。

更新 PR 通过测试后按 [发布流程](../deploy/cicd/README.md) 合并。镜像验证工作流不推送镜像、不读取部署密钥，也不触发生产部署。
