/**
 * 本地系统（ERP/CRM/Commercial/Ticketing/HR/Finance/PingCode）接入契约。
 * 每个 provider 负责：实际 endpoint、分页、记录提取、映射到 N-Perform 已有写接口。
 * 不在这里发请求；CLI/runner 负责认证、分页和顺序写入。当前不自动重试 POST：
 * 写入失败会停止后续依赖记录，重跑前必须按来源键对账，避免非事务重放。
 */
export interface CanonicalWrite {
  /** N-Perform API path, e.g. /api/v1/commercial/import/opportunities */
  path: string;
  /** Exact JSON body accepted by that API. */
  body: Record<string, unknown>;
  /** Stable source record id for dedupe/logging. */
  externalId: string;
}

export type PaginationMode = "page" | "offset" | "cursor" | "none";

export interface PaginationContext {
  mode: PaginationMode;
  /** Current page number/page index/offset; omitted for cursor and none. */
  value?: number;
  pageIndex: number;
  pageSize: number;
}

export interface PullTarget {
  /** HTTP method, normally GET. */
  method: "GET";
  /** Path relative to the provider base URL. */
  path: string;
  /** Query params for paging, e.g. page/limit or cursor. */
  pageParam?: string;
  limitParam?: string;
  cursorParam?: string;
  /** Explicit protocol; omitted values are inferred conservatively from parameter names. */
  paginationMode?: PaginationMode;
  /** First page/page-index/offset. Defaults to 1 for page, 0 for page-index and offset. */
  pageStart?: number;
  /** Provider-enforced maximum offset. Reaching it while hasMore=true marks the import incomplete. */
  maxOffset?: number;
  /** Extra fixed query params (e.g. status=accepted). */
  query?: Record<string, string>;
  /** Default page size. */
  pageSize?: number;
  /** Optional authoritative continuation flag from the source response. */
  hasMore?: (
    json: unknown,
    records: unknown[],
    context: PaginationContext,
  ) => boolean | undefined;
  /** Extract records from a response body. Malformed envelopes must throw, not return []. */
  extract(json: unknown): unknown[];
  /** Map one provider record to one or more N-Perform writes. */
  normalize(record: unknown): CanonicalWrite | CanonicalWrite[];
}

export interface LocalProvider {
  code: string;
  sourceSystem: string;
  /** Env var for base URL, e.g. ANARI_ERP_BASE_URL. */
  baseUrlEnv: string;
  /** Env var holding the provider credential (bearer token, API key or session-cookie value). */
  tokenEnv: string;
  /** Optional local claim/format guard; the source server remains authoritative for signature and access checks. */
  validateCredential?: (credential: string) => void;
  /** Provider-specific source authentication. Defaults to Authorization: Bearer <credential>. */
  buildAuthHeaders?: (credential: string) => Record<string, string>;
  targets: PullTarget[];
}
