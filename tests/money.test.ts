import assert from 'node:assert/strict';
import { parseCdfWholeAmountMinorUnits, parseUsdMinorUnits } from '../src/backend/money';

export function testMoneyMinorUnits() {
  console.log('--- RUNNING EXACT MONEY PARSING TESTS ---');
  assert.equal(parseUsdMinorUnits('0.01'), 1);
  assert.equal(parseUsdMinorUnits('1'), 100);
  assert.equal(parseUsdMinorUnits('1.2'), 120);
  assert.equal(parseUsdMinorUnits('1.20'), 120);
  assert.equal(parseUsdMinorUnits('0001.20'), 120);
  assert.equal(parseUsdMinorUnits('90071992547409.91'), Number.MAX_SAFE_INTEGER);

  for (const invalid of [
    '', ' ', ' 1.00', '1.00 ', '-1.00', '+1.00', '0', '0.00',
    '1.005', '1.000', '1.', '.50', '1e2', 'Infinity',
    '90071992547409.92',
  ]) {
    assert.equal(parseUsdMinorUnits(invalid), null, `Expected ${JSON.stringify(invalid)} to be rejected`);
  }
  assert.equal(parseUsdMinorUnits(1.25), null);
  assert.equal(parseUsdMinorUnits(null), null);

  assert.equal(parseCdfWholeAmountMinorUnits('10'), 1000);
  assert.equal(parseCdfWholeAmountMinorUnits('10.00'), 1000);
  assert.equal(parseCdfWholeAmountMinorUnits('00010.00'), 1000);
  assert.equal(parseCdfWholeAmountMinorUnits('90071992547409'), 9007199254740900);
  for (const invalid of [
    '', ' ', ' 10', '10 ', '0', '0.00', '-10', '+10',
    '10.0', '10.01', '10.000', '1e2', '90071992547410',
  ]) {
    assert.equal(parseCdfWholeAmountMinorUnits(invalid), null, `Expected CDF amount ${JSON.stringify(invalid)} to be rejected`);
  }
  assert.equal(parseCdfWholeAmountMinorUnits(10), null);
  assert.equal(parseCdfWholeAmountMinorUnits(null), null);

  console.log('✓ Decimal strings convert exactly to integer minor units; excess precision and unsafe values are rejected.');
  console.log('✓ Shwary CDF collection accepts only positive whole-unit decimal strings without floating-point rounding.');
}
