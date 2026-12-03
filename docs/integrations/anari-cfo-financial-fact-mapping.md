# Anari AI CFO → FinancialFact Mapping Contract v1

## 1. Purpose and non-negotiable rule

This contract governs how the first-party Anari AI CFO is consumed by Anari Incentive.

The initial integration posture is **raw-first, projection-by-explicit-accounting-rule**:

1. Fetch source records through the CFO read-only sync API.
2. Persist every source version to the append-only, encrypted Raw Source Ledger.
3. Use `RAW_SOURCE_ONLY` for resources that are not independently proven to be a recognized financial fact.
4. Project a `FinancialFact` only when the source carries enough authoritative accounting semantics to satisfy this contract and the target FinancialFact schema.
5. Never create a second target general-ledger journal for a transaction whose authoritative journal is already posted in the CFO.

A successful source sync means the source record was archived. It does **not** mean the record is recognized revenue, paid cash, a posted cost, or eligible for incentive calculation.

## 2. CFO resource disposition

All resources below start as `RAW_SOURCE_ONLY` unless Finance explicitly approves a more specific projection mapping and its tests.

| CFO resource | Initial target | Raw retention | Forbidden inference |
|---|---|---|---|
| Customers | `RAW_SOURCE_ONLY` | `PII` when personal/contact data is present | Customer creation is not revenue |
| Products | `RAW_SOURCE_ONLY` | `FINANCIAL` | List price or standard cost is not realized revenue/cost |
| Sales Orders | `RAW_SOURCE_ONLY` | `FINANCIAL` | Confirmed/accepted order is not recognized revenue |
| Receivables | `RAW_SOURCE_ONLY` | `FINANCIAL` | Open/paid status alone is not a recognition or payment event |
| Payables | `RAW_SOURCE_ONLY` | `FINANCIAL` | A payable is not an A/R invoice; target `documentType=INVOICE` means receivable invoice |
| Bank Transactions | `RAW_SOURCE_ONLY` | `FINANCIAL` | Imported/matched bank line is not an invoice payment without a stable allocation/match link |
| Business Events | `RAW_SOURCE_ONLY` | `FINANCIAL` | `accepted` is an inbox disposition, not a posted journal |
| Journal Headers + Lines | `RAW_SOURCE_ONLY` initially | `FINANCIAL` | Draft/approved/rejected/reversed journal is not a posted fact |
| Reconciliation Runs | `RAW_SOURCE_ONLY` | `FINANCIAL` | A control total or variance is not a transactional fact |
| Trial Balance / Financial Statements | `RAW_SOURCE_ONLY` | `FINANCIAL` | Aggregate balances must never be expanded into synthetic invoices, payments, revenue or cost facts |

Customer/product master data and financial transactions have different retention risks. The Raw Source Ledger currently accepts one retention class per record; select `PII` when the record contains personal/contact information and `FINANCIAL` for accounting/transaction records. Do not use `DEFAULT` for CFO source snapshots.

### 2.1 Source identity and resource namespace

The Raw Source Ledger unique key is:

`(tenantId, sourceSystem, externalRecordId, sourceVersion)`

It does not include `resourceId`. Therefore two CFO resources whose records can share the same ID must not use the same source identity namespace.

Use one stable sourceSystem per resource family, for example:
- `ANARI_CFO_CUSTOMERS`
- `ANARI_CFO_PRODUCTS`
- `ANARI_CFO_ORDERS`
- `ANARI_CFO_RECEIVABLES`
- `ANARI_CFO_PAYABLES`
- `ANARI_CFO_BANK_TRANSACTIONS`
- `ANARI_CFO_BUSINESS_EVENTS`
- `ANARI_CFO_JOURNALS`
- `ANARI_CFO_RECONCILIATION_RUNS`

Alternatively, make `externalRecordId` a stable resource-qualified key. Never assume IDs are globally unique across CFO tables.

## 3. When a FinancialFact may be projected

The current target FinancialFact contract supports the following fact types:

- `REVENUE`
- `COST`
- `GROSS_PROFIT`
- `REFUND`
- `ADJUSTMENT`

A `POSTED` FinancialFact requires, at minimum:

