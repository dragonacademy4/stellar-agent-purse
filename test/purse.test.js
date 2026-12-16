// Offline integration test: the Purse with a fake Stellar adapter (no network).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Account, Asset, BASE_FEE, Keypair, Memo, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { Purse } from '../src/purse.js';

const owner = Keypair.random();
const agent = Keypair.random();
const merchant = Keypair.random().publicKey();

const signedBy = (tx, kp) => tx.signatures.some((s) => kp.verify(tx.hash(), Buffer.from(s.signature.value)));

function fakeAdapter() {
  const submitted = [];
  return {
    submitted,
    network: { passphrase: Networks.TESTNET },
    async buildPayment({ source, destination, amount, memo, timeoutSeconds = 120 }) {
      const b = new TransactionBuilder(new Account(source, '100'), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
        .addOperation(Operation.payment({ destination, asset: Asset.native(), amount }));
      if (memo) b.addMemo(Memo.text(memo));
      return b.setTimeout(timeoutSeconds).build();
    },
    async submit(tx) { submitted.push(tx); return { ok: true, hash: Buffer.from(tx.hash()).toString('hex'), ledger: 1 }; },
    async balances() { return []; },
  };
}

function setup() {
  const adapter = fakeAdapter();
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'purse-')), 'a.jsonl');
  const policy = {
    allowlist: [merchant], requireMemo: true, approvalAboveCap: true,
    assets: { XLM: { perPaymentCap: '10', dailyCap: '15' } },
  };
  const purse = new Purse({ account: owner.publicKey(), agentSecret: agent.secret(), policy, logFile, adapter });
  return { purse, adapter };
}

test('allowed payment is signed by the agent key and submitted', async () => {
  const { purse, adapter } = setup();
  const r = await purse.pay({ destination: merchant, amount: '5', memo: 'a' });
  assert.equal(r.status, 'paid');
  assert.equal(adapter.submitted.length, 1);
  assert.ok(signedBy(adapter.submitted[0], agent));
  assert.ok(!signedBy(adapter.submitted[0], owner));
});

test('denied payment is never built or submitted, but is logged', async () => {
  const { purse, adapter } = setup();
  const r = await purse.pay({ destination: Keypair.random().publicKey(), amount: '1', memo: 'x' });
  assert.equal(r.status, 'denied');
  assert.equal(adapter.submitted.length, 0);
  assert.equal(purse.log.read().at(-1).type, 'decision');
});

test('approval path returns unsigned XDR; only the owner can execute it, once', async () => {
  const { purse, adapter } = setup();
  const r = await purse.pay({ destination: merchant, amount: '12', memo: 'big' });
  assert.equal(r.status, 'approval_required');
  assert.equal(adapter.submitted.length, 0);
  const tx = TransactionBuilder.fromXDR(r.xdr, Networks.TESTNET);
  assert.equal(tx.signatures.length, 0);
  assert.match(r.hash, /^[0-9a-f]{64}$/);
  const done = await purse.executeApproved(r.xdr, owner.secret());
  assert.equal(done.status, 'paid');
  assert.ok(signedBy(adapter.submitted[0], owner));
  await assert.rejects(() => purse.executeApproved(r.xdr, owner.secret()), /already executed/);
});

test('executeApproved refuses an XDR the purse never prepared', async () => {
  const { purse } = setup();
  const foreign = new TransactionBuilder(new Account(owner.publicKey(), '1'), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: merchant, asset: Asset.native(), amount: '1' })).setTimeout(60).build();
  await assert.rejects(() => purse.executeApproved(foreign.toXDR(), owner.secret()), /does not match/);
});

test('rolling daily cap is enforced from the audit log across calls', async () => {
  const { purse } = setup();
  assert.equal((await purse.pay({ destination: merchant, amount: '8', memo: '1' })).status, 'paid');
  const second = await purse.pay({ destination: merchant, amount: '8', memo: '2' });
  assert.equal(second.status, 'denied');
  assert.match(second.reasons[0], /24h cap/);
});

test('every call leaves a verifiable audit trail', async () => {
  const { purse } = setup();
  await purse.pay({ destination: merchant, amount: '1', memo: 'ok' });
  await purse.pay({ destination: merchant, amount: '1' });
  assert.equal(purse.log.verify().ok, true);
  assert.equal(purse.log.read().length, 3); // decision, tx_submitted, decision(deny)
});
