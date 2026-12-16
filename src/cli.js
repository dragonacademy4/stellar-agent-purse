#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { AuditLog } from './auditlog.js';
import { loadPurse, paths, readJson, writeSecret } from './config.js';
import { StellarAdapter, Keypair, purseSetupOp, assetKey, parseAsset } from './stellar.js';
import { validatePolicy } from './policy.js';

const USAGE = `purse: spending-policy wallet for AI agents on Stellar (TESTNET)

  init [--allow G...,G...]       create owner+agent keys, fund via friendbot, configure signers/thresholds
  policy                         print the active policy
  balance                        purse account balances
  pay --to G... --amount 1.5 [--asset XLM|CODE:ISSUER] [--memo text]
  approve <xdr>                  owner signs and submits an approval_required payment
  log [--n 10]                   show the last audit-log entries
  verify-log [--file path] [--expect-head <hash>]   verify the hash chain (exit 1 if tampered)
`;

const out = (o) => console.log(JSON.stringify(o, null, 2));

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true,
    options: {
      to: { type: 'string' }, amount: { type: 'string' }, asset: { type: 'string' }, memo: { type: 'string' },
      allow: { type: 'string' }, n: { type: 'string' }, file: { type: 'string' }, 'expect-head': { type: 'string' },
    },
  });
  const p = paths();

  switch (cmd) {
    case 'init': {
      if (fs.existsSync(p.keys)) throw new Error(`${p.keys} already exists; refusing to overwrite`);
      const owner = Keypair.random();
      const agent = Keypair.random();
      const adapter = new StellarAdapter();
      await adapter.fund(owner.publicKey());
      const res = await adapter.runOps(owner.secret(), [purseSetupOp(agent.publicKey())]);
      if (!res.ok) throw new Error(`signer setup failed: ${JSON.stringify(res.codes)}`);
      writeSecret(p.keys, { account: owner.publicKey(), ownerSecret: owner.secret(), agentPublic: agent.publicKey(), agentSecret: agent.secret() });
      const policy = {
        allowlist: values.allow ? values.allow.split(',') : [],
        requireMemo: true,
        approvalAboveCap: true,
        assets: { XLM: { perPaymentCap: '50', dailyCap: '100' } },
      };
      fs.writeFileSync(p.policy, JSON.stringify(policy, null, 2));
      out({ purseAccount: owner.publicKey(), agentSigner: agent.publicKey(), setupTx: res.hash, home: p.dir, note: 'Edit policy.json to set the allowlist and caps.' });
      break;
    }
    case 'policy': {
      const policy = readJson(p.policy);
      out({ policy, problems: validatePolicy(policy) });
      break;
    }
    case 'balance':
      out(await loadPurse().balances());
      break;
    case 'pay': {
      if (!values.to || !values.amount) throw new Error('pay needs --to and --amount');
      if (values.asset) assetKey(parseAsset(values.asset)); // validate early
      const r = await loadPurse().pay({ destination: values.to, amount: values.amount, asset: values.asset ?? 'XLM', memo: values.memo });
      out(r);
      if (r.status === 'denied' || r.status === 'failed') process.exitCode = 2;
      if (r.status === 'approval_required') process.exitCode = 3;
      break;
    }
    case 'approve': {
      const xdr = positionals[0];
      if (!xdr) throw new Error('approve needs the XDR from an approval_required result');
      const ownerSecret = process.env.PURSE_OWNER_SECRET ?? readJson(p.keys).ownerSecret;
      out(await loadPurse().executeApproved(xdr, ownerSecret));
      break;
    }
    case 'log': {
      const n = Number(values.n ?? 10);
      out(new AuditLog(p.log).read().slice(-n));
      break;
    }
    case 'verify-log': {
      const res = new AuditLog(values.file ?? p.log).verify({ expectedHead: values['expect-head'] });
      out(res);
      if (!res.ok) process.exitCode = 1;
      break;
    }
    default:
      console.log(USAGE);
      if (cmd && cmd !== 'help') process.exitCode = 1;
  }
}

main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
