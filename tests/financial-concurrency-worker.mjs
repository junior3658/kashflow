import { parentPort, workerData } from 'node:worker_threads';
import { register } from 'node:module';
import Database from 'better-sqlite3';

// Register the TypeScript ESM loader inside this worker before importing TS.
// Worker threads do not reliably inherit the parent's tsx CLI loader hooks.
register('tsx/esm', import.meta.url);
const { FinancialRepository } = await import('../src/backend/financial/repository.ts');

if (!parentPort) {
  throw new Error('Financial concurrency worker requires a parent message port.');
}

const sql = new Database(workerData.databasePath);
sql.pragma('foreign_keys = ON');
sql.pragma('busy_timeout = 5000');
sql.pragma('journal_mode = WAL');
sql.pragma('synchronous = FULL');

const repository = new FinancialRepository(sql);

parentPort.postMessage({ type: 'ready' });

parentPort.once('message', (message) => {
  if (message?.type !== 'start') return;

  try {
    let transaction;
    switch (workerData.operation) {
      case 'reserve':
        transaction = repository.markInternalTransactionPending(
          workerData.transactionId,
          workerData.userId,
        );
        break;
      case 'create-draft':
        transaction = repository.createInternalTransferDraft(workerData.input);
        break;
      case 'refund':
        transaction = repository.refundInternalTransfer(
          workerData.transactionId,
          workerData.userId,
          workerData.reason,
        );
        break;
      default:
        throw new Error('Unsupported financial concurrency worker operation.');
    }

    parentPort.postMessage({
      type: 'result',
      result: { ok: true, id: transaction.id, status: transaction.status },
    });
  } catch (error) {
    parentPort.postMessage({
      type: 'result',
      result: { ok: false, error: error instanceof Error ? error.message : String(error) },
    });
  } finally {
    sql.close();
  }
});
