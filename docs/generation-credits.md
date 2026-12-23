# 生成积分结算与对账

## 发布与回滚

先应用 `058_generation_credit_reservations.sql`，再启动新 API 和消费者。迁移新增独立回执表、请求别名表、项目流水关联字段和部分唯一索引。旧程序写入的流水没有关联号，可以继续读写。部署前可检查自定义导入的历史个人流水中是否重复使用了非空任务号，避免唯一索引创建失败。

```sql
SELECT generation_job_id, type, count(*)
FROM credit_ledger_entries
WHERE generation_job_id IS NOT NULL AND type IN ('reserve','refund')
GROUP BY generation_job_id, type HAVING count(*) > 1;
```

回滚应用时保留迁移。旧程序能够读取任务中保留的金额和账户范围，但不会更新结算回执，也不识别合并的请求别名。尽量缩短新旧消费者混跑时间。旧程序执行的失败退款可能没有关联号，重新升级后会进入人工核对。仅运行旧程序期间，新版文字流遗留预扣的自动对账暂停，重新升级后恢复。

## 状态与补偿

普通生成以任务 ID 关联回执和流水。文字流没有普通任务，使用独立的回执 ID。查询入口是 `generation_credit_reservations.id`，对应两种流水的 `generation_job_id`。

| 回执状态 | 含义 |
| --- | --- |
| reserved | 已预扣，等待生成或文字流完成 |
| charged | 保留原预扣，不再扣款。包括已提供可用本地预览但云端转存失败的任务 |
| refunded | 余额和项目成员的已用额度已在同一事务内退回 |
| review | 无法确认历史退款或关联任务异常，等待人工核对 |

每分钟核对最多 100 条异常回执。提交后五分钟仍未收到入队确认、也没有执行记录的任务会被原子终止并退款，延迟的队列消息不能重新执行。启动过的任务继续由原有超时清理负责。文字流的到期时间是配置的文本执行期限外加两分钟；进程在结算前中断时会退回该预扣。客户端断线、无输出或写回失败时退款，供应商在已交付部分文字后报错则沿用原计费规则。

## 人工核对

出现 `generation_credit_review` 告警或项目删除返回 409 时，先查看下面的只读查询。

```sql
SELECT r.id, r.user_id, r.project_id, r.scope, r.amount, r.status,
       r.created_at, r.stream_deadline, g.status AS task_status, g.asset_status,
       g.request_id, g.asynq_task_id
FROM generation_credit_reservations r
LEFT JOIN generation_logs g ON g.id=r.id
WHERE r.status IN ('reserved','review')
ORDER BY r.created_at;
```

按回执 ID 查个人流水 `credit_ledger_entries` 或项目流水 `project_credit_ledger_entries`，核对预扣、退款金额、账户和项目成员额度。混跑过旧程序时，额外核对同一账户下 `reason` 中包含任务号但没有 `generation_job_id` 的退款。历史流水缺少可靠关联时，不应仅凭提示词、时间或节点号自动补款。由具备账务变更权限的维护人核实结果和流水，在同一事务内完成所需的账务调整与回执状态修正，并保留审计记录。协作项目的待处理回执清零后才可删除项目。
