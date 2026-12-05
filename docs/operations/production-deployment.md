# 生产部署 runbook

> 适用范围:API(`apps/api`)、Agent worker(`apps/worker`)、PostgreSQL 16。
> 本文档描述从零到可运维的部署步骤、环境矩阵、升级与回滚。备份/恢复见
> [`backup-restore.md`](backup-restore.md),审计耐久性(WORM/TSA)见
> [`audit-durability.md`](audit-durability.md)。

## 1. 前置条件

- PostgreSQL 16(或兼容版本),已创建数据库；**必须在运行 seed 前**通过 DBA/secret manager 预建 `anari_app`，使用高熵独立密码，并设置 `LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`，且不得加入其他 PostgreSQL 角色。SQL seed 不创建应用角色；本地开发如需默认口令，必须显式设置 `ALLOW_DEV_APP_ROLE_BOOTSTRAP=true` 且 `NODE_ENV` 不能是 production。生产 seed 只验证 DBA 预置角色，缺失或不安全立即失败；还必须确保 role/database/server 级没有 `app.platform_admin` 或 `app.tenant_id` 持久默认值，且迁移连接的有效 `current_setting()` 为空。
- OIDC 提供方(IdP):签发包含 `tenant_id` claim 的 JWT,暴露 JWKS 端点;
- 多租户 Worker 还必须签发由同一 IdP 签名的 `tenant_ids` 数组 claim; API 仅对 `SERVICE_PRINCIPAL_CLIENT_IDS` 白名单中的无 person 服务主体接受该租户清单。
- 容器运行时(推荐)或 Node.js 22+;
- 网关/负载均衡:TLS 终止、共享限流、静态 console 资源缓存。

## 2. 环境变量矩阵

| 变量 | 必填 | 说明 |
|---|---|---|
| `NODE_ENV=production` | ✅ | 触发启动安全校验(见 §3) |
| `STORE=postgres` | ✅ | 生产禁用内存 store |
| `DATABASE_URL` | ✅ | API/Worker 运行时连接串(使用 secret manager 中的 `anari_app` 强密码,非 superuser) |
| `MIGRATOR_DATABASE_URL` | 迁移/seed 任务必填 | 一次性迁移任务使用的独立 DDL/migration 角色连接串；不得注入 API/Worker 运行时容器 |
| `AUTH_MODE=oidc` | ✅ | 生产禁用 dev 头认证 |
| `OIDC_ISSUER` / `OIDC_AUDIENCE` / `OIDC_JWKS_URL` | ✅(oidc) | JWT 校验；audience 必须与 IdP 签发的 API access token `aud` 一致，缺失时 API 拒绝启动 |
| `OIDC_TENANT_SCOPE_CLAIM` | 可选 | 多租户服务主体的签名租户清单 claim 名；默认 `tenant_ids`；多租户 Worker 未授权租户切换 403 |
| `EQUITY_ARTIFACTS_ROOT` | ✅ (production) | 只读 Vault sidecar mount 的绝对路径，必须包含 `equity/` 命名空间；API 不应对该挂载有写权限 |
| `MAX_EQUITY_ARTIFACT_BYTES` | 可选 | 股权登记文件最大字节数；默认 20 MiB，最大 100 MiB |
| `EQUITY_ARTIFACT_ATTESTATION_KEY` | ✅ (production) | 32 字节高熵密钥的 64 位 hex；同一密钥由 Secret Manager 注入 API 和一次性 migrator。DB keyring 仅迁移/DBA 角色可访问，`anari_app` 不可访问；当前单活动密钥，禁止直接替换或自动轮换 |
| `LOG_LEVEL=info` | 建议 | 请求日志 |
| `RATE_LIMIT_PER_MINUTE` | 建议 | 单副本限流;多副本在网关层做共享限流 |
| `REQUIRE_APPROVAL_FOR` | 按治理 | 强制审批的动作清单 |
| `ENFORCE_BUDGET_POOLS` | 按治理 | FORMAL 计算强制预算池 |
| `SETTLEMENT_EXECUTION_POOL_MAX` | 可选 | 结算执行专用连接池上限，1–32，默认 4；纳入 API 副本总连接预算 |
| `WEBHOOK_SECRET_<SOURCE>` / `WEBHOOK_SCHEME_<SOURCE>` | 按集成 | webhook 验签 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | 可选 | OTLP 追踪导出 |
| worker:`WORKER_TOKEN` 或 `OIDC_TOKEN_URL`+`OIDC_CLIENT_ID`+`OIDC_CLIENT_SECRET` | ✅ | 单租户模式下 token 的 `tenant_id` 必须匹配 `TENANT_ID`; `WORKER_MULTI_TENANT=1` 时还必须是白名单服务主体，并在签名的 `tenant_ids` 中列出所有需要访问的租户 |
| api:`SERVICE_PRINCIPAL_CLIENT_IDS` | 机器身份写入/多租户 Worker 时必填 | 逗号分隔的 OAuth client id（azp）白名单；只允许列入的机器身份执行对应服务端代办/多租户操作，其他无 person 令牌 fail-closed |
| `EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON` | 启用付费 OPTION 行权时必填 | 精确的 `sourceSystem -> [azp client IDs]` JSON 映射；每个 ID 必须同时在 `SERVICE_PRINCIPAL_CLIENT_IDS` 中。缺失映射、来源不匹配或 human token 均拒绝创建 linked payment fact |