- explicit target `legalEntityId`;
- `accountingPeriod` in `YYYY-MM` form;
- a supported `instrumentType` (`INVOICE`, `CREDIT_NOTE`, `PAYMENT`, `COST`, `REFUND`);
- immutable `sourceVersion`;
- an exact `orderId` or `contractRef` link;
- a three-letter transaction currency and a valid amount;
- for cross-currency facts, the source-supported FX rate and functional amount required by the target validator.

Missing fields are not to be fabricated from customer name, amount, dates, invoice text or descriptions. A record that lacks required semantics remains in Raw Source Ledger or is quarantined; do not mark it `POSTED`.

### 3.1 Revenue

Revenue is eligible only from an authoritative posted accounting source and an approved account classification.

- A CFO Sales Order in `confirmed` or `accepted` state is not recognized revenue.
- A Receivable row, even if its status is `open` or `paid`, is not sufficient on its own.
- A Business Event in `accepted` state is not a posted journal.
- Prefer posted Journal Lines classified by Finance as revenue, linked to an exact order/contract identity and legal entity.
- Do not map a whole journal header amount to Revenue if the journal contains multiple lines, tax, discount, deferred revenue or non-revenue components.

### 3.2 Cost

Cost is eligible only from posted source accounting entries with Finance-approved account classification and exact business-object linkage.

- A Payable row is not automatically cost of sales; it may be inventory, prepaid expense, fixed asset, tax, intercompany or operating expense.
- A product master standard cost is not an incurred cost.
- Classify the relevant posted Journal Lines through a versioned CFO account-code → Incentive fact-type mapping. Do not classify by free-text account name alone.
- Only map to `COST` when the target meaning is unambiguous for the incentive calculation. COGS and general operating expense must not be conflated.

### 3.3 Gross profit

Do not copy gross margin, trial-balance totals, an income-statement subtotal, or an order-level calculated field into a `GROSS_PROFIT` fact without an approved calculation lineage.

The minimum safe derivation is a matched set of recognized Revenue and Cost facts for the same exact order/contract, legal entity, accounting period and currency/functional-currency basis. The calculation policy and inputs must be versioned and traceable.

### 3.4 Payments and refunds

A Bank Transaction becomes a candidate payment/refund only when an authoritative match/allocation links it to the exact receivable or source invoice and the accounting entry is posted.

- A bank import status of `imported` or `matched` is not a payment posting.
- A bank narrative or amount/date similarity is not an invoice match.
- A payment/refund fact must link to its invoice using the target's supported relation fields.
- Refund/reversal sign conventions and the original fact reference must be preserved; never overwrite a posted fact to express a refund.

### 3.5 Payables

The target subledger's `documentType=INVOICE` represents an A/R invoice. It must not be used to ingest CFO Payables as if they were receivables. AP invoice semantics need a distinct target model/contract before payables can be projected into the Incentive subledger.

## 4. Journal ownership and double-post prevention

CFO Journal Entries are the source of truth for the CFO general ledger.

The target Incentive subledger endpoints:
- `POST /api/v1/financial-invoices`
- `POST /api/v1/financial-payments`
- the reversal subledger endpoint

create FinancialFacts **and** create corresponding target GL journals.

Therefore:

- Do not call those subledger endpoints for a transaction whose journal has already been posted in CFO.
- If Finance approves a read-only FinancialFact mirror of a posted CFO journal, use the generic `POST /api/v1/financial-facts` projection route, not the invoice/payment subledger write endpoints. The generic route does not auto-create a journal.
- Do not mirror both a CFO Journal and its source invoice/payment through auto-posting subledger routes. That would create duplicate accounting entries.
- Preserve Journal Header and Journal Lines separately in the Raw Source Ledger. Never collapse multi-line entries to one synthetic transaction amount.
- Only `JournalEntry.status=posted` can be considered for posted fact projection. Draft, pending approval, approved, rejected and reversed states are not posted facts.

Before any journal-line projection, sync the CFO LedgerBook, AccountingPeriod, LegalEntity and Chart of Accounts references and approve a versioned mapping of account code/type/normal balance to Incentive fact semantics. Unknown or unmapped accounts fail closed.

