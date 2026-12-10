import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openFinancialDatabase } from '../src/backend/financial/schema';
import { FinancialRepository, type PersistentInternalTransferDraftInput } from '../src/backend/financial/repository';

type WorkerTask =
  | { operation: 'reserve'; transactionId: string; userId: string }
  | { operation: 'create-draft'; input: PersistentInternalTransferDraftInput }
  | { operation: 'refund'; transactionId: string; userId: string; reason: string };

type WorkerResult = {
  ok: boolean;
  id?: string;
  status?: string;
  error?: string;
};

function runConcurrentWorkers(databasePath: string, tasks: WorkerTask[]): Promise<WorkerResult[]> {
  const slots = tasks.map((task) => {
    const worker = new Worker(new URL('./financial-concurrency-worker.mjs', import.meta.url), {
      workerData: { databasePath, ...task },
    });

    let readySeen = false;
    let resultSeen = false;
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let resolveResult!: (result: WorkerResult) => void;
    let rejectResult!: (error: Error) => void;
    let resolveExit!: () => void;
    let rejectExit!: (error: Error) => void;

    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const result = new Promise<WorkerResult>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    const exited = new Promise<void>((resolve, reject) => {
      resolveExit = resolve;
      rejectExit = reject;
    });
    // Workers can fail before the later Promise.all calls are attached; register
    // rejection handlers immediately while preserving the original promises.
    void ready.catch(() => undefined);
    void result.catch(() => undefined);
    void exited.catch(() => undefined);

    worker.on('message', (message: { type?: string; result?: WorkerResult }) => {
      if (message?.type === 'ready' && !readySeen) {
        readySeen = true;
        resolveReady();
      } else if (message?.type === 'result' && message.result && !resultSeen) {
        resultSeen = true;
        resolveResult(message.result);
      }
    });
    worker.once('error', (error) => {
      rejectReady(error);
      rejectResult(error);
      rejectExit(error);
    });
    worker.once('exit', (code) => {
      if (!readySeen) rejectReady(new Error('Financial worker exited before opening its database.'));
      if (!resultSeen) rejectResult(new Error('Financial worker exited without returning an operation result.'));
      if (code === 0) resolveExit();
      else rejectExit(new Error(`Financial worker exited with code ${code}.`));
    });

    return { worker, ready, result, exited };
  });

  return (async () => {
    try {
      await Promise.all(slots.map((slot) => slot.ready));
      const resultsPromise = Promise.all(slots.map((slot) => slot.result));
      for (const slot of slots) slot.worker.postMessage({ type: 'start' });
      const results = await resultsPromise;
      await Promise.all(slots.map((slot) => slot.exited));
      return results;
    } catch (error) {
      await Promise.all(slots.map((slot) => slot.worker.terminate().catch(() => -1)));
      throw error;
    }
  })();
}

