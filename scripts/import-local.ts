/**
 * 从本地 Anari 系统拉取数据并投影到 N-Perform。
 *
 * 安全约定：默认只读预演；只有显式传入 --apply 才会写入 N-Perform。
 * 对每个 target 先拉取并验证完整分页，再执行该 target 的写入计划，避免
 * 因后续页读取失败而留下“看似完整”的半批次导入。
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  LOCAL_PROVIDERS,
  type CanonicalWrite,
  type LocalProvider,
  type PaginationMode,
  type PullTarget,
} from "../packages/connectors/src/providers/index.js";

export interface ImportArgs {
  provider: string;
  apply: boolean;
  help: boolean;
  maxPages: number;
}

export interface TargetPullResult {
  pagesFetched: number;
  recordsFetched: number;
  recordsWithoutWrites: number;
  writesPlanned: number;
  duplicateWrites: number;
  writes: CanonicalWrite[];
  complete: boolean;
  truncated: boolean;
}

export interface ApplyResult {
  written: number;
  failed: number;
  errors: string[];
}

export function parseArgs(argv: string[]): ImportArgs {
  const args: ImportArgs = {
    provider: "",
    apply: false,
    help: false,
    maxPages: 100,
  };
  let dryRunFlag = false;

  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--provider") {
      args.provider = argv[++i] ?? "";
    } else if (value === "--apply") {
      args.apply = true;
    } else if (value === "--dry-run") {
      // Backward-compatible explicit spelling; read-only is already the default.
      dryRunFlag = true;
    } else if (value === "--max-pages") {
      const raw = argv[++i];
      if (raw === undefined) throw new Error("--max-pages requires a value");
      args.maxPages = Number(raw);
    } else if (value === "--help" || value === "-h") {
      args.help = true;
    } else {
      throw new Error(`unknown argument: ${value}`);
    }
  }

  if (args.apply && dryRunFlag) {
    throw new Error("--apply and --dry-run cannot be used together");
  }
  if (!args.help && !args.provider) {
    throw new Error("--provider is required");
  }
  if (!Number.isSafeInteger(args.maxPages) || args.maxPages <= 0) {
    throw new Error("--max-pages must be a positive integer");
  }
  return args;
}

export function nextCursor(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const meta = body.meta;
  if (isRecord(meta)) {
    const pagination = meta.pagination;
    if (isRecord(pagination)) {
      const value = pagination.next_cursor ?? pagination.nextCursor;
      if (typeof value === "string" && value.length > 0) return value;
    }
    const value = meta.next_cursor ?? meta.nextCursor;
    if (typeof value === "string" && value.length > 0) return value;
  }
  const value = body.next_cursor ?? body.nextCursor;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function paginationMode(target: PullTarget): PaginationMode {
  if (target.paginationMode) return target.paginationMode;
  if (target.cursorParam) return "cursor";
  if (!target.pageParam) return "none";
  const param = target.pageParam.toLowerCase();
  if (param === "offset" || param === "skip") return "offset";
  return "page";
}

function initialPageValue(target: PullTarget, mode: PaginationMode): number {
  if (target.pageStart !== undefined) return target.pageStart;
  if (mode === "offset") return 0;
  if (mode === "page") {
    return target.pageParam?.toLowerCase().endsWith("index") ? 0 : 1;
  }
  return 0;
}

function providerUrl(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error("provider URL must use http or https");
  }
  if (base.username || base.password) {
    throw new Error("provider URL must not embed credentials");
  }
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error(`provider path must be an absolute API path: ${path}`);
  }
  return new URL(path, base);
}

/**
 * Pull and normalize a complete target before returning its write plan.
 * No destination API calls occur here.
 */
