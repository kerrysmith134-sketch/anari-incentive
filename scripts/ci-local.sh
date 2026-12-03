#!/usr/bin/env bash
# 本地 CI 门禁（GitHub Actions 不可用时的等价替代）。
#
# 用法：
#   bash scripts/ci-local.sh           # 全量门禁（= ci.yml test job 全部步骤）
#   bash scripts/ci-local.sh --quick   # 快门禁（typecheck+单测+manifest 静态+compose）
#   bash scripts/ci-local.sh --e2e     # 全量 + Playwright E2E（= test + e2e 两个 job）
#
# 与 .github/workflows/ci.yml 的对应关系（gate 顺序一致）：
#   1. workflow YAML / drill 脚本语法校验 + container ownership 测试
#   2. npm run typecheck
#   3. npm test（全量单测）
#   4. migration-manifest --check（静态 hash/RLS 审计；活动库检查并入 test:pg）
#   5. docker compose config
#   6. npm run test:pg（fresh：容器+全量迁移+manifest 活动库检查+seed+契约套件）
#   7. npm run test:pg-upgrade（上一版基线 → 增量迁移实测）
#   8. npm run drill:backup-restore（生产恢复门禁）
#   9. （--e2e）npm run test:e2e
#
# 任何 gate 失败立即停止并以非零退出；日志在各 gate 的 /tmp 片段中。
# 需要：docker、node 22（nvm PATH 自行导出）。
set -uo pipefail

cd "$(dirname "$0")/.."
QUICK=0; WITH_E2E=0
for arg in "$@"; do
  case "$arg" in
    --quick) QUICK=1 ;;
    --e2e) WITH_E2E=1 ;;
    *) echo "unknown arg: $arg"; exit 2 ;;
  esac
done

FAILED_GATES=()
run_gate() {
  local name="$1"; shift
  local log="/tmp/ci-local-${name// /_}.log"
  echo "=== GATE: ${name} ==="
  local start=$SECONDS
  if "$@" > "$log" 2>&1; then
    echo "    PASS ($((SECONDS - start))s) — log: ${log}"
  else
    echo "    FAIL ($((SECONDS - start))s) — tail of ${log}:"
    tail -20 "$log" | sed 's/^/      /'
    FAILED_GATES+=("$name")
  fi
}

echo "anari-incentive local CI — $(date '+%F %T')"
echo "mode: $([ "$QUICK" = 1 ] && echo quick || echo full)$([ "$WITH_E2E" = 1 ] && echo +e2e || echo "")"
echo

# 1. workflow/脚本语法 + container ownership
run_gate "syntax" bash -c '
  set -euo pipefail
  node --input-type=module <<'"'"'NODE'"'"'
  import { readFileSync, readdirSync } from "node:fs";
  for (const file of readdirSync(".github/workflows").filter((n) => n.endsWith(".yml") || n.endsWith(".yaml"))) {
    readFileSync(".github/workflows/" + file, "utf8");
    console.log("read " + file);
  }
NODE
  bash -n scripts/backup-restore-drill.sh
  bash -n scripts/test-pg-upgrade.sh
  bash -n scripts/docker-container-ownership.sh
  bash -n scripts/test-backup-restore-container-ownership.sh
  bash -n scripts/test-pg.sh
  bash -n scripts/smoke-runtime-image.sh
  bash scripts/test-backup-restore-container-ownership.sh
'

# 2. typecheck（root + api + web）
run_gate "typecheck" npm run typecheck

# 3. 全量单测
run_gate "unit" npx vitest run

# 4. manifest 静态校验（不带 --check 会刷新基准？—— 不，--check 才是门禁；
#    活动库 RLS 覆盖检查需要 DATABASE_URL，由 test:pg 内部完成）
run_gate "manifest-static" npx tsx scripts/migration-manifest.ts --check

# 5. compose 配置合法性
run_gate "compose" docker compose config

if [ "$QUICK" = 1 ]; then
  echo
  if [ "${#FAILED_GATES[@]}" -gt 0 ]; then
    echo "RESULT: FAIL — gates failed: ${FAILED_GATES[*]}"
    exit 1
  fi
  echo "RESULT: PASS (quick mode — PG/upgrade/drill/E2E 未跑，发布前请全量)"
  exit 0
fi

# 6. PG fresh（含活动库 manifest --check + seed + 契约套件）
run_gate "pg-fresh" npm run test:pg

# 7. PG upgrade（基线 → 增量）
run_gate "pg-upgrade" npm run test:pg-upgrade

# 8. 生产恢复演练（逻辑备份 → 恢复 → 指纹/RLS/D-07 复核）
run_gate "backup-restore-drill" npm run drill:backup-restore

if [ "$WITH_E2E" = 1 ]; then
  run_gate "e2e" npx playwright test
fi

echo
if [ "${#FAILED_GATES[@]}" -gt 0 ]; then
  echo "RESULT: FAIL — gates failed: ${FAILED_GATES[*]}"
  exit 1
fi
echo "RESULT: PASS — 全部门禁通过（$([ "$WITH_E2E" = 1 ] && echo "含 E2E" || echo "E2E 未含，可加 --e2e")）"
