# 本地系统 Provider（2026-11-26）

N-Perform 按本地项目真实 API 拉取：

| Provider | 本地项目 | 实际端点 | N-Perform 目标 |
|---|---|---|---|
| anari-erp | Anari-ERP | `/api/finance/ap-payment-plan`、`/ar-collection-plan`、`/margin-portfolio` | `/api/v1/financial-facts` |
| anari-commercial | anari-commercial-sys | `/api/v1/customers`、`/api/v1/quotations`、`/api/v1/orders` | commercial import accounts/quotes/orders |
| anari-crm | anari-ai-crm | `/api/deals`、`/api/companies`、`/api/contacts` | commercial import opportunities/accounts |
| anari-ticketing | anari-ticketing | `/api/v1/admin/tickets` | `/api/v1/work-items/import` |
| anari-hr | anari-hr | `/api/v1/people`、`/legal-entities`、`/organization-units` | `/api/v1/people/import`（人员）；其余只读映射 |
| anari-finance（legacy Baoxiao adapter） | anari-baoxiao | `/api/v1/reports`、`/payments`、`/vouchers` | `/api/v1/financial-facts` |
| pingcode | PingCode 官方 | `GET /v2/pjm/workitems` | `/api/v1/work-items/import` |

## 重要：Baoxiao 与 Anari AI CFO 是两个不同的数据源

当前表中的 `anari-finance` 是历史 Provider ID；它的 `sourceSystem` 是
`ANARI_BAOXIAO`，实际连接对象是报销系统 **anari-baoxiao**，使用
`/api/v1/reports`、`/api/v1/payments`、`/api/v1/vouchers` 和
`anari_` API Key。它**不是**集团总账/AI CFO 项目
`kerrysmith134-sketch/anari-finance` 的连接器。

第一方 Anari AI CFO 使用租户路径（`/api/v1/tenants/{tenant_id}/...`）和
用户 Bearer JWT；本仓库目前没有针对该系统的 Provider，不能把 CFO 的 URL、
租户 JWT 或 `tenant_id` 填入 Baoxiao 的 `ANARI_FINANCE_*` 配置。该连接器需
单独定义会计读取范围、法人范围、凭证/总账事实语义和来源版本映射后再接入。
在此之前，N-Perform 不应宣称已完成 Anari AI CFO Provider 接入。已核实的 CFO API 路由、tenant/法人权限、分页上限、账务映射阻断项和后续验收顺序见
[`anari-ai-cfo-provider-readiness.md`](./anari-ai-cfo-provider-readiness.md)。

## 运行

```bash
N_PERFORM_BASE_URL=http://127.0.0.1:4000 \
N_PERFORM_TOKEN=<token> \
ANARI_ERP_BASE_URL=http://127.0.0.1:8000 \
ANARI_ERP_TOKEN=<token> \
npx tsx scripts/import-local.ts --provider anari-erp
```

上面命令**默认只读**：拉取、分页、归一化并输出计划，不会写入 N-Perform。只有显式加入 `--apply` 才会写入，并且必须同时提供 `N_PERFORM_BASE_URL` 与 `N_PERFORM_TOKEN`：

```bash
N_PERFORM_BASE_URL=https://<staging-host> \
N_PERFORM_TOKEN=<staging-integration-token> \
ANARI_ERP_BASE_URL=https://<erp-staging-host> \
ANARI_ERP_TOKEN=<finance-session-token> \
npx tsx scripts/import-local.ts --provider anari-erp --apply
```

`--dry-run` 仍作为显式只读别名保留。每个 Provider 的所有 target 会先完整拉取，再统一决定是否写入；任一 target 失败、游标重复或分页不完整时，`--apply` 会阻止该 Provider 的全部写入。写入时遇到首个目标端失败立即停止后续写入，以免创建依赖缺失的子记录；但已成功的 POST 不会自动回滚，**这不是跨接口事务**。重跑前必须按来源键检查已成功写入记录，避免人工重复操作。导入器也拒绝自动跟随 source/destination HTTP redirect，防止把会话 Cookie 或 Bearer 凭据带到重定向目标。

## 环境变量

