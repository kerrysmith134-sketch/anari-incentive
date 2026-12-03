# 最新迁移基线备份 / 恢复演练（2026-12-01）

## 状态

- **自动化实现**：已更新，等待本次 PR 的 GitHub Actions 实际执行结果。
- **目标迁移**：默认自动选择仓库中编号最高的 SQL migration；当前功能基线为 **001–133**。
- **演练数据库**：PostgreSQL 16 临时源容器 + 独立临时恢复容器 / 新数据库。
- **生产授权**：本脚本只使用合成数据；不会连接生产数据库，也不会激活 settlement GO 或执行任何付款。

此前 2026-11-27 的 001–121 记录是历史演练，不可代替本 runbook 对 132/133 及 D-07 新表的验收。

## 执行

```bash
npm ci
npm run drill:backup-restore

# 等价命令
bash scripts/backup-restore-drill.sh

# 仅在有意验证某个较低的迁移历史截点时显式覆盖
DRILL_MAX_MIGRATION=121 bash scripts/backup-restore-drill.sh

# 保留 dump、指纹与日志以便复核
DRILL_KEEP_ARTIFACTS=1 npm run drill:backup-restore
```

默认自动读取 db/migrations 中的最大编号。脚本为每次执行生成独立的临时容器名称；若用户显式指定的容器名称已存在，脚本拒绝覆盖。退出清理只删除本轮实际启动的容器，不会删除同名的既有容器。

## 现行样本与关键业务不变量

除基础财务、GL、JEV、奖励回执、raw event、audit event 与 amount-ledger 样本外，当前 fixture 还写入：

- 一个带 legal_entity=CN01 的 ACTIVE employment contract；
- 一条应用同款哈希生成的 LOCKED amount-ledger 来源；
- 一个先 DRAFT 创建、插入带法人明细后再 LOCKED 的 settlement batch；
- settlement line 的 contract_id 与 legal_entity_ref 绑定，并由 migration 132 的数据库触发器验证来源唯一性、人员、周期、币种、金额和 LOCKED ledger 状态；
- 一条完整的 D-07 PASS pilot acceptance 记录；
- 一笔状态保持 REQUESTED 的 Settlement GO 决策和 REQUESTED 哈希链事件；
- 一个带法人归属的 equity grant / 尚未批准的 exercise、一个 OPEN bounty、一个 DRAFT strategic-pool case；这些均为合成、未支付/未导出的来源记录。

D-07 fixture 故意**不做 FINANCE / MANAGEMENT / LEGAL 三阶段批准**，也不生成任何 ACTIVE GO。它仅用于验证审计证据和授权请求数据可以完整备份、恢复与核验。

## 恢复验证

备份使用 pg_dump --format=plain --no-owner，恢复到全新容器和数据库。源库与恢复库对相同的 schema、迁移账本、代表性表行数和数据指纹执行 diff。恢复后还需要：

1. 核对 schema migration 版本与仓库文件 checksum；
2. 重算 audit event 和 amount-ledger hash chain；
3. 验证 GL 借贷平衡、award payment / line 一致性、JEV record 关系；
4. 验证 award-line legal entity 非空；
5. 验证每条 settlement line 仍指向唯一 ACTIVE contract、正确法人、匹配 LOCKED ledger；
6. 验证 D-07 REQUESTED event 的 sequence、previous hash、event hash，且没有被恢复成 ACTIVE GO；
7. 对 anari_app（NOBYPASSRLS）执行本租户 / 外租户正负向查询，至少覆盖 GL journals、settlement lines、settlement GO decisions/events 和 pilot acceptance runs。

CI 的 .github/workflows/ci.yml 将该脚本作为数据库升级测试后的独立门禁执行。tag release workflow 也必须在镜像发布前通过同一门禁。

## RPO / RTO 与边界

该演练只证明逻辑 dump 时点的数据可以恢复。它**不**证明连续 WAL 归档、PITR、RPO=0、异地备份、备份加密、对象锁/WORM、生产规模恢复性能或应用层灾难恢复。

演练输出的本地小数据集 dump→queryable 时间只能作为脚本诊断数据，不是生产 RTO/SLA。生产 RPO/RTO 必须以生产规模数据、异地存储、WAL 归档和真实恢复环境另行实测。

## 生产发布门禁仍未完成

本 runbook 的 CI 成功不能代替生产环境验收。生产 GO 继续保持关闭，直至完成：生产凭据/OIDC 与数据库角色审核、加密异地备份及 WAL/PITR 演练、生产数据副本恢复、行数/哈希/RLS/触发器复核，以及应用回滚与不可逆财务证据的恢复策略演练。
