# Anari AI CFO Provider 接入规格与 Go/No-Go（2026-12-02）

## 1. 数据源身份：与 Baoxiao 完全分离

本规格针对第一方集团财务系统仓库 `kerrysmith134-sketch/anari-finance`（Anari AI CFO / First-party GL），不是报销系统 anari-baoxiao。

当前 N-Perform 的历史 Provider ID `anari-finance` 仍指向 Baoxiao：
- `sourceSystem=ANARI_BAOXIAO`
- `GET /api/v1/reports`、`/payments`、`/vouchers`
- `ANARI_FINANCE_BASE_URL` / `ANARI_FINANCE_API_KEY`

后续第一方财务 Provider 必须使用独立身份，例如：
- Provider code：`anari-cfo`
- sourceSystem：由双方共同冻结的新值（不得沿用 `ANARI_BAOXIAO`）
- 配置：`ANARI_CFO_BASE_URL`、`ANARI_CFO_TENANT_ID`、`ANARI_CFO_TOKEN`
- 如部署同时启用 CFO 的全局 `API_KEY` middleware，还需单独注入 `X-API-Key`；它与 Bearer 用户 JWT 是两个不同凭据。

不能把 CFO URL、tenant JWT 或 tenant ID 填入现有 Baoxiao 环境变量。

## 2. 已核实的源端读取 API

所有路径均挂载在 `/api/v1` 下，tenant 路由必须包含 `/tenants/{tenant_id}`。

### 业务事实列表

| Endpoint | 查询范围 | 当前源端分页能力 |
|---|---|---|
| `GET /tenants/{tenant_id}/orders` | 销售订单；可按 `legal_entity_id` 过滤 | 仅 `limit`，默认 200、最大 1,000；没有 offset/cursor |
| `GET /tenants/{tenant_id}/receivables` | 应收；可按法人、status 过滤 | 仅 `limit`，默认 200、最大 1,000；没有 offset/cursor |
| `GET /tenants/{tenant_id}/payables` | 应付；可按法人、status 过滤 | 仅 `limit`，默认 200、最大 1,000；没有 offset/cursor |
| `GET /tenants/{tenant_id}/bank-transactions` | 银行流水；可按法人过滤 | 仅 `limit`，默认 200、最大 1,000；没有 offset/cursor |
| `GET /tenants/{tenant_id}/customers` | 客户主数据 | 仅 `limit`，默认 200、最大 1,000 |
| `GET /tenants/{tenant_id}/products` | 产品主数据 | 仅 `limit`，默认 200、最大 1,000 |

订单按订单日期倒序；AR/AP 按到期日；银行流水按 value date。上述 endpoint 的当前实现没有 `offset`、`page`、cursor 或 has-more/total continuation metadata。达到请求上限时不能认为已完整同步。

### 总账与会计只读视图

| Endpoint | 参数/范围 | 限制 |
|---|---|---|
| `GET /tenants/{tenant_id}/accounting/ledger-books` | 可选 `legal_entity_id` | 全列表，无 limit/offset |
| `GET /tenants/{tenant_id}/accounting/periods` | 必须 `ledger_book_id` | 全列表，无 limit/offset |
| `GET /tenants/{tenant_id}/accounting/accounts` | 必须 `ledger_book_id` | 全列表，无 limit/offset |
| `GET /tenants/{tenant_id}/accounting/journals` | 可选 `ledger_book_id`、status | 默认 limit 100、最大 500；无 offset/cursor |
| `GET /tenants/{tenant_id}/accounting/business-events` | 可选 status、source_system、legal_entity_id | 默认 limit 100、最大 500；无 offset/cursor |
| `GET /tenants/{tenant_id}/accounting/reconciliation/runs` | 可选 ledger_book_id、status | 默认 limit 50、最大 500；无 offset/cursor；当前缺 entity-scope 检查 |
| `GET /tenants/{tenant_id}/accounting/trial-balance` | 必须 `ledger_book_id`、`period_id` | 汇总视图 |
| `GET /tenants/{tenant_id}/accounting/financial-statements` | 必须 `ledger_book_id`，可选期间起止 | 汇总报表，不是逐笔业务事实 |

Journal list 当前返回 journal header 和 lines；Business Event list 暴露 `source_system`、`event_type`、`source_object_type/id`、`source_version`、`occurred_at`、status 与 journal entry reference。这些字段为后续证据血缘提供候选基础，但尚未证明其覆盖所有已过账凭证或所有来源系统。

## 3. 认证与租户/法人边界

已核实的源端契约：
- 使用 `Authorization: Bearer <user JWT>`；FastAPI `HTTPBearer` 解析身份。
- `get_current_user` 校验 JWT、用户 active 状态及 `auth_version`，并从数据库加载用户。
- URL 中的 `tenant_id` 必须与 token 的 `tenant_id` claim 匹配；请求会设置 tenant/RLS context。
- `allowed_entity_ids()` 是显式三态：`all` → 不加 entity 限制；`allowlist` → 只允许 token 中的法人 ID；其他/缺失模式 → 空列表（NONE），不等于 ALL。
- orders/AR/AP/bank-transactions、ledger books、journals 等读取路径会执行法人范围过滤或 `enforce_entity_scope`。
- 若 CFO 部署配置了 `API_KEY`，全局 middleware 还会对 `/api/*` 校验 `X-API-Key`。这不是 JWT 的替代品。

