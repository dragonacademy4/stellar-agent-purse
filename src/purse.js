import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { AuditLog } from './auditlog.js';
import { evaluate } from './policy.js';
import { txHash } from './stellar.js';

/**
 * The Purse glues the pieces together:  policy engine -> audit log -> Stellar adapter.
 * It holds the AGENT secret only. The owner secret is never needed to make allowed payments.
 */
export class Purse {
  /**
   * @param {object} o
   * @param {string} o.account        purse (owner) account public key, the payment source
   * @param {string} o.agentSecret    agent signing key (a limited signer on `account`)
   * @param {object} o.policy
   * @param {string} o.logFile
   * @param {object} o.adapter        StellarAdapter (or a test double)
   * @param {() => number} [o.now]
   */
  constructor({ account, agentSecret, policy, logFile, adapter, now = Date.now }) {
    this.account = account;
    this.agent = Keypair.fromSecret(agentSecret);
    this.policy = policy;
    this.log = new AuditLog(logFile);
    this.adapter = adapter;
    this.now = now;
  }

  /** Executed spends, derived from the audit log (single source of truth). */
  spendHistory() {
    return this.log.read()
      .filter((e) => e.type === 'tx_submitted' || e.type === 'approval_executed')
      .map((e) => ({ ts: e.ts, asset: e.data.asset, amount: e.data.amount }));
  }

  /**
   * Ask the purse to pay. Returns one of
   *  { status: 'paid', hash, ledger }
   *  { status: 'denied', reasons }
   *  { status: 'approval_required', reasons, xdr, hash }   (unsigned XDR for the owner to sign)
   *  { status: 'failed', hash, codes }                     (policy allowed it, network refused)
   */
  async pay({ destination, asset = 'XLM', amount, memo }) {
    const request = { destination, asset, amount: String(amount), memo: memo ?? null };
    const verdict = evaluate(this.policy, request, this.spendHistory(), this.now());
    this.log.append('decision', { request, ...verdict }, this.now());

    if (verdict.decision === 'deny') return { status: 'denied', reasons: verdict.reasons };

    if (verdict.decision === 'approval_required') {
      const tx = await this.adapter.buildPayment({
        source: this.account, ...request, memo: memo || undefined, timeoutSeconds: 24 * 3600,
      });
      const xdr = tx.toXDR();
      const hash = txHash(tx);
      this.log.append('approval_prepared', { request, hash, xdr }, this.now());
      return { status: 'approval_required', reasons: verdict.reasons, xdr, hash };
    }

    const tx = await this.adapter.buildPayment({ source: this.account, ...request, memo: memo || undefined });
    tx.sign(this.agent);
    const res = await this.adapter.submit(tx);
    if (!res.ok) {
      this.log.append('tx_failed', { request, hash: res.hash, codes: res.codes, error: res.error }, this.now());
      return { status: 'failed', hash: res.hash, codes: res.codes };
    }
    this.log.append('tx_submitted', { ...request, hash: res.hash, ledger: res.ledger }, this.now());
    return { status: 'paid', hash: res.hash, ledger: res.ledger };
  }

  /**
   * Human approval path: the owner signs a prepared XDR and submits it. The purse checks the XDR
   * matches an approval it prepared (so it only ever countersigns what it showed the human) and
   * records the execution, which counts toward the rolling cap.
   */
  async executeApproved(xdr, ownerSecret) {
    const tx = TransactionBuilder.fromXDR(xdr, this.adapter.network.passphrase);
    const hash = txHash(tx);
    const prepared = this.log.read().find((e) => e.type === 'approval_prepared' && e.data.hash === hash);
    if (!prepared) throw new Error('XDR does not match any approval this purse prepared');
    if (this.log.read().some((e) => e.type === 'approval_executed' && e.data.hash === hash)) {
      throw new Error('this approval was already executed');
    }
    tx.sign(Keypair.fromSecret(ownerSecret));
    const res = await this.adapter.submit(tx);
    if (!res.ok) {
      this.log.append('tx_failed', { request: prepared.data.request, hash, codes: res.codes, error: res.error }, this.now());
      return { status: 'failed', hash, codes: res.codes };
    }
    const { destination, asset, amount, memo } = prepared.data.request;
    this.log.append('approval_executed', { destination, asset, amount, memo, hash: res.hash, ledger: res.ledger }, this.now());
    return { status: 'paid', hash: res.hash, ledger: res.ledger };
  }

  balances() {
    return this.adapter.balances(this.account);
  }
}
