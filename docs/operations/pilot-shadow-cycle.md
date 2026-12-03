# 试点影子周期运行手册（NPV2-009 / AUD-022）

P0 正式结算的 GO 门禁：先用 5–10 个**匿名真实订单**跑一轮影子周期，
五项业务验收全过才可进入正式结算审批。

本文档描述**工具链操作**；业务数据（匿名订单）由业务方提供，工具不生成
"真实"数据。

## 1. 导入匿名订单

CSV 列（UTF-8，可带 BOM）：

```csv
order_id,title,objective,owner_employee_code,participants,gross_profit,currency,period_start,period_end
SO-2026-001,储能柜海外订单 A,华东销售+产品中心联合交付,E001,E001:OWNER|E002:CONTRIBUTOR|E003:CONTRIBUTOR,128000.50,CNY,2026-10-01,2026-10-31
```

- `participants`：`员工编号:责任角色`，`|` 分隔；编号必须已在目录中
  （否则报错 `unknown employee code ... sync the directory first`）。
- `owner_employee_code` 必须作为唯一的 `OWNER` 成员；若参与人清单未列出负责人，
  导入器会补入负责人。重复订单号、重复成员、字段数错误、非法币种/金额/日期都会
  在写库前被拒绝。
- 文件支持 UTF-8 BOM。导入器先解析和验证整份 CSV，再核对人员目录、已存在工作包
  和 `PILOT_IMPORT/GROSS_PROFIT` 财务事实；不会因为某一行后续失败而先写入前面
  的有效行。
- 幂等恢复：相同订单的工作包与财务事实均存在且金额/币种/期间一致时跳过；若只存在
  一侧，仅补齐缺失的一侧。若已有财务事实与 CSV 的金额/币种/期间不同，则 fail-closed，
  不调用会追加财务修订记录的 upsert；应交由财务走受控更正/修订流程。
- 同一租户的导入进程使用 PostgreSQL advisory lock 串行化，避免两个导入命令并发
  创建同一批工作包。锁只约束此导入工具，不替代业务 API 的全局唯一约束。
- 导入命令必须指定 `--cycle <cycleId>`，且该周期必须存在。创建的毛利事实带有
  `payload.cycleId` 和强类型 `orderId`，确保不会仅凭期间重叠把同一月份其他订单
  混进该试点周期。
- 导入创建的财务事实是 `recognitionStatus=DRAFT`。按照 ERP 财务事实契约，
  **DRAFT 不得参加正式激励计算或财务对账**；财务必须通过授权的 ERP/财务流程，
  将真实来源事实确认为 `POSTED` 后，才可能通过财务差异门禁。导入 CSV 只用于建立
  可追溯的待核对候选记录，不代表会计确认。
- 导入只创建**工作包**和 DRAFT 试点毛利事实；申报、补证、归属、评价、影子计算、
  确认都在 UI 里由人完成。

先 dry-run（需要数据库读取权限，但不写数据）：

```bash
DATABASE_URL=postgres://... npm run pilot:import -- --cycle <cycleId> --orders fixtures/orders-anonymized/orders.example.csv --dry-run
```

实际导入：

```bash
DATABASE_URL=postgres://... npm run pilot:import -- --cycle <cycleId> --orders fixtures/orders-anonymized/orders.example.csv
# workPackagesCreated=N financialFactsCreated=M skippedComplete=K
```

## 2. 人工完成影子周期

按现有角色工作流（员工 / 主管 / 财务）：

1. 员工：提交贡献申报、补交证据（工作台行内动作）；
2. 主管：归属决定（裁决人 ≠ 申报人）、独立评价、揭示 AI 草稿；
3. 财务：录入财务事实、跑 SHADOW/FORMAL 计算（影子期用 SHADOW，验收需一个
   FORMAL APPROVED/LOCKED 运行作对账基准）、录入员工确认、审批运行。

## 3. 机械验收

```bash
DATABASE_URL=postgres://... npm run pilot:report -- --cycle <cycleId> [--json]
```

输出五项总体门禁：五项必须全部 PASS（任一 FAIL 或 N/A → exit 1）。唯一例外是证据覆盖的角色分层样本 <3：该分层 N/A 仅作披露，不单独阻断；总体证据覆盖仍必须 PASS：

