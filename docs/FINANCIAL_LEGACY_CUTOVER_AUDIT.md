# Financial legacy cutover audit

Date: 2026-12-13
Target branch: `feature/public-home-auth`
Audited HEAD: `40ebf543ba3a82a44e6c32213d13dede5043a869`

## Scope and safety

This document records a read-only architecture audit. No production financial behavior,
provider integration, migration, or authentication behavior was changed by this audit.
The `main` branch must not be modified or merged without explicit authorization.

## Confirmed current behavior

- `src/backend/financial/repository.ts` provides persistent SQLite wallet reads through
  `getWalletsByOwner(ownerType, ownerId, requesterUserId, walletType?)`.
- The repository enforces that personal wallet reads target the authenticated requester.
  Organization wallet reads require an active persistent membership.
- `src/backend/routes.ts` uses the persistent repository as the primary source for
  `GET /wallets`. It falls back to `WalletService.getWalletsByOwner` only when a
  personal-wallet query returns no persistent wallets. Business wallets do not use this
  fallback.
- `src/backend/db.ts` still seeds in-memory demo users, organizations, wallets,
  transactions, ledger entries, and idempotency data. The seeded wallet balances are
  marked simulated and must never be imported as real opening balances.
- `src/backend/wallets.ts` still implements legacy in-memory mutations:
  `reservePendingDebit`, `releasePendingDebit`, `applySettledDebit`, and
  `applySettledCredit`. They mutate `db.wallets` directly and do not post SQLite
  ledger batches.
- The persistent repository already exposes draft creation, internal transfer execution,
  cancellation, refund, requester-scoped transaction reads, and organization membership
  checks. Those methods should remain the authoritative path for internal financial
  mutations.

## Cutover constraints

1. Do not replace the legacy mutation methods until every call site and its business
   semantics have been mapped. A blind replacement could break demo-only UI behavior
   or change settlement ordering.
2. For real financial operations, the authoritative sequence must be a single SQLite
   transaction: authorize the requester and tenant, validate state and available funds,
   persist the transaction transition, append a balanced immutable ledger batch, and
   update projections/reservations under database constraints.
3. Provider settlement must remain separate from internal transfer posting. An HTTP 2xx
   response, LLM output, browser redirect, or unverified callback is not settlement
   evidence. Only an authenticated, signature-verified provider event or an independently
   verified provider lookup may authorize settlement, followed by idempotent
   reconciliation.
4. Keep provider-reported balances, internal ledger balances, estimates, and simulated
   demo balances explicitly distinguishable. Never turn a missing provider balance into
   a verified zero.
5. Preserve all transaction states: CREATED, PENDING, PROCESSING, SUCCEEDED, FAILED,
   CANCELLED, REFUNDED.
6. Preserve integer minor-unit amounts and currency-specific validation. Do not perform
   financial posting with floating-point conversion rates or JavaScript floating-point
   arithmetic.
7. Keep Shwary payouts and PayPal settlement disabled until official specifications,
   authentication, webhook verification, idempotency, and reconciliation contracts are
   independently established.

## Authentication and tenant observations

- `src/backend/auth/rate-limit.ts` is a bounded per-process fixed-window limiter backed
  by a `Map`. Its own documentation says it must be paired with shared edge rate
  limiting in production. It is not a distributed quota across multiple server
  instances.
- `src/backend/auth/middleware.ts` exempts the Shwary callback path from same-origin
  and session checks because the callback is currently documented as a no-op. That
  exemption must not be reused for a settlement handler; a future webhook must use
  provider authentication/signature verification and replay protection instead.
- `GET /wallets` currently obtains a runtime user projection before selecting the
  persistent wallet repository. The membership check for organization wallets is
  persistent, but the runtime user/organization projection remains a legacy dependency
  that should be removed only with an explicit auth-store-backed request context.

## Next implementation sequence

1. Search all call sites of the four legacy wallet mutation methods and classify each
   as demo-only, internal transfer, or provider settlement.
2. Add tests proving no real route can invoke a legacy mutation for a persistent wallet.
3. Move one internal mutation path at a time to repository methods and verify balances
   from ledger entries after reopening the SQLite database.
4. Remove the personal-wallet demo fallback only after the UI has an explicit
   simulated-demo data source and tests prove real users cannot see seeded demo data.
5. Introduce shared rate limiting only after selecting and configuring an actual shared
   store; do not silently claim the in-process Map is distributed.

## Validation status

This is an audit note only. No tests, lint, build, database migration, provider call,
or settlement were executed as part of this change.