### PostgreSQL connection budget

当前代码使用三个 API pool：业务 `PgStore` pool（node-postgres 默认 max=10）、platform pool（默认 max=10）和 D-07 execution pool（`SETTLEMENT_EXECUTION_POOL_MAX`，默认 4）。因此每个 API 副本的连接上限基线约为 **24**。每个 Worker 使用一个 node-postgres pool，默认 max=10。迁移、备份/恢复、监控、人工运维及连接池代理的连接必须另行预留。

生产规划至少按下式核算 PostgreSQL `max_connections`：

```text
API replicas × 24
+ Worker replicas × 10
+ migration / backup / monitoring / operator reserve
+ failover and rolling-deploy overlap headroom
```

滚动发布期间应按新旧副本可能短时并存计算峰值，而不是只按稳态副本数。若数据库连接预算不足，当前业务/platform/worker pool 的默认 max 尚无独立环境变量可调；应先限缩副本数或使用经验证的 PgBouncer/连接代理，并把其 transaction/session pooling 语义纳入 RLS 与 D-07 同连接事务测试。不得通过缩小 D-07 execution pool 到低于业务并发需求来掩盖预算不足。


## 3. 启动安全校验(fail-fast)

`apps/api/src/config.ts` 在进程绑定端口前校验环境,以下组合**直接拒绝启动**:

- `NODE_ENV=production` + `AUTH_MODE=dev`(除非 `ALLOW_UNSAFE_DEV_AUTH=true`);
- `NODE_ENV=production` + 内存 store(除非 `ALLOW_MEMORY_STORE=true`);
- `AUTH_MODE=oidc` 缺 `OIDC_ISSUER`/`OIDC_AUDIENCE`/`OIDC_JWKS_URL`;
- `STORE=postgres` 缺 `DATABASE_URL`。

worker 在生产环境缺 `WORKER_TOKEN`/OAuth client credentials 同样拒绝启动。
覆盖标志只用于显式接受风险的非生产演示,不得用于真实数据。

### DBA 角色预置（在 seed 之前）

应用运行角色不得由迁移任务临时提升。由 DBA/受控数据库管理流程执行以下操作，并从 secret manager 注入高熵密码：

```sql
CREATE ROLE anari_app
  LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOREPLICATION NOBYPASSRLS
  PASSWORD '<secret-manager-generated-password>';
```

若角色已存在，DBA 必须核验/修正上述属性，移除其所有角色成员关系，并清除 role-level、database-level 以及 server-level 的 `app.platform_admin` / `app.tenant_id` 默认值（必要时检查 `pg_db_role_setting`、`ALTER DATABASE ... RESET`、`ALTER SYSTEM RESET` 与 `pg_reload_conf()`）。seed runner 和直接执行的 SQL seed 都会检查这些持久设置及有效 `current_setting()`；发现任何上下文默认值即 fail-closed。普通 migrator 不需要、也不应获得修改 SUPERUSER/BYPASSRLS 的权限。

## 4. 部署步骤(容器)