export async function testFinancialConcurrentConnections() {
  console.log('--- RUNNING FINANCIAL MULTI-CONNECTION CONCURRENCY TESTS ---');

  const directory = mkdtempSync(join(tmpdir(), 'kashflow-financial-concurrency-'));
  const filename = join(directory, 'financial.sqlite');
  let sql: ReturnType<typeof openFinancialDatabase> | undefined;

  try {
    sql = openFinancialDatabase(filename);
    const repository = new FinancialRepository(sql);
    const now = new Date().toISOString();

    const addWallet = (id: string, ownerId: string, balance: number) => {
      sql!.prepare(
        "INSERT INTO wallets (id, owner_type, owner_id, wallet_type, currency, name, internal_balance_minor, provider_balance_status, pending_debits_minor, pending_credits_minor, is_simulated, status, created_at, updated_at) VALUES (?, 'USER', ?, 'PERSONAL', 'USD', ?, ?, 'NOT_SYNCED', 0, 0, 0, 'ACTIVE', ?, ?)"
      ).run(id, ownerId, id, balance, now, now);
      sql!.prepare(
        "INSERT INTO ledger_accounts (id, code, name, account_type, currency, wallet_id, balance_minor, created_at) VALUES (?, ?, ?, 'LIABILITY', 'USD', ?, ?, ?)"
      ).run(`la_${id}`, `WALLET_${id}`, id, id, balance, now);
    };

    addWallet('race-source', 'user-race', 1000);
    addWallet('race-destination-a', 'user-race', 0);
    addWallet('race-destination-b', 'user-race', 0);
    addWallet('idempotency-source', 'user-idempotency', 500);
    addWallet('idempotency-destination', 'user-idempotency', 0);

    const competingDrafts = [
      repository.createInternalTransferDraft({
        userId: 'user-race',
        sourceWalletId: 'race-source',
        destinationWalletId: 'race-destination-a',
        amountMinor: 700,
        currency: 'USD',
        description: 'Concurrent reservation A',
        idempotencyKey: 'concurrent-reservation-a',
      }),
      repository.createInternalTransferDraft({
        userId: 'user-race',
        sourceWalletId: 'race-source',
        destinationWalletId: 'race-destination-b',
        amountMinor: 700,
        currency: 'USD',
        description: 'Concurrent reservation B',
        idempotencyKey: 'concurrent-reservation-b',
      }),
    ];

    const reservationResults = await runConcurrentWorkers(filename, competingDrafts.map((draft) => ({
      operation: 'reserve' as const,
      transactionId: draft.id,
      userId: 'user-race',
    })));

    assert.equal(reservationResults.filter((result) => result.ok).length, 1);
    assert.equal(reservationResults.filter((result) => !result.ok).length, 1);
    assert.match(
      reservationResults.find((result) => !result.ok)?.error ?? '',
      /insufficient available wallet balance/,
    );

    const winnerId = reservationResults.find((result) => result.ok)?.id;
    assert.ok(winnerId);
    const loserId = competingDrafts.find((draft) => draft.id !== winnerId)?.id;
    assert.ok(loserId);
    assert.equal(repository.getTransactionForUser(winnerId, 'user-race')?.status, 'PENDING');
    assert.equal(repository.getTransactionForUser(loserId, 'user-race')?.status, 'CREATED');
    assert.equal(
      (sql.prepare("SELECT COUNT(*) AS count FROM wallet_reservations WHERE wallet_id = 'race-source' AND status = 'ACTIVE'").get() as { count: number }).count,
      1,
    );
    assert.equal(
      (sql.prepare("SELECT pending_debits_minor FROM wallets WHERE id = 'race-source'").get() as { pending_debits_minor: number }).pending_debits_minor,
      700,
    );
    console.log('✓ Competing SQLite connections cannot reserve more than the available source balance.');

    const settled = repository.executeInternalTransfer(winnerId, 'user-race');
    assert.equal(settled.status, 'SUCCEEDED');

    const idempotentInput: PersistentInternalTransferDraftInput = {
      userId: 'user-idempotency',
      sourceWalletId: 'idempotency-source',
      destinationWalletId: 'idempotency-destination',
      amountMinor: 125,
      currency: 'USD',
      description: 'Concurrent idempotent draft',
      idempotencyKey: 'concurrent-idempotency-key',
    };
    const duplicateDraftResults = await runConcurrentWorkers(filename, [
      { operation: 'create-draft', input: idempotentInput },
      { operation: 'create-draft', input: idempotentInput },
    ]);
    assert.equal(duplicateDraftResults.every((result) => result.ok), true);
    assert.equal(duplicateDraftResults[0].id, duplicateDraftResults[1].id);
    assert.equal(
      (sql.prepare("SELECT COUNT(*) AS count FROM idempotency_keys WHERE user_id = 'user-idempotency' AND idempotency_key = 'concurrent-idempotency-key'").get() as { count: number }).count,
      1,
    );
    console.log('✓ Concurrent identical draft requests resolve to one durable transaction and idempotency record.');

    const refundResults = await runConcurrentWorkers(filename, [
      { operation: 'refund', transactionId: winnerId, userId: 'user-race', reason: 'Concurrent refund' },
      { operation: 'refund', transactionId: winnerId, userId: 'user-race', reason: 'Concurrent refund' },
    ]);
    assert.equal(refundResults.every((result) => result.ok && result.status === 'REFUNDED'), true);
    assert.equal(
      (sql.prepare("SELECT COUNT(*) AS count FROM ledger_batches WHERE transaction_id = ? AND batch_type = 'REVERSAL' AND posted_at IS NOT NULL").get(winnerId) as { count: number }).count,
      1,
    );
    assert.equal(
      (sql.prepare("SELECT COUNT(*) AS count FROM financial_audit_events WHERE transaction_id = ? AND event_type = 'INTERNAL_TRANSFER_REFUNDED'").get(winnerId) as { count: number }).count,
      1,
    );

    // Two distinct transactions deliberately share one destination wallet.
    // Their reversals contend on that wallet and must serialize without overspending.
    const sharedDestinationDrafts = [
      repository.createInternalTransferDraft({
        userId: 'user-race', sourceWalletId: 'race-source',
        destinationWalletId: 'race-destination-a', amountMinor: 100,
        currency: 'USD', description: 'Shared destination refund A',
        idempotencyKey: 'shared-destination-refund-a',
      }),
      repository.createInternalTransferDraft({
        userId: 'user-race', sourceWalletId: 'race-source',
        destinationWalletId: 'race-destination-a', amountMinor: 100,
        currency: 'USD', description: 'Shared destination refund B',
        idempotencyKey: 'shared-destination-refund-b',
      }),
    ];
    for (const draft of sharedDestinationDrafts) {
      repository.markInternalTransactionPending(draft.id, 'user-race');
      assert.equal(repository.executeInternalTransfer(draft.id, 'user-race').status, 'SUCCEEDED');
    }
    assert.equal(
      (sql.prepare("SELECT internal_balance_minor FROM wallets WHERE id = 'race-destination-a'").get() as { internal_balance_minor: number }).internal_balance_minor,
      200,
    );
    const sharedDestinationRefunds = await runConcurrentWorkers(filename, sharedDestinationDrafts.map((draft) => ({
      operation: 'refund' as const,
      transactionId: draft.id,
      userId: 'user-race',
      reason: 'Concurrent refunds sharing destination wallet',
    })));
    assert.equal(sharedDestinationRefunds.every((result) => result.ok && result.status === 'REFUNDED'), true);
    for (const draft of sharedDestinationDrafts) {
      assert.equal(
        (sql.prepare("SELECT COUNT(*) AS count FROM ledger_batches WHERE transaction_id = ? AND batch_type = 'REVERSAL' AND posted_at IS NOT NULL").get(draft.id) as { count: number }).count,
        1,
      );
    }
    assert.equal(
      (sql.prepare("SELECT internal_balance_minor FROM wallets WHERE id = 'race-destination-a'").get() as { internal_balance_minor: number }).internal_balance_minor,
      0,
    );
    console.log('✓ Distinct concurrent refunds sharing one destination wallet serialize and restore exact balances.');

    const restoredBalances = sql.prepare(
      "SELECT id, internal_balance_minor, pending_debits_minor FROM wallets WHERE id IN ('race-source', 'race-destination-a', 'race-destination-b') ORDER BY id"
    ).all() as Array<{ id: string; internal_balance_minor: number; pending_debits_minor: number }>;
    assert.deepEqual(restoredBalances, [
      { id: 'race-destination-a', internal_balance_minor: 0, pending_debits_minor: 0 },
      { id: 'race-destination-b', internal_balance_minor: 0, pending_debits_minor: 0 },
      { id: 'race-source', internal_balance_minor: 1000, pending_debits_minor: 0 },
    ]);
    console.log('✓ Concurrent refund retries create exactly one reversal batch and one immutable refund audit event.');
  } finally {
    sql?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