export async function pullTarget(input: {
  baseUrl: string;
  target: PullTarget;
  headers: Record<string, string>;
  maxPages: number;
  fetchImpl?: typeof fetch;
}): Promise<TargetPullResult> {
  const { target } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  const mode = paginationMode(target);
  if (mode === "cursor" && !target.cursorParam) {
    throw new Error(`${target.path}: cursor pagination requires cursorParam`);
  }
  if ((mode === "page" || mode === "offset") && !target.pageParam) {
    throw new Error(`${target.path}: ${mode} pagination requires pageParam`);
  }

  const pageSize = target.pageSize ?? 50;
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) {
    throw new Error(`${target.path}: pageSize must be a positive integer`);
  }

  let pageValue = initialPageValue(target, mode);
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  const seenWrites = new Set<string>();
  const writes: CanonicalWrite[] = [];
  let pagesFetched = 0;
  let recordsFetched = 0;
  let recordsWithoutWrites = 0;
  let duplicateWrites = 0;
  let complete = true;
  let truncated = false;

  for (let pageIndex = 0; pageIndex < input.maxPages; pageIndex += 1) {
    const url = providerUrl(input.baseUrl, target.path);
    for (const [key, value] of Object.entries(target.query ?? {})) {
      url.searchParams.set(key, value);
    }
    if (target.limitParam) {
      url.searchParams.set(target.limitParam, String(pageSize));
    }
    if (mode === "cursor" && cursor) {
      url.searchParams.set(target.cursorParam!, cursor);
    } else if (mode === "page" || mode === "offset") {
      url.searchParams.set(target.pageParam!, String(pageValue));
    }

    const response = await fetchImpl(url, {
      method: "GET",
      headers: input.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`GET ${url.pathname} returned HTTP ${response.status}; redirects are not followed for source credentials`);
    }
    if (!response.ok) {
      throw new Error(`GET ${url.pathname} failed with HTTP ${response.status}`);
    }

    const body: unknown = await response.json();
    const records = target.extract(body);
    pagesFetched += 1;
    recordsFetched += records.length;

    for (const record of records) {
      const normalized = target.normalize(record);
      const candidates = Array.isArray(normalized) ? normalized : [normalized];
      let validWritesForRecord = 0;
      for (const write of candidates) {
        if (!write || !write.path || !write.externalId) continue;
        validWritesForRecord += 1;
        const key = `${write.path}\u001f${write.externalId}`;
        if (seenWrites.has(key)) {
          duplicateWrites += 1;
          continue;
        }
        seenWrites.add(key);
        writes.push(write);
      }
      if (validWritesForRecord === 0) recordsWithoutWrites += 1;
    }

    const authoritativeHasMore = target.hasMore?.(body, records, {
      mode,
      value: mode === "page" || mode === "offset" ? pageValue : undefined,
      pageIndex,
      pageSize,
    });
    const sourceNextCursor = mode === "cursor" ? nextCursor(body) : undefined;
    if (
      mode === "cursor" &&
      authoritativeHasMore === false &&
      sourceNextCursor !== undefined
    ) {
      throw new Error(`${target.path}: source returned next_cursor while has_more=false`);
    }
    const hasMore =
      mode === "cursor"
        ? authoritativeHasMore ?? sourceNextCursor !== undefined
        : authoritativeHasMore ??
          (mode === "none"
            ? target.pageSize !== undefined && records.length >= pageSize
            : records.length >= pageSize);

    if (!hasMore) break;

    // Advancing offset/page by the configured page size after a short response
    // would skip a gap. If the source claims another page but returned fewer
    // records than requested, the source view is inconsistent (often concurrent
    // mutation or a broken pagination contract); never label it complete.
    if (
      (mode === "page" || mode === "offset") &&
      records.length < pageSize
    ) {
      complete = false;
      truncated = true;
      break;
    }

    if (mode === "none") {
      // The endpoint has no continuation mechanism. A full capped response is
      // ambiguous and must never be presented as a complete import.
      complete = false;
      truncated = true;
      break;
    }

    if (mode === "cursor") {
      const next = sourceNextCursor;
      if (!next) {
        complete = false;
        truncated = true;
        break;
      }
      if (seenCursors.has(next) || next === cursor) {
        throw new Error(`${target.path}: source repeated a pagination cursor`);
      }
      seenCursors.add(next);
      cursor = next;
      if (pageIndex === input.maxPages - 1) {
        complete = false;
        truncated = true;
        break;
      }
      continue;
    }

    const nextPageValue =
      mode === "offset" ? pageValue + pageSize : pageValue + 1;
    if (
      mode === "offset" &&
      target.maxOffset !== undefined &&
      nextPageValue > target.maxOffset
    ) {
      complete = false;
      truncated = true;
      break;
    }
    pageValue = nextPageValue;

    if (pageIndex === input.maxPages - 1) {
      complete = false;
      truncated = true;
    }
  }

  return {
    pagesFetched,
    recordsFetched,
    recordsWithoutWrites,
    writesPlanned: writes.length,
    duplicateWrites,
    writes,
    complete,
    truncated,
  };
}

/** Apply a previously fetched plan. Read-only mode performs zero destination calls. */
export async function applyWrites(input: {
  writes: CanonicalWrite[];
  apply: boolean;
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
}): Promise<ApplyResult> {
  if (!input.apply) {
    return { written: 0, failed: 0, errors: [] };
  }
  if (!input.baseUrl) throw new Error("N_PERFORM_BASE_URL is required with --apply");
  if (!input.token) throw new Error("N_PERFORM_TOKEN is required with --apply");

  const fetchImpl = input.fetchImpl ?? fetch;
  const result: ApplyResult = { written: 0, failed: 0, errors: [] };
  for (const write of input.writes) {
    try {
      const url = providerUrl(input.baseUrl, write.path);
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${input.token}`,
        },
        body: JSON.stringify(write.body),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error(`HTTP ${response.status}; redirects are not followed for destination credentials`);
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      result.written += 1;
    } catch (error) {
      result.failed += 1;
      result.errors.push(
        `${write.path} ${write.externalId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      // A later write may depend on this parent object (account -> quote ->
      // contract -> order). Stop rather than creating a partial child graph.
      break;
    }
  }
  return result;
}

export async function applyPreparedTargets(input: {
  targets: Array<{ writes: CanonicalWrite[] }>;
  apply: boolean;
  baseUrl?: string;
  token?: string;
  fetchImpl?: typeof fetch;
}): Promise<ApplyResult> {
  const total: ApplyResult = { written: 0, failed: 0, errors: [] };
  if (!input.apply) return total;

  for (const target of input.targets) {
    const result = await applyWrites({
      writes: target.writes,
      apply: true,
      baseUrl: input.baseUrl,
      token: input.token,
      fetchImpl: input.fetchImpl,
    });
    total.written += result.written;
    total.failed += result.failed;
    total.errors.push(...result.errors);
    // A failed parent target invalidates later dependent target plans.
    if (result.failed > 0) break;
  }
  return total;
}

export function requireEnv(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`missing env ${name}`);
  // Opaque credentials must be preserved verbatim after surrounding whitespace
  // is removed. A trailing slash may be part of a token or signed cookie.
  return value;
}

