# Financial Core Hardening — Phase 1

**Branch:** `feature/public-home-auth`  
**Status:** code changes committed; automated execution results not yet verified.

## Changes in this phase

- Transaction amounts must be positive safe integers in minor currency units.
- A source wallet must exist, be active, match the transaction currency, and belong to the authenticated user or the explicitly supplied organization.
- Idempotency keys are scoped by user and reused keys are rejected when the transaction's financial payload differs.
- A transaction must be `PENDING` before the generic execution engine can settle it.
- Generic execution is restricted to `INTERNAL` USD transactions. External provider transactions cannot be marked successful by the generic engine.
- Pending funds and the wallet balance are checked before settlement.
- The balanced ledger batch is posted before the in-memory wallet balance is changed.
- Internal wallet debits and credits no longer overwrite the provider-reported balance with the internal accounting balance.
- Seed wallets now start with a zero provider amount and `NOT_SYNCED` status; the UI displays a provider amount only when its status is explicitly `VERIFIED`.
- Business treasury, team and reconciliation views are hidden unless the authenticated account has a business wallet; the admin workspace checks the authenticated role.
- Dashboard history, spending categories and provider reconciliation metrics now show unavailable states instead of fabricated sample amounts when no persisted data exists.
- Personal dashboard sample history, fake card activation, fabricated contacts and unverified spending/reconciliation KPIs were removed or labelled unavailable; the business dashboard now hides demo treasury values when no authorized business wallet exists.
- The simulated PayPal order endpoint is disabled; it no longer returns a fake checkout URL as if a provider order had been created.
- The transfer API creates a reservation before returning a draft and rejects provider values other than `INTERNAL`.
- PayPal capture is temporarily disabled because the prototype does not yet persist PayPal order ownership or implement an atomic, idempotent capture-to-ledger workflow.
- Malformed percent-encoded session cookies are rejected safely.
- Email verification code consumption and account verification now occur in one SQLite transaction, preventing two concurrent requests from consuming the same code; failed-attempt increments are conditional and concurrency-safe.
- Ledger posting validates positive safe-integer minor units, account/currency consistency, safe aggregate/account balances, and duplicate transaction IDs before appending a batch.
- Wallet reservation/debit/credit methods reject fractional or unsafe minor units, frozen-wallet debits, missing reservations, over-release and balance overflow.
- Optional destination wallets are validated for existence, active state, matching currency and user/organization ownership before settlement; their credit capacity is preflighted before the ledger batch.
- Transfer fee postings now reduce customer deposit liability, reduce cash by the sent amount, and credit platform fee revenue using normal accounting directions.
- Cancellation is restricted to CREATED/PENDING; refund reversals restore the full originally reserved amount, including the reversed fee.
- Currency exchange settlement is disabled because the former endpoint changed wallet balances and marked transactions SUCCEEDED without a balanced ledger batch or atomic reservation.
- Transaction safety regression tests now cover successful pending settlement, cross-tenant wallet rejection, external-provider settlement rejection, insufficient-funds reservation rejection, idempotency payload conflicts, and separation of internal/provider balances.
- Authentication concurrency tests now cover one-time verification-code consumption and the five-attempt ceiling under concurrent invalid requests.

- Generic internal settlement now requires an owned destination wallet; an external beneficiary cannot be treated as paid by posting a local cash-disbursement entry.
- In-memory refund execution now fails closed because the current engine cannot atomically reverse every affected wallet projection; no one-sided source-wallet credit is allowed.
- Source and destination organization wallets are rechecked against an active organization and an explicit `ALL` or `TRANSACT` membership permission at draft, reservation and settlement boundaries.

## Important limitations

This is a containment and hardening phase, **not** the SQLite financial-core migration.

