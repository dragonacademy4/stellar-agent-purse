#!/usr/bin/env node
// End-to-end demo on Stellar TESTNET. Creates throwaway accounts, runs the policy scenarios for
// real, and writes docs/TESTNET-PROOF.md. Secret keys go only to .purse-demo/keys.json (git-ignored).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Asset, Operation, TransactionBuilder, BASE_FEE } from '@stellar/stellar-sdk';
import { AuditLog } from '../src/auditlog.js';
import { Purse } from '../src/purse.js';
import { StellarAdapter, Keypair, purseSetupOp, TESTNET } from '../src/stellar.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, '.purse-demo');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const X = TESTNET.explorer;
const txLink = (h) => `[${h}](${X}/tx/${h})`;
const acctLink = (a) => `[${a}](${X}/account/${a})`;
const step = (m) => console.log(`\n== ${m}`);

const adapter = new StellarAdapter();
const names = ['owner', 'agent', 'issuer', 'merchantA', 'merchantB', 'rogue'];
const kp = Object.fromEntries(names.map((n) => [n, Keypair.random()]));
fs.writeFileSync(path.join(dir, 'keys.json'),
  JSON.stringify(Object.fromEntries(names.map((n) => [n, { public: kp[n].publicKey(), secret: kp[n].secret() }])), null, 2), { mode: 0o600 });

const proof = { setup: [], payments: [] };

step('1. Fund accounts with friendbot');
for (const n of ['owner', 'issuer', 'merchantA', 'merchantB', 'rogue']) {
  await adapter.fund(kp[n].publicKey());
  console.log(`funded ${n}: ${kp[n].publicKey()}`);
}

step('2. On-chain setup: agent key becomes a limited signer on the purse account');
const must = (r, what) => { if (!r.ok) throw new Error(`${what} failed: ${JSON.stringify(r.codes ?? r.error)}`); return r; };
let r = must(await adapter.runOps(kp.owner.secret(), [purseSetupOp(kp.agent.publicKey())]), 'signer setup');
proof.setup.push({ what: 'Owner sets agent as signer (weight 1); owner master weight 2; thresholds low=1 med=1 high=2', hash: r.hash });

step('3. Create testnet asset AGENTUSD (issuer -> purse), merchant A trusts it');
const AGENTUSD = new Asset('AGENTUSD', kp.issuer.publicKey());
const assetKey = `AGENTUSD:${kp.issuer.publicKey()}`;
r = must(await adapter.runOps(kp.owner.secret(), [Operation.changeTrust({ asset: AGENTUSD })]), 'purse trustline');
proof.setup.push({ what: 'Purse opens trustline to AGENTUSD', hash: r.hash });
r = must(await adapter.runOps(kp.merchantA.secret(), [Operation.changeTrust({ asset: AGENTUSD })]), 'merchantA trustline');
proof.setup.push({ what: 'Merchant A opens trustline to AGENTUSD', hash: r.hash });
r = must(await adapter.runOps(kp.issuer.secret(), [Operation.payment({ destination: kp.owner.publicKey(), asset: AGENTUSD, amount: '1000' })]), 'issue');
proof.setup.push({ what: 'Issuer mints 1000 AGENTUSD to the purse', hash: r.hash });

const policy = {
  allowlist: [kp.merchantA.publicKey(), kp.merchantB.publicKey()],
  requireMemo: true,
  approvalAboveCap: true,
  assets: {
    XLM: { perPaymentCap: '50', dailyCap: '100' },
    [assetKey]: { perPaymentCap: '20', dailyCap: '50' },
  },
};
fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy, null, 2));
const logFile = path.join(dir, 'audit.jsonl');
const purse = new Purse({ account: kp.owner.publicKey(), agentSecret: kp.agent.secret(), policy, logFile, adapter });

step('4. Agent payments through the policy engine');
const scenarios = [
  { label: 'ALLOWED: 10 XLM to merchant A', expect: 'paid', req: { destination: kp.merchantA.publicKey(), amount: '10', memo: 'invoice-001' } },
  { label: 'ALLOWED: 25 XLM to merchant B', expect: 'paid', req: { destination: kp.merchantB.publicKey(), amount: '25', memo: 'api-credits' } },
  { label: 'ALLOWED: 5 AGENTUSD to merchant A', expect: 'paid', req: { destination: kp.merchantA.publicKey(), asset: assetKey, amount: '5', memo: 'dataset-fee' } },
  { label: 'BLOCKED: 10 XLM to an address not on the allowlist', expect: 'denied', req: { destination: kp.rogue.publicKey(), amount: '10', memo: 'urgent-fee' } },
  { label: 'APPROVAL REQUIRED: 200 XLM to merchant B (cap is 50)', expect: 'approval_required', req: { destination: kp.merchantB.publicKey(), amount: '200', memo: 'bulk-order' } },
];
let approval;
for (const s of scenarios) {
  const res = await purse.pay(s.req);
  console.log(`${s.label} -> ${res.status}`, res.hash ?? res.reasons ?? '');
  if (res.status !== s.expect) throw new Error(`expected ${s.expect}, got ${res.status}`);
  if (res.status === 'approval_required') approval = res;
  proof.payments.push({ ...s, res });
}

