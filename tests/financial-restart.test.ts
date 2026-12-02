import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFinancialDatabase } from '../src/backend/financial/schema';
import { FinancialRepository } from '../src/backend/financial/repository';

export function testFinancialPersistentRestart() {
  console.log('--- RUNNING FINANCIAL RESTART AND MULTI-CONNECTION TESTS ---');
  const directory = mkdtempSync(join(tmpdir(), 'kashflow-financial-'));
  const filename = join(directory, 'financial.sqlite');
  let firstDb: ReturnType<typeof openFinancialDatabase> | undefined;
  let secondDb: ReturnType<typeof openFinancialDatabase> | undefined;
  let reopenedDb: ReturnType<typeof openFinancialDatabase> | undefined;
  let finalDb: ReturnType<typeof openFinancialDatabase> | undefined;
  let auditDb: ReturnType<typeof openFinancialDatabase> | undefined;

  try {
    firstDb = openFinancialDatabase(filename);
    const firstRepository = new FinancialRepository(firstDb);
    const now = new Date().toISOString();

    const addWallet = (id: string, balance: number) => {
      firstDb!.prepare(
        "INSERT INTO wallets (id, owner_type, owner_id, wallet_type, currency, name, internal_balance_minor, provider_balance_status, pending_debits_minor, pending_credits_minor, is_simulated, status, created_at, updated_at) VALUES (?, 'USER', 'user-a', 'PERSONAL', 'USD', ?, ?, 'NOT_SYNCED', 0, 0, 0, 'ACTIVE', ?, ?)"
      ).run(id, id, balance, now, now);
      firstDb!.prepare(
        "INSERT INTO ledger_accounts (id, code, name, account_type, currency, wallet_id, balance_minor, created_at) VALUES (?, ?, ?, 'LIABILITY', 'USD', ?, ?, ?)"
      ).run(`la_${id}`, `WALLET_${id}`, id, id, balance, now);
    };

    addWallet('restart-source', 10000);
    addWallet('restart-destination', 0);

    const input = {
      userId: 'user-a',
      sourceWalletId: 'restart-source',
      destinationWalletId: 'restart-destination',
      amountMinor: 6000,
      currency: 'USD' as const,
      description: 'Restart durability transfer',
      idempotencyKey: 'restart-transfer-001',
    };
    const firstDraft = firstRepository.createInternalTransferDraft(input);

    secondDb = openFinancialDatabase(filename);
    const secondRepository = new FinancialRepository(secondDb);
    const duplicateDraft = secondRepository.createInternalTransferDraft(input);
    assert.equal(duplicateDraft.id, firstDraft.id);

    const competingDraft = secondRepository.createInternalTransferDraft({
      ...input,
      amountMinor: 6000,
      idempotencyKey: 'restart-transfer-competing',
    });

    firstRepository.markInternalTransactionPending(firstDraft.id, 'user-a');
    assert.throws(
      () => secondRepository.markInternalTransactionPending(competingDraft.id, 'user-a'),
      /insufficient available wallet balance/,
    );
    assert.equal(secondRepository.getTransactionForUser(competingDraft.id, 'user-a')?.status, 'CREATED');

    firstDb.close();
    firstDb = undefined;
    secondDb.close();
    secondDb = undefined;

    reopenedDb = openFinancialDatabase(filename);
    const reopenedRepository = new FinancialRepository(reopenedDb);
    assert.equal(reopenedRepository.getTransactionForUser(firstDraft.id, 'user-a')?.status, 'PENDING');
    assert.equal(
      (reopenedDb.prepare("SELECT pending_debits_minor FROM wallets WHERE id = 'restart-source'").get() as {pending_debits_minor:number}).pending_debits_minor,
      6000,
    );

    reopenedRepository.executeInternalTransfer(firstDraft.id, 'user-a');
    reopenedDb.close();
    reopenedDb = undefined;

    finalDb = openFinancialDatabase(filename);
    const finalRepository = new FinancialRepository(finalDb);
    assert.equal(finalRepository.getTransactionForUser(firstDraft.id, 'user-a')?.status, 'SUCCEEDED');
    assert.equal(finalRepository.createInternalTransferDraft(input).id, firstDraft.id);

    const balances = finalDb.prepare(
      "SELECT id, internal_balance_minor, pending_debits_minor FROM wallets WHERE id IN ('restart-source', 'restart-destination') ORDER BY id"
    ).all() as Array<{id:string;internal_balance_minor:number;pending_debits_minor:number}>;
    assert.deepEqual(balances, [
      { id: 'restart-destination', internal_balance_minor: 6000, pending_debits_minor: 0 },
      { id: 'restart-source', internal_balance_minor: 4000, pending_debits_minor: 0 },
    ]);

    const posting = finalDb.prepare(
      "SELECT COUNT(*) AS entries, SUM(CASE WHEN entry_type = 'DEBIT' THEN amount_minor ELSE 0 END) AS debits, SUM(CASE WHEN entry_type = 'CREDIT' THEN amount_minor ELSE 0 END) AS credits FROM ledger_entries e JOIN ledger_batches b ON b.id = e.batch_id WHERE b.transaction_id = ? AND b.batch_type = 'POSTING' AND b.posted_at IS NOT NULL"
    ).get(firstDraft.id) as {entries:number;debits:number;credits:number};
    assert.deepEqual(posting, { entries: 2, debits: 6000, credits: 6000 });
    const durableLifecycle = finalDb.prepare(
      'SELECT event_type, from_state, to_state FROM financial_lifecycle_events WHERE transaction_id = ? ORDER BY rowid'
    ).all(firstDraft.id) as Array<{event_type:string;from_state:string|null;to_state:string}>;
    assert.equal(durableLifecycle.some((event) => event.event_type === 'TRANSACTION_CREATED' && event.to_state === 'CREATED'), true);
    assert.equal(durableLifecycle.some((event) => event.event_type === 'RESERVATION_CREATED' && event.to_state === 'ACTIVE'), true);
    assert.equal(durableLifecycle.some((event) => event.event_type === 'RESERVATION_STATUS_CHANGED' && event.from_state === 'ACTIVE' && event.to_state === 'CONSUMED'), true);
    assert.equal(durableLifecycle.filter((event) => event.event_type === 'TRANSACTION_STATUS_CHANGED' && event.to_state === 'SUCCEEDED').length, 1);

    console.log('✓ Draft, idempotency key and PENDING reservation survive database close/reopen.');
    console.log('✓ Separate SQLite connections cannot reserve the same available funds twice.');
    console.log('✓ SUCCEEDED state, balanced ledger and wallet projections survive restart.');

    finalRepository.refundInternalTransfer(firstDraft.id, 'user-a', 'Restart durability audit test');
    finalDb.close();
    finalDb = undefined;

    auditDb = openFinancialDatabase(filename);
    const auditRepository = new FinancialRepository(auditDb);
    assert.equal(auditRepository.getTransactionForUser(firstDraft.id, 'user-a')?.status, 'REFUNDED');
    const refundAudit = auditDb.prepare(
      "SELECT event_type, actor_user_id, reason, reversal_batch_id, original_batch_id, amount_minor, currency FROM financial_audit_events WHERE transaction_id = ?"
    ).get(firstDraft.id) as {
      event_type:string;actor_user_id:string;reason:string;reversal_batch_id:string;
      original_batch_id:string;amount_minor:number;currency:string;
    };
    assert.equal(refundAudit.event_type, 'INTERNAL_TRANSFER_REFUNDED');
    assert.equal(refundAudit.actor_user_id, 'user-a');
    assert.equal(refundAudit.reason, 'Restart durability audit test');
    assert.equal(refundAudit.amount_minor, 6000);
    assert.equal(refundAudit.currency, 'USD');
    assert.equal(refundAudit.reversal_batch_id.startsWith('lb_'), true);
    assert.equal(refundAudit.original_batch_id.startsWith('lb_'), true);
    assert.throws(
      () => auditDb!.prepare("UPDATE financial_audit_events SET reason = 'tampered' WHERE transaction_id = ?").run(firstDraft.id),
      /financial audit events are immutable/,
    );
    assert.throws(
      () => auditDb!.prepare("DELETE FROM financial_audit_events WHERE transaction_id = ?").run(firstDraft.id),
      /financial audit events are immutable/,
    );
    const refundedBalances = auditDb.prepare(
      "SELECT id, internal_balance_minor, pending_debits_minor FROM wallets WHERE id IN ('restart-source', 'restart-destination') ORDER BY id"
    ).all() as Array<{id:string;internal_balance_minor:number;pending_debits_minor:number}>;
    assert.deepEqual(refundedBalances, [
      { id: 'restart-destination', internal_balance_minor: 0, pending_debits_minor: 0 },
      { id: 'restart-source', internal_balance_minor: 10000, pending_debits_minor: 0 },
    ]);
    const reversals = auditDb.prepare(
      "SELECT COUNT(*) AS count FROM ledger_batches WHERE transaction_id = ? AND batch_type = 'REVERSAL' AND posted_at IS NOT NULL"
    ).get(firstDraft.id) as {count:number};
    assert.equal(reversals.count, 1);
    const refundedLifecycle = auditDb.prepare(
      'SELECT event_type, from_state, to_state FROM financial_lifecycle_events WHERE transaction_id = ? ORDER BY rowid'
    ).all(firstDraft.id) as Array<{event_type:string;from_state:string|null;to_state:string}>;
    assert.equal(refundedLifecycle.filter((event) => event.event_type === 'TRANSACTION_STATUS_CHANGED' && event.to_state === 'REFUNDED').length, 1);
    assert.equal(refundedLifecycle.some((event) => event.event_type === 'TRANSACTION_STATUS_CHANGED' &&
      event.from_state === 'SUCCEEDED' && event.to_state === 'REFUNDED'), true);
    assert.throws(
      () => auditDb!.prepare("UPDATE financial_lifecycle_events SET to_state = 'TAMPERED' WHERE transaction_id = ?").run(firstDraft.id),
      /financial lifecycle events are immutable/,
    );
    console.log('✓ Refund and append-only audit event survive database restart.');
    console.log('✓ Audit event UPDATE and DELETE are blocked by SQLite triggers.');

    // Simulate an existing v8 file: keep its transactions, remove v9 lifecycle
    // and v10/v11 guard objects, then apply the additive migrations.
    const migrationFilename = join(directory, 'financial-v8.sqlite');
    let migrationDb = openFinancialDatabase(migrationFilename);
    const migrationNow = new Date().toISOString();
    migrationDb.prepare(
      "INSERT INTO wallets (id, owner_type, owner_id, wallet_type, currency, name, internal_balance_minor, provider_balance_status, pending_debits_minor, pending_credits_minor, is_simulated, status, created_at, updated_at) VALUES ('v8-wallet', 'USER', 'v8-user', 'PERSONAL', 'USD', 'V8 Wallet', 0, 'NOT_SYNCED', 0, 0, 0, 'ACTIVE', ?, ?)"
    ).run(migrationNow, migrationNow);
    migrationDb.prepare(
      "INSERT INTO transactions (id, user_id, transaction_type, status, source_wallet_id, amount_minor, fee_minor, currency, provider, description, created_at, updated_at) VALUES ('v8-existing-transaction', 'v8-user', 'TRANSFER', 'CREATED', 'v8-wallet', 100, 0, 'USD', 'INTERNAL', 'Existing v8 transaction', ?, ?)"
    ).run(migrationNow, migrationNow);
    migrationDb.exec(`
      DROP TRIGGER IF EXISTS trg_financial_lifecycle_transaction_created;
      DROP TRIGGER IF EXISTS trg_financial_lifecycle_transaction_status;
      DROP TRIGGER IF EXISTS trg_financial_lifecycle_reservation_created;
      DROP TRIGGER IF EXISTS trg_financial_lifecycle_reservation_status;
      DROP TRIGGER IF EXISTS trg_financial_lifecycle_provider_event_received;
      DROP TRIGGER IF EXISTS trg_financial_lifecycle_provider_verification;
      DROP TRIGGER IF EXISTS trg_financial_lifecycle_provider_reconciliation;
      DROP TRIGGER IF EXISTS trg_v10_transactions_validate_single_tenant;
      DROP TRIGGER IF EXISTS trg_v10_transactions_revalidate_single_tenant;
      DROP TRIGGER IF EXISTS trg_v10_ledger_entries_single_tenant;
      DROP TRIGGER IF EXISTS trg_v11_internal_transfer_posting_exact_wallets;
      DROP TABLE financial_lifecycle_events;
      DELETE FROM schema_migrations WHERE version IN (9, 10, 11);
      INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES(8, '${migrationNow}');
      PRAGMA user_version = 8;
    `);
    migrationDb.close();

    migrationDb = openFinancialDatabase(migrationFilename);
    assert.equal(Number(migrationDb.pragma('user_version', { simple: true })), 11);
    assert.equal(
      (migrationDb.prepare("SELECT COUNT(*) AS count FROM financial_lifecycle_events WHERE transaction_id = 'v8-existing-transaction'").get() as {count:number}).count,
      0,
    );
    migrationDb.prepare(
      "INSERT INTO transactions (id, user_id, transaction_type, status, source_wallet_id, amount_minor, fee_minor, currency, provider, description, created_at, updated_at) VALUES ('v11-new-transaction', 'v8-user', 'TRANSFER', 'CREATED', 'v8-wallet', 200, 0, 'USD', 'INTERNAL', 'New v11 transaction', ?, ?)"
    ).run(migrationNow, migrationNow);
    assert.equal(
      (migrationDb.prepare("SELECT COUNT(*) AS count FROM financial_lifecycle_events WHERE transaction_id = 'v11-new-transaction' AND event_type = 'TRANSACTION_CREATED'").get() as {count:number}).count,
      1,
    );
    assert.equal(
      (migrationDb.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 11").get() as {count:number}).count,
      1,
    );
    migrationDb.close();
    console.log('✓ Existing v8 databases migrate additively to v11 without fabricated historical events.');
  } finally {
    firstDb?.close();
    secondDb?.close();
    reopenedDb?.close();
    finalDb?.close();
    auditDb?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}