- Wallets, ledger entries, transactions, organizations, and idempotency records are still in-memory and are lost on process restart.
- The current ledger chart and settlement mapping support only the USD internal-transfer path. EUR/CDF internal settlement is deliberately rejected until currency-specific accounts and balanced postings are implemented. Exchange quotes remain demonstrative; exchange settlement is disabled.
- Shwary collection remains an accepted request only. Its callback is not cryptographically verified and cannot settle or credit funds.
- Shwary payouts and merchant-balance reads remain blocked pending official endpoint and payload specifications.
- PayPal OAuth, verified capture persistence, webhook verification, and reconciliation remain incomplete.
- The existing demo seed data is not a production customer balance.
- No claim of production readiness, CI success, or real-provider payment testing is made.

## Required next phase

1. Run lint, the full test suite, and production build in a Node.js 22.14+ environment.
2. Resolve every observed failure before extending the financial migration.
3. Introduce a dedicated SQLite financial database with schema migrations and foreign-key constraints.
4. Persist tenants, wallets, transactions, idempotency records, ledger batches, and immutable ledger entries.
5. Use SQLite transactions for reservation, ledger posting, and wallet projection updates; add concurrent-request tests.
6. Add verified provider-event storage and reconciliation before enabling any external settlement.



## Regression guard restored on 21 November 2026

- Generic internal drafts require a destination wallet before creation.
- The generic `markPending` path rejects external-provider transactions before any reservation.
- Both source and destination wallet status, currency and tenant access are rechecked at reservation time.
- External provider drafts remain in `CREATED` until their provider-specific verified workflow is implemented; they cannot reserve funds through the generic engine.


The `POST /transfers/draft` API now requires an explicit destination wallet ID and rejects external beneficiary account strings. The generic transfer endpoint is strictly wallet-to-wallet; provider payouts remain disabled until a verified provider workflow is implemented.


## Provider boundary and persistent-ledger guard hardening — 26 November 2026

- The PayPal adapter no longer supplies placeholder credentials, synthetic order IDs, fake capture success or a permissive placeholder webhook verifier. Order creation and capture fail closed; webhook verification always returns `isValid: false` until real cryptographic verification and reconciliation are implemented.
- PayPal API routes remain disabled with HTTP 503 responses.
- Shwary collection HTTP 2xx remains only `PENDING_PROVIDER_CONFIRMATION`; the response body is not treated as settlement evidence and does not mutate a wallet.
- Shwary B2C payout, merchant-balance retrieval and reuse of collected funds remain disabled because the required official endpoint/permission contracts are not verified.
- SQLite schema v5 revalidates tenant membership and wallet ownership at PENDING/PROCESSING transitions, requires reservations to start ACTIVE, matches ledger-batch currency to transaction currency, and restricts wallet-linked ledger entries to the transaction tenant.
- SQLite schema v6 permits a wallet-linked reversal after membership revocation only when each reversal line exactly mirrors an already-posted line of the same transaction; the complete inverse is still checked before posting. This preserves the REFUNDED correction path without restoring the revoked membership.
- Regression tests cover cross-tenant ledger entry rejection, reservation initial state, transaction/batch currency match, revocation races, exact post-revocation reversals, PayPal fail-closed behavior and Shwary HTTP 2xx non-settlement.

These changes harden database/provider boundaries but do not yet migrate the application transaction engine, reservation lifecycle or ledger posting from Maps to SQLite. The current branch head still requires an observed CI run before the latest commits can be called validated.

## Exact Shwary CDF collection amount boundary — 2 December 2026

The documented Shwary DRC collection adapter accepts whole CDF units only. The API now accepts a decimal **string** such as `"10"` or `"10.00"`, converts it directly to the adapter's integer minor-unit representation, and rejects JSON numbers, fractional CDF values, exponent notation, whitespace and unsafe integers. It no longer uses `Number()` plus `Math.round()`, which could silently change the requested collection amount.

This is an input-precision correction only. A successful HTTP response remains `PENDING_PROVIDER_CONFIRMATION`; it does not create a transaction posting, credit a wallet or mark a transaction `SUCCEEDED`. Signed callback verification and independent reconciliation are still required.