| 指标 | 口径 | 阈值 |
|---|---|---|
| 财务差异 | 本周期明确标注 `payload.cycleId` 的 POSTED 且 `qualityStatus=VALID` 的 `GROSS_PROFIT` 事实按 `orderId` 汇总，与每个订单最新的 FORMAL APPROVED/LOCKED 运行快照 `inputSnapshot.order.grossProfit` 逐单对账；任何 POSTED 的 STALE/CONFLICTED/UNVERIFIED/INVALID/MISSING 事实均阻断；订单集合必须完全一致。POSTED 且 VALID 的 `REVENUE`/`COST`/`REFUND` 仅作桥接披露；DRAFT 排除；1e6 微单位整数运算 | 每单差异 = 0 |
| 证据覆盖 | 周期窗口内申报中「至少一个 evidenceRefs 可解析到 qualityStatus=VALID 的持久化证据节点，或有明确 claimId 关联的 VALID 证据节点」的比例；总体及样本 ≥3 的角色分层分别核验 | 总体及可测角色均 ≥ 70% |
| 员工补证 | 仅使用 `evidenceRefs` 可解析，或通过证据载荷 `claimId` 明确关联且 `qualityStatus=VALID` 的证据；提交前已存在计 0 分钟，提交后补齐则按首份有效证据 `createdAt - submittedAt` 计时 | ≤ 30 min，必须有样本 |
| 经理复核 | 周期内所有评价草稿都必须离开 `DRAFT/SUBMITTED`；`APPROVED/SUPERSEDED` 决定优先按同一复核人的服务端 JEV HUMAN judgment `createdAt` → 决定 `createdAt` 计时（历史缺少 JEV 时间戳时回退为匹配草稿 `createdAt`）；`REJECTED` 草稿按 `createdAt` → `updatedAt` 计时；草稿/决定无法配对或时间无效均 FAIL | 中位 ≤ 2 h；任何未完成或不可测记录均 FAIL |
| 争议率 | 截至报告生成时，所有指向本周期申报的 `ATTRIBUTION` 类型 `AppealCase`，通过 `targetId → AttributionDecision.id → claimId` 关联并按申报去重；兼容历史 `APPEALED` 状态 | < 10%，必须有申报样本 |

试点 CLI 只把 `payload.cycleId` 精确等于目标周期的财务事实送入指标计算；
不会用“期间重叠”兜底纳入同月其它订单。缺少周期归属的事实不会参与本次报告。
申报按 `createdAt` 落在周期窗口 `[startsAt, endsAt]` 内计数（申报本身不带
cycleId）。争议率统计报告生成时已存在、且目标归属决定关联到本周期申报的 ATTRIBUTION AppealCase；申诉可以在周期结束后提交，仍然计入其所针对申报的争议率。申诉记录以 targetId 关联归属决定，再回连申报，不依赖 claim.status 自动变更。一个申报有多个申诉案件时，分子只计一次，并另行披露案件数量。经理复核统计会同时覆盖批准、被后续版本替代、拒绝及待处理的评价草稿；`DRAFT/SUBMITTED` 残留、已批准草稿缺少决定记录、决定无法匹配草稿或时间戳无效会直接 FAIL，避免只统计已完成样本而掩盖积压。总体五项中任一指标为 N/A，说明该业务环节尚未被本轮试点证明，不能据此判定 GO；角色分层的小样本 N/A 不同，此项仅披露，整体覆盖率及可测角色分层必须达标。

试点财务门禁明确针对**毛利**：只有 `qualityStatus=VALID` 且 `recognitionStatus=POSTED` 的事实参与逐单汇总；任一 POSTED 的质量状态不是 VALID 都会阻断，不会因为它未被计入金额而被静默忽略。
`GROSS_PROFIT` 与计算运行逐订单核对。完整 `REVERSAL` 必须通过 `relatedFactId/reversalOf` 指向本周期原事实并严格取反；`instrumentType=CREDIT_NOTE` 的贷项更正以负数表达，可部分冲减原事实，按负向金额纳入原事实对应订单的净额，允许多笔但累计不得超过原事实金额；DRAFT 贷项只披露为排除项，不影响 POSTED 净额。两类调整均要求原事实与调整事实为 POSTED/VALID、订单和币种一致；缺失/冲突关联、嵌套调整、原事实同时存在完整冲销与贷项更正、贷项为正数或超额冲减均 FAIL。非毛利贷项和冲销仅作桥接披露，不参与毛利求和。`REVENUE`
是收入确认金额，不等价于毛利，不能与 `GROSS_PROFIT` 直接相加。每个非冲销
FORMAL 运行必须为 APPROVED/LOCKED；每个订单只取按 `lockedAt/calculatedAt/createdAt`
排序后的最新正式运行。存在未定稿正式运行、财务事实订单缺少对应运行、或运行订单缺少
POSTED 毛利事实时，一律 FAIL。不同订单的差异即使正负抵消也不能 PASS。


## 4. 影子结算对账（逐人金额）

person 级金额对账走既有脚本：

```bash
npm run shadow:settle -- --engine <engine.json> --finance <finance.csv> [--tolerance 0]
```

非零 exit = 存在逐人/币种差异或缺失，需财务确认后才能 GO。

## 5. GO 判定

- `pilot:report` 五项总体指标全部 PASS（任何总体指标 N/A 均不放行）；
- `shadow:settle` exit 0（财务差异=0）；
- 争议率超标时需有经批准的整改决议（记录到任务/审计）。

三项齐备后按 `docs/v2/PRD_V4.2_DECISIONS.md` D-07 走正式结算 GO 审批。