- `ANARI_ERP_BASE_URL` / `ANARI_ERP_TOKEN`（Anari-ERP 登录后签发的 `session` Cookie 原始值；不能填用户名密码、Bearer Token 或完整的 `session=` 头）
- `ANARI_COMMERCIAL_BASE_URL` / `ANARI_COMMERCIAL_TOKEN`（推荐使用 Commercial 长期 service API token `anari_sk_...`；必须绑定全公司可见角色 `admin`、`general_manager` 或 `business_affairs`）
- `ANARI_CRM_BASE_URL` / `ANARI_CRM_TOKEN`（CRM session JWT，15 分钟有效；全量同步必须用刚签发的 `owner` 或 `admin` token。CLI 只检查 JWT 结构、签名角色声明和至少 120 秒剩余有效期；源端逐请求验证签名/到期，但这不等于实时数据库角色验证：CRM 列表路由使用 access JWT 内的 role claim，角色变更后旧 access token 可能在到期前保留旧权限；refresh 流程会重读数据库并签发新 token。角色变更后必须重新登录/刷新并使用新 token。CRM 普通成员/manager 受 owner/share 可见范围约束，不能作为全量导入凭据）
- `ANARI_TICKETING_BASE_URL` / `ANARI_TICKETING_TOKEN` / `ANARI_TICKETING_PROJECT_ID`
- `ANARI_HR_BASE_URL` / `ANARI_HR_TOKEN`
- `ANARI_FINANCE_BASE_URL` / `ANARI_FINANCE_API_KEY`（仅用于 legacy Baoxiao adapter；不是 AI CFO 的地址或 JWT）
- `PINGCODE_BASE_URL` / `PINGCODE_ACCESS_TOKEN`
- `N_PERFORM_BASE_URL` / `N_PERFORM_TOKEN`

- **Commercial 全量范围**：源端 `is_unrestricted()` 只放行 `admin`、`general_manager`、`business_affairs`；`sales_manager` 仅团队、`sales` 仅本人。请为导入专门签发 `anari_sk_...` service token，并将它绑定到上述全公司可见角色。不要把 finance 角色误认为全量可见。
- **CRM 全量范围 / 角色变更边界**：CRM list routes 根据 access JWT 内的 role claim 过滤 owner/share；JWT 15 分钟过期，过期会 401，整个 Provider 的预取失败并阻止目标端写入。源端 refresh handler 会重读用户行后再签发新 token，但已有 access JWT 在过期前可能继续保留旧角色。发生角色降权/停用时，应立即撤销/等待旧 access token 到期，并刷新后再导入；当前 CLI 不自动旋转 refresh token。
- Commercial `customers/quotations/orders` 的分页响应包含 `meta.hasMore`；CRM `deals/companies/contacts` 响应包含 `total`。Provider 按这些源端字段判断是否续页；若 offset/page 响应少于请求 pageSize 却仍声称有下一页，导入会标记不完整并阻止 apply。

## 真实约束

- Commercial 的 quotation 没有 opportunity、order 没有 contract：provider 用稳定派生父键建链（`CUST-<customerId>`、`QUOTE-<quotationId>`、`CONTRACT-<quotationId>`），不是伪造来源外键；源记录仍在 payload/来源 ID 中可追溯。
- Ticketing 响应没有 project：必须配置真实存在的 `ANARI_TICKETING_PROJECT_ID`；未配置时记录会因 `MISSING_PROJECT_ID` 被跳过，不再自动投影到虚构项目桶。
- HR 人员走幂等 `/api/v1/people/import`；法人/组织架构仍只读（N-Perform 目前没有对应主数据写端点）。
- ERP/Baoxiao 默认 DRAFT。设置 `ANARI_ERP_POSTED=1`（法人、期间、instrument、版本、订单/合同齐全）或 Baoxiao 的 `ANARI_FINANCE_POSTED=1` + `ANARI_FINANCE_LEGAL_ENTITY`/`ANARI_FINANCE_ORDER_ID` 后，才投影为 POSTED。
- PingCode 使用官方 v2：`GET /v2/pjm/workitems`，Bearer token，`page_index` 从 0 开始。
- Anari-ERP 使用 Starlette `SessionMiddleware` 默认的 `session` Cookie；导入器按 `Cookie: session=<value>` 发送，不会错误地把会话值放入 Authorization Bearer。该会话有空闲超时，失效时整个 Provider 预取失败并阻断 apply。
- 分页模式由 Provider 明确声明（page / offset / cursor / none）；offset 按 pageSize 递增，单页接口只请求一次。对达到单页上限、超过 max-pages 或超过源端最大 offset 的数据，结果标记为不完整，禁止 apply。
- 首次真实同步先运行默认只读模式；审核完整性、跳过原因和计划数量后，再显式使用 `--apply`。不要通过删除 `--dry-run` 来启用写入。
