/**
 * Comprehensive Test Runner for KASHFLOW
 * Runs Ledger, Multi-Agent AI, and security/authentication scenarios.
 */

import { testLedgerEngine } from './ledger.test';
import { testAIAgents } from './agents.test';
import { testSecurityAuditScenarios } from './audit-scenarios.test';
import { testTransactionSafety } from './transactions.test';
import { testAuthVerificationConcurrency } from './auth-verification.test';
import { testAuthRateLimiter } from './auth-rate-limit.test';
import { testAuthOriginGuard } from './auth-origin.test';
import { testFinancialSqliteSchema } from './financial-sqlite-schema.test';
import { testFinancialWalletProvisioning } from './financial-wallet-provisioning.test';
import { testFinancialPersistentTransactions } from './financial-persistent-transactions.test';
import { testFinancialConcurrentConnections } from './financial-concurrency.test';
import { testMoneyMinorUnits } from './money.test';
import { testFinancialPersistentRestart } from './financial-restart.test';

async function runAll() {
  console.log('====================================================');
  console.log('       KASHFLOW FINANCIAL CORE & SECURITY TEST SUITE ');
  console.log('====================================================\n');

  try {
    await testLedgerEngine();
    testAuthRateLimiter();
    testAuthOriginGuard();
    await testAuthVerificationConcurrency();
    testFinancialSqliteSchema();
    testFinancialWalletProvisioning();
    testFinancialPersistentTransactions();
    await testFinancialConcurrentConnections();
    testFinancialPersistentRestart();
    testMoneyMinorUnits();
    await testTransactionSafety();
    console.log('');
    await testAIAgents();
    console.log('');
    await testSecurityAuditScenarios();
    console.log('\n====================================================');
    console.log(' ALL TEST SUITES PASSED CLEANLY (100% INVARIANTS MET)');
    console.log('====================================================');
    process.exit(0);
  } catch (err: any) {
    console.error('\n❌ TEST SUITE FAILED:', err.message);
    process.exit(1);
  }
}

runAll();
