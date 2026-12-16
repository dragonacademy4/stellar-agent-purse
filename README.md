# Agent Purse

**A spending-policy wallet for AI agents on Stellar.** An agent can pay in XLM or a Stellar asset, but only inside limits a human set:
per-payment cap, rolling 24-hour cap, destination allowlist, mandatory memo. Anything over the per-payment cap does not fail and does not
silently go through: the purse returns a **prepared, unsigned transaction (XDR)** for a human to review and sign. Every decision is written to an
**append-only, hash-chained audit log** that `verify-log` can check for tampering.

> Status: hackathon project, **Stellar TESTNET only**. Not audited. Do not point it at mainnet funds.

Real testnet transactions from a real run of the demo, with links to stellar.expert, are in [docs/TESTNET-PROOF.md](docs/TESTNET-PROOF.md).

## Who it is for

- Developers giving an LLM agent (via MCP, or a library call) a budget it can spend by itself without handing it a blank cheque.
- Teams that want a paper trail an auditor can verify: what the agent asked for, what the policy decided and why, and the tx hash.
- Anyone experimenting with agent-to-agent or agent-to-API micropayments on Stellar, where fast, cheap settlement makes small autonomous payments practical.

## What it does

| Capability | How |
|---|---|
| Pay XLM or any Stellar asset | Real classic `payment` operations, submitted to Horizon |
| Per-payment cap | Policy engine. Over cap returns `approval_required` (or `deny` if `approvalAboveCap: false`) |
| Rolling 24h cap, per asset | Policy engine, computed from the audit log (a sliding window, not a calendar day) |
| Destination allowlist | Policy engine. Empty allowlist = nobody can be paid. Never softened into an approval |
| Memo required | Policy engine (Stellar text memo, max 28 bytes) |
| Human approval | Unsigned XDR, valid 24h, signed by the owner key (`purse approve <xdr>`) |
| Limited agent signer | On-chain: agent key is a weight-1 signer, high threshold is 2 (see below) |
| Tamper-evident audit log | JSON lines, each entry holds the SHA-256 of the previous one; `verify-log` |
| Agent interface | MCP server (stdio) with `purse_pay`, `purse_policy`, `purse_balance`, `purse_audit_tail`; plus a CLI and a JS library |

## How to run

Requires Node 20+ (developed on Node 24). Dependencies: `@stellar/stellar-sdk`, `@modelcontextprotocol/sdk`, `zod`. No Rust/Soroban toolchain.

```bash
npm install
npm test          # 27 offline tests: policy engine, audit-log tamper detection, purse flow with a fake network. No internet needed.
npm run demo      # needs internet: creates throwaway testnet accounts via friendbot, runs the scenarios, rewrites docs/TESTNET-PROOF.md
```

Verify the committed demo log yourself (offline). Use the head hash printed in [docs/TESTNET-PROOF.md](docs/TESTNET-PROOF.md):

```bash
node src/cli.js verify-log --file docs/demo-audit-log.jsonl --expect-head <head hash from the proof file>
```

### Use it as a CLI

```bash
node src/cli.js init --allow G...MERCHANT      # creates owner + agent keys in ./.purse (git-ignored), funds via friendbot, sets signers/thresholds
node src/cli.js policy                         # edit .purse/policy.json to change caps/allowlist
node src/cli.js pay --to G... --amount 5 --memo invoice-7
node src/cli.js pay --to G... --amount 500 --memo big      # exit code 3, prints an unsigned XDR
node src/cli.js approve <xdr>                  # the OWNER signs and submits it (PURSE_OWNER_SECRET, or keys.json in this testnet setup)
node src/cli.js log --n 5
node src/cli.js verify-log                     # exit code 1 if the chain is broken
```

### Use it from an AI agent (MCP)

After `init`, add the server to an MCP client (for example Claude Desktop / Claude Code):

```json
{ "mcpServers": { "agent-purse": { "command": "node", "args": ["/path/to/stellar-agent-purse/src/mcp.js"], "env": { "PURSE_HOME": "/path/to/stellar-agent-purse/.purse" } } }
}
```

The agent gets four tools and never sees a secret key. It cannot change its own policy: that is a file the human edits. (Tested with the MCP SDK client over stdio: tool listing, policy, a denied payment, balance and audit tail all returned correctly.)

### Use it as a library

```js
import { Purse } from './src/purse.js';
import { StellarAdapter } from './src/stellar.js';
const purse = new Purse({ account, agentSecret, policy, logFile: 'audit.jsonl', adapter: new StellarAdapter() });
const result = await purse.pay({ destination, amount: '2.5', asset: 'XLM', memo: 'api-credits' });
// { status: 'paid' | 'denied' | 'approval_required' | 'failed', ... }
```

## Architecture