export function buildSourceAuthHeaders(
  provider: LocalProvider,
  credential: string,
): Record<string, string> {
  const value = credential.trim();
  if (!value) throw new Error(`missing credential for ${provider.code}`);
  provider.validateCredential?.(value);
  return {
    Accept: "application/json",
    ...(provider.buildAuthHeaders
      ? provider.buildAuthHeaders(value)
      : { Authorization: `Bearer ${value}` }),
  };
}

function printUsage(): void {
  console.log(
    "usage: import-local.ts --provider <code> [--apply] [--max-pages N]\n" +
      "default: read-only plan (no N-Perform writes)\n" +
      "--apply: explicitly write the complete target plan to N-Perform\n" +
      "--dry-run: accepted as an explicit read-only alias\n" +
      `providers: ${Object.keys(LOCAL_PROVIDERS).join(", ")}`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const provider = LOCAL_PROVIDERS[args.provider];
  if (!provider) {
    throw new Error(
      `unknown provider ${args.provider}; known: ${Object.keys(LOCAL_PROVIDERS).join(", ")}`,
    );
  }

  const baseUrl = requireEnv(provider.baseUrlEnv);
  const sourceCredential = requireEnv(provider.tokenEnv);
  const sourceHeaders = buildSourceAuthHeaders(provider, sourceCredential);
  const destinationBaseUrl = args.apply
    ? requireEnv("N_PERFORM_BASE_URL")
    : process.env.N_PERFORM_BASE_URL?.trim();
  const destinationToken = args.apply ? requireEnv("N_PERFORM_TOKEN") : undefined;

  let totalFetched = 0;
  let totalPlanned = 0;
  let totalWritten = 0;
  let totalFailed = 0;
  let blockedTargets = 0;
  const prepared: Array<{
    target: PullTarget;
    plan?: TargetPullResult;
    error?: string;
  }> = [];

  console.log(
    `mode=${args.apply ? "APPLY" : "READ_ONLY"} provider=${provider.code} maxPages=${args.maxPages}`,
  );

  // Prepare every target before sending any write. A failure or incomplete page
  // in one target blocks the provider's whole apply, avoiding partial parent/
  // child imports such as accounts without their quotes or orders.
  for (const target of provider.targets) {
    try {
      const plan = await pullTarget({
        baseUrl,
        target,
        headers: sourceHeaders,
        maxPages: args.maxPages,
      });
      totalFetched += plan.recordsFetched;
      totalPlanned += plan.writesPlanned;
      if (!plan.complete) blockedTargets += 1;
      prepared.push({ target, plan });
    } catch (error) {
      blockedTargets += 1;
      prepared.push({
        target,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const item of prepared) {
    if (item.error) {
      console.error(`[${provider.code}] ${item.target.path}: FAILED — ${item.error}`);
      continue;
    }
    const plan = item.plan!;
    console.log(
      `[${provider.code}] ${item.target.path}: pages=${plan.pagesFetched} fetched=${plan.recordsFetched} planned=${plan.writesPlanned} skippedRecords=${plan.recordsWithoutWrites} duplicateWrites=${plan.duplicateWrites} complete=${plan.complete} truncated=${plan.truncated}`,
    );
  }

  if (args.apply && blockedTargets > 0) {
    console.error(
      `[${provider.code}] APPLY BLOCKED — ${blockedTargets} target(s) failed or have incomplete pagination; no destination writes issued`,
    );
  } else {
    const applied = await applyPreparedTargets({
      targets: prepared.flatMap((item) => item.plan ? [{ writes: item.plan.writes }] : []),
      apply: args.apply,
      baseUrl: destinationBaseUrl,
      token: destinationToken,
    });
    totalWritten += applied.written;
    totalFailed += applied.failed;
    for (const error of applied.errors.slice(0, 20)) {
      console.error(`- ${error}`);
    }
  }

  console.log(
    `SUMMARY mode=${args.apply ? "APPLY" : "READ_ONLY"} fetched=${totalFetched} planned=${totalPlanned} written=${totalWritten} failed=${totalFailed} blockedTargets=${blockedTargets}`,
  );
  if (blockedTargets > 0 || totalFailed > 0) process.exitCode = 1;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  return Boolean(entry && pathToFileURL(resolve(entry)).href === import.meta.url);
}

if (isDirectExecution()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