镜像为多阶段构建:builder 阶段使用 npm 安装依赖并构建 console;运行阶段仅安装
生产依赖、以非 root `node` 用户运行,内置 `/health` HEALTHCHECK。
为减小攻击面并避免把 npm CLI 的打包依赖带入生产,**runtime image 不包含 npm/npx**；
API 默认直接执行 `./node_modules/.bin/tsx apps/api/src/server.ts`，
Worker 直接执行 `./node_modules/.bin/tsx apps/worker/src/index.ts`。
迁移/seed 由独立、一次性 Node 22 runner 执行,不得在 runtime 容器内运行 npm。

```bash
# 1) 从受控部署工作站或一次性 Node 22 migrator runner 执行迁移 + 种子
# 该 runner 使用构建工具链；命令不要在不包含 npm 的 API/Worker runtime image 中执行。
# checksum 跟踪幂等;已应用文件被修改会失败。
# 前置:由 DBA/secret manager 预建 anari_app 强密码角色；seed 仅验证 least-privilege
# 属性、无角色成员关系且无 role/database/server-level app.platform_admin/app.tenant_id 默认值；有效 current_setting() 必须为空。
# 发现角色缺失或不安全配置时 seed fail-closed；开发默认口令开关不得用于生产。
EQUITY_ARTIFACT_ATTESTATION_KEY="${EQUITY_ARTIFACT_ATTESTATION_KEY:?inject 32-byte hex key from secret manager}" \
NODE_ENV=production DATABASE_URL="${MIGRATOR_DATABASE_URL:?inject one-time migrator connection}" \
  npm run db:migrate && \
NODE_ENV=production DATABASE_URL="${MIGRATOR_DATABASE_URL:?inject one-time migrator connection}" \
  npm run db:seed

# 2) (可选)导入策略包
APPROVED_BY=<person-uuid> npm run seed:packs

# 3) 启动 API 与 worker
# Paid OPTION exercise is fail-closed unless both source variables are configured.
# Only populate the mapping after a real bank-statement connector is staged and reconciled.
docker run -d --name anari-api \
  -e NODE_ENV=production -e STORE=postgres \
  -e DATABASE_URL=... -e AUTH_MODE=oidc \
  -e OIDC_ISSUER=... -e OIDC_JWKS_URL=... -e OIDC_AUDIENCE=... \
  -e SERVICE_PRINCIPAL_CLIENT_IDS="${SERVICE_PRINCIPAL_CLIENT_IDS:?inject exact approved machine azp IDs}" \
  -e EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON="${EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON:-}" \
  -e EQUITY_ARTIFACTS_ROOT=/run/vault/equity-artifacts \
  -e MAX_EQUITY_ARTIFACT_BYTES=20971520 \
  -e EQUITY_ARTIFACT_ATTESTATION_KEY=... \
  -v <approved-vault-sidecar-mount>:/run/vault/equity-artifacts:ro \
  -e LOG_LEVEL=info -e RATE_LIMIT_PER_MINUTE=600 \
  -p 3000:3000 <image>
docker run -d --name anari-worker \
  -e NODE_ENV=production -e DATABASE_URL=... \
  -e API_BASE_URL=http://anari-api:3000 \
  -e TENANT_ID=<bootstrap-tenant-uuid> -e WORKER_TOKEN=<signed-worker-token> \
  -e WORKER_MULTI_TENANT=1 \
  -p 3100:3100 <image> ./node_modules/.bin/tsx apps/worker/src/index.ts
```

`docker-compose.yml` 是开发/演示栈(`NODE_ENV=development`),不要直接用于
生产;生产请用上述命令或自己的编排(K8s Helm/Kustomize 等),要点:

- API 与 worker 分开部署,各自扩缩容;
- worker 需要 `DATABASE_URL`(outbox 轮询)与 API 凭证;
- 多租户模式下，Worker 的服务 Token 必须带有覆盖全部目标租户的签名 `tenant_ids` 数组；没有该 claim 时应按每个租户单独部署 Worker，不能依赖任意 `x-tenant-id` 头切换。
- 迁移作为独立任务在任何 API/worker 之前执行,禁止并发双跑。

## 5. 健康检查与监控

| 端点 | 用途 |
|---|---|
| `GET /health` | 存活(容器 HEALTHCHECK 用) |
| `GET /ready` | 就绪(校验 store;503 表示不可接流) |
| `GET /metrics` | Prometheus:HTTP 计数/延迟、业务事件计数、进程指标 |