```
agent (LLM) --MCP/CLI/lib--> Purse.pay()
                               |  1. policy.evaluate(policy, request, spend history)   [pure, no I/O]
                               |  2. auditlog.append(decision)                          [hash-chained JSONL]
                               |  3a. allow    -> stellar.buildPayment -> sign with AGENT key -> Horizon -> append tx hash
                               |  3b. approval -> unsigned XDR returned; owner signs later via executeApproved()
                               |  3c. deny     -> nothing built, nothing signed
```

| File | Role |
|---|---|
| `src/policy.js`, `src/amount.js` | Pure policy engine and exact BigInt stroop arithmetic |
| `src/auditlog.js` | Append-only hash chain, canonical JSON, `verifyLines` |
| `src/stellar.js` | Only module that touches the network: friendbot, Horizon, tx building, signer setup, retries |
| `src/purse.js` | Orchestration: evaluate, log, sign, submit, approval execution |
| `src/cli.js`, `src/mcp.js`, `src/config.js` | CLI, MCP server, local state (`./.purse`) |
| `scripts/demo.js` | Testnet end-to-end demo, writes `docs/TESTNET-PROOF.md` |
| `test/` | `node:test` suites: policy, audit log, purse with a fake adapter |

### Policy decision order

1. Invalid amount, destination not allowlisted, unknown asset, missing memo, oversize memo: **deny** (these are never turned into approvals).
2. Amount above the per-payment cap: **approval_required** (this deliberately precedes the daily-cap check, because the daily cap limits what the agent does *alone*, not what a human approves).
3. Spend in the last 24h (same asset) plus this amount above the daily cap: **deny**.
4. Otherwise **allow**. Approved over-cap payments executed through the purse count toward later daily totals.

## What is enforced on-chain vs. in software

Be clear-eyed about this; it is the honest core of the design.

**Enforced by the Stellar network (cannot be bypassed by the software or the agent):**
- The purse account is the owner's account. The owner master key has weight 2, the agent key is added as a signer with weight 1, and thresholds are low=1, medium=1, high=2.
- The agent can therefore sign payments (medium) but **cannot** change signers or thresholds, set the master weight, or merge/delete the account (high threshold). The demo proves it: the agent's attempt to set the master weight to 0 is rejected by the network with `op_bad_auth` (see the proof file).
- Settlement, balances, trustlines, memo and asset semantics are Stellar's.

**Enforced only by this software (the policy engine):**
- Per-payment cap, daily cap, allowlist, memo requirement, the approval flow, and the audit log.
- Stellar classic accounts have no native spending limits, so **a key with medium-threshold signing power can pay anything the account holds**. If the agent's key leaks, or someone runs the agent key outside this purse, the policy is not protecting you. The agent key never leaves the purse process in this design, which is the actual control, but it is a software control.

## Honest limitations

- **Testnet only.** The network passphrase and endpoints are fixed to testnet. Keys generated by `init`/the demo are stored in plain JSON in an ignored folder; use a real secrets manager before anything serious.
- **Policy is not on-chain.** A Soroban smart-wallet/custom-account contract could enforce caps on-chain. That is the natural next step and is **not implemented** (no Soroban toolchain here; classic operations only).
- **Approval flow is real but minimal.** The XDR is a genuine unsigned Stellar transaction; the owner signs it with the CLI. It uses the account's current sequence number, so if the agent submits another payment first the approval becomes stale (`tx_bad_seq`) and a new approval request is needed. Approvals signed and submitted outside `purse approve` are valid on-chain but are not recorded in the log, so they will not count toward the daily cap.
- **Audit log guarantees.** It detects edits, deletions, insertions and reordering. It cannot detect removal of the *last* entries unless you saved the head hash earlier (`--expect-head`), and anyone with write access who rewrites the whole file consistently from the start can forge a fresh chain. Anchor the head hash somewhere you trust (for example in a Stellar memo or `manageData` entry) for stronger guarantees; that anchoring is **not implemented**.
- **No file locking.** One purse process per log file; concurrent writers could corrupt sequence numbers (verification would then flag it).
- **Policy is per-asset, not fiat-valued**, and has no per-destination or time-of-day rules. The agent signer can sign other medium-threshold operations if someone builds them; this purse only ever builds payments.
- The demo's "human approval" step is simulated by the demo script holding the owner key; in real use the owner signs on a separate device.
- Not security audited. Tests cover the policy engine, log verification and a fake-network purse flow; the Stellar adapter and MCP server were exercised by the demo and a manual MCP client run, not by automated tests.

## Testnet verification

[docs/TESTNET-PROOF.md](docs/TESTNET-PROOF.md) lists the account IDs and every transaction hash from the committed demo run (3 allowed payments, 1 blocked payment that never reached the network, 1 approval-required payment that a human then signed, the on-chain agent-takeover rejection, and the audit-log verification including a simulated tamper). Paste any hash into stellar.expert (testnet). The `.purse-demo/` folder holding the throwaway secret keys is git-ignored and was not committed.

## License

MIT, see [LICENSE](LICENSE).