因此正式 Provider 必须显式配置 tenant 和法人范围。严禁把“没有 entity_ids”解释成访问所有法人；NONE、ALLOWLIST、ALL 必须分别处理并记录。

## 4. 当前接入阻断项

**NO-GO：尚未实现或验收**

1. **分页无法保证全量**：订单、AR/AP、银行流水达到 1,000 行上限时，源端没有 offset/cursor/total/has_more，不能继续下一页。Journals/Business Events 也分别封顶 500。Provider 不能仅以 `records.length === limit` 就发起 apply；它必须标记 incomplete 并阻断写入。要正式支持大数据集，CFO 源 API 需要 keyset/offset pagination、稳定排序和明确 continuation metadata。
2. **会计事实语义未冻结**：业务订单、应收、应付、银行流水、Business Event、Journal Header/Lines、Trial Balance、Financial Statements 不是同一种事实。不能将利润表/试算平衡汇总金额伪装成单笔 `FinancialFact`，也不能将一个多行 Journal 的 debit total/credit total 任意折成单条凭证事实。
3. **POSTED 证据规则待映射**：N-Perform 的 POSTED FinancialFact 需要源记录可追溯的法人、期间、instrument type、source version，以及 order/contract/document 关系。必须决定以哪个 CFO 记录/事件/Journal Line 为来源事实，并定义 order/contract 关联、必要的凭证关联、更正、冲销、reversal、period reopen 的一一对应规则。
4. **法人和账簿不等价**：同一法人可有不同 ledger book/accounting basis/functional currency。需明确按法人 + authoritative ledger book + 期间选择，不可合并管理账和法定账的同名/同额数据。
5. **Business Event 法人 scope 缺口（源端 P0）**：`GET /accounting/business-events` 目前仅在显式传入 `legal_entity_id` 时检查该 ID 是否在 allowlist；未传时调用底层 `list_business_events` 只按 tenant/status/source_system/limit 查询，没有把 `allowed_entity_ids` 作为过滤条件。allowlist token 因此可能在省略 `legal_entity_id` 时读到该 tenant 其他法人的事件。源端应将允许法人集合下推到查询中，并增加 ALL / ALLOWLIST / NONE 对照测试。在修复前，任何 CFO adapter 都不得对该 endpoint 发无 `legal_entity_id` 的请求。
6. **Reconciliation Run 法人 scope 缺口（源端 P0）**：`GET /accounting/reconciliation/runs` 的 route/service 只按 tenant、可选 `ledger_book_id`、status 和 limit 查询；未调用 `enforce_entity_scope`，也未传入 `allowed_entity_ids`。不传账簿时会列出 tenant 下所有 reconciliation runs；传入其他法人账簿 ID 时也没有 scope 检查。源端应校验账簿属于该 tenant 并匹配 token entity scope，或在查询层按 allowed entity IDs 过滤；NONE 必须 fail-closed。
7. **Legal Entity NONE 语义例外需复核（源端 P1）**：`GET /tenants/{tenant_id}/legal-entities` 在 `allowed_entity_ids=[]` 时，对 role=admin 特殊放行为无过滤列表；这与 `allowed_entity_ids()` 明确将空数组定义为 NONE，以及其他读取端点的 fail-closed 行为不一致。需确认这是有意的 admin bootstrap 例外，还是 scope 漏洞，并通过 route-level tests 固定预期。
8. **真实源数据未对账**：尚无真实 staging token、法人范围、账簿、凭证和历史期间的端到端只读抽样、数量核对、金额核对及重放测试。

## 5. 推荐实现顺序

1. 先锁定业务问题：N-Perform 要消费的是订单/回款/应付等运营事实，还是 CFO 已入账的 Journal/GL 会计事实；不要把两条数据链混合。
2. 与财务负责人冻结法人、ledger book、accounting basis、currency、period、source version 和 reversal 规则。
3. 在 CFO 源 API 先补可验证的全量读取协议（稳定 keyset/offset + has_more/next_cursor + 可复现排序）；否则只允许受控小样本只读，不允许 apply。
4. 建立独立 `anari-cfo` Provider 与独立 env/credential schema；先只读 plan，输出每法人/账簿/期间的 counts、amount totals、truncation 和 unmapped reasons。
5. 用真实 staging 样本建立 contract fixtures；验证 tenant mismatch、entity NONE/ALLOWLIST/ALL、分页上限、Journal 多行/借贷平衡、POSTED/DRAFT、重复导入、版本升级、更正和冲销。
6. 先做 shadow reconciliation：CFO source vs N-Perform imported counts、按法人/期间/币种金额、debit/credit balance、订单关联和差异证据全部可解释；财务签字后再单独启用 apply。

**结论：当前 N-Perform 只具备历史 Baoxiao adapter；第一方 Anari AI CFO Provider 尚未实现。上述 API 盘点是基于仓库代码读取，不代表已连接真实 CFO staging 或已完成业务对账。**