step('5. Human approval: owner signs the prepared XDR and submits it');
const approved = await purse.executeApproved(approval.xdr, kp.owner.secret());
console.log('approved payment ->', approved);
if (approved.status !== 'paid') throw new Error('approved payment failed');
proof.approved = approved;

step('6. On-chain check: the agent key tries to take over the account (must be rejected by the network)');
const acct = await adapter.loadAccount(kp.owner.publicKey());
const evil = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: TESTNET.passphrase })
  .addOperation(Operation.setOptions({ masterWeight: 0 })).setTimeout(60).build();
evil.sign(kp.agent);
proof.takeover = await adapter.submit(evil);
console.log('agent takeover attempt ->', proof.takeover);
if (proof.takeover.ok) throw new Error('SECURITY: agent was able to change master weight');

step('7. Audit log verification');
const log = new AuditLog(logFile);
const verified = log.verify();
console.log(verified);
if (!verified.ok) throw new Error('log failed verification');
const tampered = path.join(dir, 'audit-tampered.jsonl');
const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
const victim = lines.findIndex((l) => JSON.parse(l).type === 'tx_submitted');
const edited = JSON.parse(lines[victim]);
edited.data.amount = '0.0000001';
lines[victim] = JSON.stringify(edited);
fs.writeFileSync(tampered, `${lines.join('\n')}\n`);
const tamperResult = new AuditLog(tampered).verify();
console.log('after editing one amount:', tamperResult);

step('8. Writing docs/TESTNET-PROOF.md');
const bal = await purse.balances();
const publicLog = path.join(root, 'docs', 'demo-audit-log.jsonl');
fs.copyFileSync(logFile, publicLog);

const row = (p) => {
  const x = p.res;
  const out = x.status === 'paid' ? `paid, tx ${txLink(x.hash)}`
    : x.status === 'denied' ? `denied by policy: ${x.reasons.join('; ')} (nothing submitted)`
    : `approval required: ${x.reasons.join('; ')}. Unsigned tx hash ${x.hash} (never submitted by the agent)`;
  return `| ${p.label} | ${p.expect} | ${out} |`;
};
const md = `# Testnet proof

Generated by \`scripts/demo.js\` on ${new Date().toISOString()} against **Stellar TESTNET** (${TESTNET.horizon}).
These are real testnet transactions; open any link to check it on stellar.expert. All accounts are throwaway
testnet accounts created at runtime. Their secret keys were written only to a git-ignored file.

## Accounts

| Role | Account |
|---|---|
| Purse (owner, holds the funds; payment source) | ${acctLink(kp.owner.publicKey())} |
| Agent signer key (limited signer on the purse account) | \`${kp.agent.publicKey()}\` (a signer, not a funded account) |
| AGENTUSD issuer | ${acctLink(kp.issuer.publicKey())} |
| Merchant A (allowlisted) | ${acctLink(kp.merchantA.publicKey())} |
| Merchant B (allowlisted) | ${acctLink(kp.merchantB.publicKey())} |
| Rogue (not allowlisted) | ${acctLink(kp.rogue.publicKey())} |

Asset: \`${assetKey}\`

## Policy used

\`\`\`json
${JSON.stringify(policy, null, 2)}
\`\`\`

## On-chain setup transactions

| What | Transaction |
|---|---|
${proof.setup.map((s) => `| ${s.what} | ${txLink(s.hash)} |`).join('\n')}

## Agent payment scenarios

| Scenario | Expected | Result |
|---|---|---|
${proof.payments.map(row).join('\n')}

### Human approval of the over-cap payment

The unsigned XDR above was signed by the owner key and submitted: ${txLink(proof.approved.hash)} (ledger ${proof.approved.ledger}).
Compare the hash with the "Unsigned tx hash" in the table: they are the same transaction, so the human signed exactly what the agent requested.

## On-chain enforcement check

The agent key tried to submit \`SetOptions(masterWeight=0)\` (a high-threshold operation) on the purse account.
The agent signer has weight 1 and the high threshold is 2, so the network rejects it at submission.
Rejected transactions are not included in a ledger, so there is no explorer page for this one; the evidence is
the network's own response (Horizon HTTP 400) captured when the demo ran:

- Hash of the rejected transaction (for reference only): \`${proof.takeover.hash}\`
- Network result codes: \`${JSON.stringify(proof.takeover.codes)}\`
- You can reproduce it: sign a \`SetOptions\` transaction on the purse account with only the agent key and submit it to Horizon.

## Final purse balances

${bal.map((b) => `- ${b.asset}: ${b.balance}`).join('\n')}

## Audit log

The full log from this run is committed as [demo-audit-log.jsonl](demo-audit-log.jsonl).
Verify it yourself, offline:

\`\`\`
node src/cli.js verify-log --file docs/demo-audit-log.jsonl --expect-head ${verified.head}
\`\`\`

- Entries: ${verified.entries}
- Head hash: \`${verified.head}\`
- Result: **${verified.ok ? 'chain intact' : 'BROKEN'}**
- After the demo edited one recorded amount in a copy, verification reported: \`${JSON.stringify({ ok: tamperResult.ok, brokenAt: tamperResult.brokenAt, reason: tamperResult.reason })}\`
`;
fs.writeFileSync(path.join(root, 'docs', 'TESTNET-PROOF.md'), md);
console.log('\nDone. Wrote docs/TESTNET-PROOF.md and docs/demo-audit-log.jsonl');