worker 在 3100 端口提供相同的 `/health`、`/ready`。

告警建议(最低集):

- `/ready` 连续失败 > 2 次;
- 5xx 比例 > 1%(5 分钟窗口);
- `n_perform_business_events_total` 长期为 0(业务停摆);
- 迁移任务失败;
- 磁盘/连接池饱和(PG 侧监控)。

## 6. 升级与回滚

### 6.1 发布顺序与兼容性检查

1. 从 release manifest 固定镜像 digest，核对候选版本对应的迁移最高版本与
   manifest checksum；先完成备份与可恢复性检查。
2. 识别所有数据库写入者：API、Worker、定时任务、集成回调及人工运维脚本。
   涉及迁移 127–132 时，安排维护窗口，暂停新的资金/结算写入，停止并 drain
   Worker/outbox/队列消费者，确认旧版本写事务已经退出。
3. 以单一迁移任务执行 `npm run db:migrate`。迁移 runner 使用 PostgreSQL
   session advisory lock 串行化新版本迁移任务，并将迁移 DDL 与 checksum
   ledger row 放在同一事务中；不得绕过 runner 手工执行部分 DDL。
4. 部署与新 schema 匹配的 API 和 Worker，逐项检查 `/ready`、数据库错误、
   RLS、来源法人/合同校验和队列积压。确认所有旧写入者均退出后，才恢复写入。
5. 发布后执行一次真实但隔离的 payout/export rehearsal；生产 GO 保持关闭，
   直至财务与管理审批完成独立 sign-off。

### 6.2 迁移 127–133 的回滚边界

**不能把“回滚镜像即可”视为普遍安全策略。** 这些迁移不仅增加可选列：

- 127 对新 employment contract/equity grant 设置必需且不可漂移的来源法人；
- 128/129/131 对 bounty、award line、strategic-pool 来源法人设置必需和不可变守卫；
- 130 在奖励批次离开 DRAFT 后冻结行内容与批次成员；
- 132 要求结算明细绑定唯一、完整周期有效的 ACTIVE 合同，并冻结来源字段；
- 133 将数据库合同覆盖计算固定为 UTC 日历语义。

迁移完成后，旧二进制若未写入这些来源字段、或试图修改已冻结行，会被数据库触发器拒绝。因而：

- 只允许回滚到**已在当前 schema 上经过写路径验证**的兼容镜像；不能默认回滚到迁移前版本。
- 若没有兼容旧 schema 的镜像，保持资金/结算写入暂停，优先 forward-fix 新版本；不要禁用触发器或手工放宽约束来恢复流量。
- 不执行“反向删除列/触发器”来回滚不可变财务事实、来源证明或 D-07 审计记录。
- 只有在业务批准数据丢失窗口、外部银行付款已对账且完成隔离验证时，才考虑把数据库恢复到发布前快照。恢复旧快照会丢失快照后的写入；银行侧已发生的付款不会随数据库恢复而撤销，必须逐笔 reconciliation。
- 若新版本已经写入财务数据，恢复快照前必须导出并保全期间的账本、回执、银行流水及审计证据，建立差异清单和重放/补录方案。

每次涉及 127–133 的发布都必须留存：迁移前备份 ID、schema migration head、镜像 digest、旧写入者 drain 证据、迁移日志、迁移后 smoke test、回滚兼容性结论和资金路径 sign-off。

## 7. 密钥管理

- 所有 secret(DATABASE_URL、WORKER_TOKEN、WEBHOOK_SECRET_*、OIDC client
  secret)经 secret manager 注入,禁止写入镜像或 repo;
- 轮换 webhook secret 时支持双窗口:新旧 secret 并存一个发布周期;
- DB 口令轮换:先在 PG 侧 `ALTER ROLE ... PASSWORD`,再滚动重启服务。

## 8. 上线前核对清单

