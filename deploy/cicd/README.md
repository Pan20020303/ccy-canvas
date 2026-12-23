# 无限画布的 CI/CD

## 日常更新

1. 从 `main` 建功能分支，提交并推送代码，创建 Pull Request。
2. `frontend` 执行全量前端测试和 TypeScript/Vite 构建；`backend` 在独立 PostgreSQL/Redis 上执行迁移、竞态检测、Go 检查和实际启动检查。失败时不能合并。
3. 合并至 `main` 后重新验证该提交，只打包测试通过的前端和后端文件，保留提交号和 SHA-256 校验和。
4. GitHub 使用专用部署账号发送短期签名下载地址，服务器通过 HTTPS 分段并行下载同一个发布包并核对 SHA-256，GitHub 访问令牌不传入服务器。随后备份数据库及配置、验证迁移、逐个更新 9091 和 9090 实例，再切换前端。领取新任务会先暂停，已开始的任务有最多 35 分钟退出时间。
5. 服务和公网检查必须同时通过，前后端提交号必须一致。失败时恢复前后端至上一发布版本。滚动与回退都先探测两个实例，保留一个可用实例接流量，另一个恢复并通过版本检查后才接手。每次发布结果在 Actions 中保留。

入口：https://github.com/Pan20020303/ccy-canvas/actions

## 回滚与状态

在 Actions 的 `production-operations` 中选择 `Run workflow`：

- `status`：检查两个后端实例与前端。
- `rollback` + `previous`：切换到上一发布。
- `rollback` + 完整提交号：切换到仍被保留、已有成功记录且迁移与当前数据库兼容的发布。

公网验收通过后，Actions 调用 `confirm <commit>`，网关核对当前前后端和迁移记录再写入 `.accepted.json`。备份、迁移、启动或公网验收未通过的首次发布没有回滚资格。确认连接失败会自动重试三次，仍未确认时保留已通过公网检查的实例并报告失败，可重试本次发布。应用回滚前逐项检查目标版本所需的迁移文件和数据库摘要，允许后续已登记的兼容增量仍保留在数据库中。

服务器保留最近五个发布，以及当前/上一版本。不可变的历史静态资源继续提供，避免已经打开的页面丢失旧的动态模块。

## 数据库边界

生产数据库、Redis、`.env`、上传文件、媒体缓存独立于发布包。发布包中没有生产凭据。

现有迁移在首次安装时核对线上结构并建立文件名及 SHA-256 记录。已执行的迁移禁止改写或删除。

新迁移必须是可以和旧代码共存的增量变更，并在 `deploy/cicd/migration-policy.json` 的 `backward_compatible` 中显式登记文件名和 SHA-256。新增迁移和记录在同一数据库事务中提交。未登记的迁移使发布失败；不得通过关闭检查发布。

自动回滚恢复应用程序和静态页面，**不会自动恢复旧数据库备份**，以免覆盖发布后用户写入的数据。删除列、重命名列和重写数据必须采用分阶段迁移与单独恢复方案。

## 服务器约定

- 发布目录：`/opt/ccy-canvas-runtime/releases/<commit>`。
- 后端指针：`/opt/ccy-canvas-runtime/current`；前端指针：`/opt/ccy-canvas-runtime/web`。
- 用户数据与配置：`/opt/ccy-canvas` 下的原有持久化目录和环境文件。
- 受限入口：`/usr/local/sbin/ccy-deploy`，只接受 `status`、`deploy`、`pull`、`confirm`、`rollback`。
- 配置：`/etc/ccy-cicd.json`；备份：`/var/backups/ccy-cicd`，保留两份发布前快照。
- 日志：GitHub Actions 发布日志，以及两个 systemd 服务日志。

已有服务器的网关独立于应用发布包。升级时由管理员在无发布运行时将本目录的 `release.py` 安装到 `/usr/local/sbin/ccy-deploy`（root 所有，0755），保留 `/etc/ccy-cicd.json`。第一次发布或回滚会交叉核对旧版 `state.json`、符号链接和迁移记录，只导入可确认的当前和上一版本。其他旧目录不会自动获得回滚资格。旧网关可继续接收新流水线发布，但升级后才启用新的回滚判定和备份规则。

备份先写入同盘临时目录，完整读取 PostgreSQL 归档并校验配置文件后再原子改名。轮换仅统计目录名、清单、文件和校验和均有效的快照。空间不足时保留已有的最近两份有效快照并中止发布。每次 CI 用临时 PostgreSQL 实际演练一次恢复，不会写入生产数据库。

Nginx 的 CCY `server` 块包含 `/etc/nginx/snippets/ccy-performance.conf`，对应本目录的 `nginx-performance.conf`。首次安装复制该文件，并为画布 JSON 与脚本启用 gzip；媒体文件和 SSE 不参与压缩。已有部署可复制该配置片段、在 CCY `server` 块中添加 include，执行 `nginx -t` 后 reload。应用发布保留现有 TLS、代理及压缩配置。

`location /uploads/` 保留后端的 `Cache-Control`，不要配置 `expires`、覆盖 `Cache-Control` 的 `add_header` 或隐藏该响应头。未带版本的缩略图查找与原图回退需要 `no-store`，只有带版本的缩略图可以长期缓存；初始化脚本会移除原有的强制缓存指令。

部署公钥使用 SSH 强制命令，不能用于普通 shell。主机公钥预先登记在 GitHub Secret 中；发布时不临时信任网络扫描结果。

## 初始化与演练

首次接入保存当前可用版本作为基线，保留原服务配置和数据库快照。完成一次真实流水线发布、一次回滚及重新发布后才视为接通。

`production-health` 每半小时检查公网的前后端状态和版本一致性，并单独检查 `/api/health/queue`。Redis 不可达、最近 30 分钟生成入队失败率达到 5%、最老待执行任务等待至少 10 分钟，或创建超过 30 分钟仍在转存的任务未清零，均会触发队列告警。入队率以数据库记录的生成任务号和明确的入队失败记录统计，跨实例汇总。队列告警不影响已有画布读取，也不触发应用回滚。旧版本缺少该检查时会提示。告警使用仓库已有的 GitHub Actions 通知设置。
