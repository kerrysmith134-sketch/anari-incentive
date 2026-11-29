import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCsv } from "@anari/connectors";
import {
  compareShadowSettlement,
  type ShadowSettlementLine,
} from "@anari/ledger";

/**
 * Shadow settlement: compare the engine settlement with an independent
 * finance export. Run it in parallel with finance before go-live; a non-zero
 * exit means at least one person/currency differs or is missing.
 *
 * Usage:
 *   npm run shadow:settle -- --engine <json> --finance <csv> [--tolerance 0.01]
 */
const root = process.cwd();
const args = process.argv.slice(2);
function arg(name: string, fallback: string): string {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? (args[index + 1] as string) : fallback;
}

const enginePath = arg(
  "engine",
  join(root, "fixtures", "reconciliation", "shadow-engine-001.json"),
);
const financePath = arg(
  "finance",
  join(root, "fixtures", "reconciliation", "shadow-finance-001.csv"),
);
const tolerance = arg("tolerance", "0");

function keyColumn(header: string[]): string {
  const candidates = [
    "person_key",
    "personkey",
    "person_id",
    "personid",
    "employee_code",
    "employeecode",
  ];
  const found = header.find((column) =>
    candidates.includes(column.trim().toLowerCase()),
  );
  if (!found) {
    throw new Error(
      `finance CSV needs a person key column (${candidates.join("/")}); got ${header.join(",")}`,
    );
  }
  return found;
}

const engineRaw = JSON.parse(readFileSync(enginePath, "utf8")) as
  | ShadowSettlementLine[]
  | { lines: ShadowSettlementLine[] };
const engineLines = Array.isArray(engineRaw) ? engineRaw : engineRaw.lines;
if (!Array.isArray(engineLines)) {
  throw new Error("engine file must be an array or { lines: [...] }");
}

const rows = parseCsv(readFileSync(financePath, "utf8").trim());
const header = rows[0] ?? [];
const normalizedHeader = header.map((column) => column.trim().toLowerCase());
if (normalizedHeader.length === 0 || normalizedHeader.every((column) => !column)) {
  throw new Error("finance CSV is missing its header row");
}
const duplicateHeaders = normalizedHeader.filter(
  (column, index) => column && normalizedHeader.indexOf(column) !== index,
);
if (duplicateHeaders.length > 0) {
  throw new Error(`finance CSV has duplicate header(s): ${[...new Set(duplicateHeaders)].join(", ")}`);
}
const personColumn = keyColumn(normalizedHeader);
const personIndex = normalizedHeader.indexOf(personColumn);
const amountIndex = normalizedHeader.indexOf("amount");
const currencyIndex = normalizedHeader.indexOf("currency");
if (amountIndex < 0 || currencyIndex < 0) {
  throw new Error("finance CSV needs amount and currency columns");
}

/** 2026-11-21 审计：多法人/多期间/多订单不得在 person+currency 层净额抵消。 */
const DIMENSION_COLUMNS: Array<[keyof ShadowSettlementLine, string[]]> = [
  ["legalEntity", ["legal_entity", "legalentity", "legal_entity_id"]],
  ["accountingPeriod", ["accounting_period", "accountingperiod", "period"]],
  ["orderId", ["order_id", "orderid"]],
  ["contractRef", ["contract_ref", "contractref"]],
  ["payoutBatch", ["payout_batch", "payoutbatch", "batch_id"]],
  ["incentiveType", ["incentive_type", "incentivetype"]],
];
function optionalIndex(candidates: string[]): number {
  const index = normalizedHeader.findIndex((column) =>
    candidates.includes(column),
  );
  return index >= 0 ? index : -1;
}
const dimensionIndexes = DIMENSION_COLUMNS.map(([field, candidates]) => ({
  field,
  index: optionalIndex(candidates),
})).filter((entry) => entry.index >= 0);

const financeLines: ShadowSettlementLine[] = rows.slice(1).flatMap((row, rowIndex) => {
  if (row.every((cell) => !cell.trim())) return [];
  if (row.length !== header.length) {
    throw new Error(`finance CSV record ${rowIndex + 2} has ${row.length} field(s); expected ${header.length}`);
  }
  const line: ShadowSettlementLine = {
    personKey: (row[personIndex] ?? "").trim(),
    amount: (row[amountIndex] ?? "").trim(),
    currency: (row[currencyIndex] ?? "").trim().toUpperCase(),
  };
  for (const { field, index } of dimensionIndexes) {
    const value = (row[index] ?? "").trim();
    if (value) {
      (line as unknown as Record<string, string>)[field] = value;
    }
  }
  return [line];
});

const report = compareShadowSettlement(engineLines, financeLines, {
  tolerance,
});
console.log(JSON.stringify(report, null, 2));
if (!report.withinTolerance) {
  console.error(
    `shadow settlement failed: ${report.counts.variances} variance(s), ` +
      `${report.counts.missingInFinance} missing in finance, ` +
      `${report.counts.missingInEngine} missing in engine`,
  );
  process.exitCode = 1;
}