- [ ] `NODE_ENV=production` 且无覆盖标志;
- [ ] OIDC issuer/audience/JWKS 与 IdP 一致,token 含 `tenant_id`;
- [ ] `anari_app` 已由 DBA 以 secret manager 强密码预建，`NOSUPERUSER NOBYPASSRLS`、无角色成员关系、无 role/database/server-level 持久 RLS GUC，且有效 `current_setting()` 为空；生产 seed 的 `NODE_ENV=production` 已设置且 `ALLOW_DEV_APP_ROLE_BOOTSTRAP` 未开启;
- [ ] API/Worker 使用 app-role `DATABASE_URL`; migrator-only `MIGRATOR_DATABASE_URL` 未注入运行时容器;
- [ ] 启用多租户 Worker 时，服务主体 azp 已列入白名单且签名 `tenant_ids` 完整覆盖目标租户；未授权租户切换返回 403;
- [ ] 执行 migration 135–140 前，使用全租户可见的授权只读角色运行 `equity-exercise-migration-preflight.sql`，归档汇总/明细结果并先解决所有 legacy SETTLED、活动 RSU/SAR、法人或科目冲突；先完成备份和恢复验证;
- [ ] 迁移 135–142 已通过 `npm run db:migrate` 应用,`schema_migrations` checksum 一致；migration 138 keyring 已由 DBA/migrator 安全 provision，API 与迁移任务使用同一 Secret Manager 密钥，`anari_app` 无权读取 keyring；migration 140 验证 API 对 sourceSystem/OIDC azp 绑定签发的付款来源 HMAC，142 执行前 migrator 会锁定并复核 keyring，再锁定 D-07 决策/事件表，重算历史 SHA-256 链并校验事件角色、请求快照和最终状态，校验失败即阻止补签；历史事件标记为 `MIGRATION_BACKFILL_V1`，新 API 事件标记为 `API_HMAC_V1`，采用不同 HMAC 协议域；数据库新 INSERT 只接受 `API_HMAC_V1`，迁移来源只可由锁定的 migrator UPDATE 写入；禁止在切换窗口轮换 key，也禁止绕过 migrator 手工应用 142；D-07 事件写接口需排空旧版未签名 API，确认新版本已全量接管后再恢复写入;
- [ ] 股权登记 Vault sidecar 在生产只读挂载下完成真实文件验收：实际字节 SHA-256、大小限制、租户/行权路径隔离、对象版本指纹均符合预期；不能以 CI 临时文件代替生产验收;
- [ ] 启用付费 OPTION 行权前，真实银行流水/收款 Provider 已按 `sourceSystem` 绑定独立 OIDC `azp`，并完成银行流水、VALID/POSTED FinancialFact 与 migration 136 平衡 GL journal 的逐笔对账；未完成时不得配置为可用来源或打开 Settlement GO;
- [ ] 注意：当前 `ANARI_BAOXIAO` Finance connector 是报销/费用事实来源，输出 `qualityStatus=UNVERIFIED`，不是银行到账证明；不能仅通过将它加入 `EQUITY_PAYMENT_SOURCE_CLIENT_IDS_JSON` 来启用行权付款;
- [ ] 审计耐久性配置就绪(`GET /audit-events/durability`,WORM/镜像/TSA);
- [ ] 备份计划与恢复演练完成(见 backup-restore.md);
- [ ] 网关限流、TLS、安全头(产品已内置 CSP/nosniff/frame denial);
- [ ] 告警接通,`/metrics` 被采集;
- [ ] 法务门禁材料(民主程序、告知签收、DPIA)按 PRD LG-01..10 落档。

> 股权行权的 135–140 迁移是证据链升级，不是单纯 schema 扩列：135 拒绝无法证明的历史 SETTLED/非 OPTION 行权；136 固化付款事实与平衡 GL journal 的关系；137 将旧的调用方自报摘要证据标为不可结算；138 以受保护 keyring 和数据库 HMAC trigger 约束交付证据直写；139 将 Vault artifactRef 绑定租户和具体行权；140 对已验证 OIDC sourceSystem/azp 的付款来源声明执行数据库 HMAC 验证；141 将 D-07 决策版本、审批人、事件载荷和前序哈希绑定，并要求每次决策写入在同一事务提交对应事件；142 为每条 D-07 事件增加数据库 HMAC 验证，复用 migration 138 的 DBA keyring 并采用独立协议域，阻止 app-role 直接伪造审批事件。不要通过关闭 trigger、手工补 keyring 或伪造 VALID/POSTED 来源绕过任何门禁。