## 5. Legal entity, period and currency mapping

The CFO and Incentive systems have independent legal-entity IDs. They must be linked through an explicit external identity mapping:

`(sourceSystem, CFO legalEntityId) -> Incentive legalEntityId`

Do not pass the CFO UUID directly as an Incentive UUID without verifying that the records are the same legal entity in the target tenant.

For each projected fact:
- derive `accountingPeriod` from the posted journal's AccountingPeriod, not from invoice date, due date or the day the connector fetched the record;
- retain original transaction currency and original amount;
- use a CFO-sourced FX rate, source and as-of time for functional conversion;
- never query a current market rate to reconstruct a historical posted FX amount;
- preserve reversals and period reopenings through explicit target references and approval controls.

If a Journal Line's account or dimensions do not provide an exact order/contract relation, the line may remain archived but is not eligible for a `POSTED` fact under the current target contract.

## 6. Versioning, raw retention and replay

- `sourceSystem` is a stable resource namespace (see §2.1).
- `externalRecordId` is a stable source-record identity.
- Use CFO `source_version` when it is an immutable source revision. Otherwise the connector's canonical payload hash is the version fallback.
- Normalize `sourceUpdatedAt` to UTC ISO-8601 with consistent precision. The target uses it to reject stale snapshots.
- `mappingVersion` is the version of the mapping semantics, not a source revision.
- Same source identity + same sourceVersion + different payload hash is a conflict and must be quarantined. Never overwrite the old raw record.
- A mapping change must be replayable from the stored raw payload; it must not silently rewrite the source snapshot.
- The Raw Source Ledger is append-only. `RAW_SOURCE_ONLY` mappings do not create Evidence, FinancialFact, or commercial objects. Mapping replay marks the raw row handled but does not project it to another domain.

`recordsCreated/recordsUpserted` count newly appended Raw Source Ledger records when the target is `RAW_SOURCE_ONLY`; re-fetching an existing version counts as `recordsDuplicate`. `recordsRawPersisted` counts append attempts.

The current raw-source identity does not include `resourceId`; resource-specific `sourceSystem` namespaces are mandatory when IDs may overlap.

## 7. Known gaps before any CFO FinancialFact projection

The following capabilities must be completed or explicitly ruled out before moving source rows from Raw-only into FinancialFact:

1. **FinancialFact parser/runner parity**: the generic sync runner currently maps only basic fact fields. It does not yet carry the full `documentType`, `documentId`, `relatedFactId`, `fxRate`, `functionalCurrency`, `functionalAmount`, `taxRate` and `taxAmount` fields of the advanced target contract.
2. **Exact invoice/order/contract linkage**: the current CFO Receivable/Payable and Bank Transaction records do not by themselves establish the complete target linkage required for POSTED facts.
3. **AP subledger semantics**: target FinancialFact `documentType=INVOICE` is receivable-specific; AP needs its own contract.
4. **Approved COA mapping**: CFO account codes, account types and normal balances need a Finance-owned, versioned mapping before Journal Lines can become Revenue/Cost facts.
5. **Quality promotion**: sync-created facts are currently `UNVERIFIED`; source ingestion is not a substitute for source attestation or reconciliation.
6. **Delete semantics**: the CFO sync API currently has no tombstone/change feed. Absence from a page is not deletion and must not reverse/delete a fact.
7. **Staging reconciliation**: counts, source totals, currency totals, journal line completeness and replay idempotency must be signed off on real staging data.

## 8. Production gate

A CFO mapping may move from `RAW_SOURCE_ONLY` to `FINANCIAL_FACT` only after all of the following are accepted:

- versioned source-to-target field map with exact entity/order/contract identity;
- Finance-approved recognition and account classification rules;
- open/closed/reopened period behavior verified;
- source/functional currency and FX treatment verified;
- journal ownership/double-post prevention demonstrated;
- replay, duplicate, stale-version and same-version-content-conflict tests pass;
- source counts and currency/amount totals reconcile against CFO reports;
- a human Finance owner approves the mapping version and effective date.

Until then, raw archive success must never be described as financial posting success.
