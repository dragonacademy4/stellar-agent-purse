import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, DAY_MS } from '../src/policy.js';
import { toStroops, fromStroops } from '../src/amount.js';

const MERCHANT = 'GMERCHANT';
const policy = {
  allowlist: [MERCHANT],
  requireMemo: true,
  approvalAboveCap: true,
  assets: { XLM: { perPaymentCap: '50', dailyCap: '100' }, 'USD:GISS': { perPaymentCap: '10', dailyCap: '15' } },
};
const NOW = 1_800_000_000_000;
const req = (o = {}) => ({ destination: MERCHANT, asset: 'XLM', amount: '10', memo: 'inv-1', ...o });

test('amount helpers are exact', () => {
  assert.equal(toStroops('0.0000001'), 1n);
  assert.equal(fromStroops(toStroops('12.5')), '12.5');
  assert.throws(() => toStroops('1.12345678'));
  assert.throws(() => toStroops('-1'));
  assert.throws(() => toStroops('abc'));
});

test('allows a payment within every limit', () => {
  assert.equal(evaluate(policy, req(), [], NOW).decision, 'allow');
});

test('denies destination not on allowlist', () => {
  const r = evaluate(policy, req({ destination: 'GROGUE' }), [], NOW);
  assert.equal(r.decision, 'deny');
  assert.match(r.reasons[0], /allowlist/);
});

test('an empty allowlist denies everyone', () => {
  assert.equal(evaluate({ ...policy, allowlist: [] }, req(), [], NOW).decision, 'deny');
});

test('denies unknown asset', () => {
  assert.equal(evaluate(policy, req({ asset: 'EVIL:GX' }), [], NOW).decision, 'deny');
});

test('requires memo when configured, and enforces memo length', () => {
  assert.equal(evaluate(policy, req({ memo: null }), [], NOW).decision, 'deny');
  assert.equal(evaluate(policy, req({ memo: '' }), [], NOW).decision, 'deny');
  assert.equal(evaluate(policy, req({ memo: 'x'.repeat(29) }), [], NOW).decision, 'deny');
  assert.equal(evaluate({ ...policy, requireMemo: false }, req({ memo: null }), [], NOW).decision, 'allow');
});

test('over per-payment cap needs approval (or is denied when approvals are off)', () => {
  assert.equal(evaluate(policy, req({ amount: '50' }), [], NOW).decision, 'allow'); // cap is inclusive
  const r = evaluate(policy, req({ amount: '50.0000001' }), [], NOW);
  assert.equal(r.decision, 'approval_required');
  assert.equal(evaluate({ ...policy, approvalAboveCap: false }, req({ amount: '60' }), [], NOW).decision, 'deny');
});

test('hard-rule violations are never softened into approval', () => {
  const r = evaluate(policy, req({ destination: 'GROGUE', amount: '500' }), [], NOW);
  assert.equal(r.decision, 'deny');
});

test('rolling daily cap counts only the last 24h, per asset', () => {
  const hist = [
    { ts: NOW - 1000, asset: 'XLM', amount: '45' },
    { ts: NOW - 2000, asset: 'XLM', amount: '45' },
    { ts: NOW - DAY_MS - 1, asset: 'XLM', amount: '500' }, // outside the window
    { ts: NOW - 1000, asset: 'USD:GISS', amount: '15' },   // different asset
  ];
  assert.equal(evaluate(policy, req({ amount: '10' }), hist, NOW).decision, 'allow'); // 90 + 10 = 100
  const over = evaluate(policy, req({ amount: '10.0000001' }), hist, NOW);
  assert.equal(over.decision, 'deny');
  assert.match(over.reasons[0], /24h cap/);
  assert.equal(evaluate(policy, req({ asset: 'USD:GISS', amount: '1' }), hist, NOW).decision, 'deny');
});

test('daily cap window slides: old spend expires', () => {
  const hist = [{ ts: NOW - DAY_MS + 5, asset: 'XLM', amount: '100' }];
  assert.equal(evaluate(policy, req(), hist, NOW).decision, 'deny');
  assert.equal(evaluate(policy, req(), hist, NOW + 10).decision, 'allow');
});

test('rejects malformed amounts and malformed policies safely (fail closed)', () => {
  assert.equal(evaluate(policy, req({ amount: '0' }), [], NOW).decision, 'deny');
  assert.equal(evaluate(policy, req({ amount: 'lots' }), [], NOW).decision, 'deny');
  assert.equal(evaluate({ allowlist: 'x', assets: {} }, req(), [], NOW).decision, 'deny');
  assert.equal(evaluate(null, req(), [], NOW).decision, 'deny');
});

test('an over-cap payment asks for approval even when the daily cap is already used up', () => {
  const hist = [{ ts: NOW - 10, asset: 'XLM', amount: '100' }];
  assert.equal(evaluate(policy, req({ amount: '200' }), hist, NOW).decision, 'approval_required');
});
