import {
  Asset, BASE_FEE, Horizon, Keypair, Memo, Networks, Operation, TransactionBuilder,
} from '@stellar/stellar-sdk';

export const TESTNET = {
  horizon: 'https://horizon-testnet.stellar.org',
  friendbot: 'https://friendbot.stellar.org',
  passphrase: Networks.TESTNET,
  explorer: 'https://stellar.expert/explorer/testnet',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retry(fn, { tries = 4, delay = 1500, label = 'operation' } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (e.noRetry) throw e;
      await sleep(delay * (i + 1));
    }
  }
  throw new Error(`${label} failed after ${tries} attempts: ${last?.message ?? last}`);
}

/** Transaction hash as lowercase hex (the SDK returns raw bytes). */
export function txHash(tx) {
  return Buffer.from(tx.hash()).toString('hex');
}

/** "XLM" -> native, "CODE:ISSUER" -> credit asset. */
export function parseAsset(key) {
  if (key === 'XLM' || key === 'native') return Asset.native();
  const [code, issuer] = key.split(':');
  if (!code || !issuer) throw new Error(`Invalid asset "${key}" (use XLM or CODE:ISSUER)`);
  return new Asset(code, issuer);
}

export function assetKey(asset) {
  return asset.isNative() ? 'XLM' : `${asset.getCode()}:${asset.getIssuer()}`;
}

/** Thin wrapper over Horizon. Everything that touches the network lives here. */
export class StellarAdapter {
  constructor(network = TESTNET) {
    this.network = network;
    this.server = new Horizon.Server(network.horizon);
  }

  async fund(publicKey) {
    return retry(async () => {
      const res = await fetch(`${this.network.friendbot}/?addr=${encodeURIComponent(publicKey)}`);
      // Friendbot returns 400 if the account already exists; that is fine for our purposes.
      if (!res.ok && !(await res.text()).includes('createAccountAlreadyExist')) {
        throw new Error(`friendbot HTTP ${res.status}`);
      }
      await this.server.loadAccount(publicKey);
      return publicKey;
    }, { label: `friendbot funding ${publicKey}` });
  }

  loadAccount(publicKey) {
    return retry(() => this.server.loadAccount(publicKey), { label: 'loadAccount' });
  }

  async balances(publicKey) {
    const acct = await this.loadAccount(publicKey);
    return acct.balances.map((b) => ({
      asset: b.asset_type === 'native' ? 'XLM' : `${b.asset_code}:${b.asset_issuer}`,
      balance: b.balance,
    }));
  }

  /**
   * Build a payment from `source` (the purse account). Not signed.
   * timeoutSeconds: validity window. Approval requests use a long one so a human has time.
   */
  async buildPayment({ source, destination, asset, amount, memo, timeoutSeconds = 120 }) {
    const account = await this.loadAccount(source);
    const builder = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.network.passphrase })
      .addOperation(Operation.payment({ destination, asset: parseAsset(asset), amount: String(amount) }));
    if (memo) builder.addMemo(Memo.text(memo));
    return builder.setTimeout(timeoutSeconds).build();
  }

  /** Submit a signed transaction. Returns { ok, hash, ledger } or { ok:false, hash, codes }. */
  async submit(tx) {
    const hash = txHash(tx);
    try {
      const res = await retry(async () => {
        try { return await this.server.submitTransaction(tx); } catch (e) {
          // A definitive rejection from the network must not be retried.
          if (e.response?.data?.extras?.result_codes) { e.noRetry = true; }
          throw e;
        }
      }, { label: 'submitTransaction' });
      return { ok: true, hash: res.hash, ledger: res.ledger };
    } catch (e) {
      const codes = e.cause?.response?.data?.extras?.result_codes ?? e.response?.data?.extras?.result_codes;
      return { ok: false, hash, codes: codes ?? null, error: e.message };
    }
  }

  /** Sign + submit a list of operations from one source account. Used for setup. */
  async runOps(sourceSecret, ops, signers = []) {
    const kp = Keypair.fromSecret(sourceSecret);
    const account = await this.loadAccount(kp.publicKey());
    const b = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.network.passphrase });
    ops.forEach((op) => b.addOperation(op));
    const tx = b.setTimeout(120).build();
    tx.sign(kp, ...signers);
    return this.submit(tx);
  }
}

/**
 * On-chain setup of the purse account: the owner key keeps full control (weight 2) and the
 * agent key is added as a limited signer (weight 1). Thresholds low=1, med=1, high=2 mean the
 * agent can sign payments but can NOT change signers/thresholds or merge the account.
 */
export function purseSetupOp(agentPublic) {
  return Operation.setOptions({
    masterWeight: 2,
    lowThreshold: 1,
    medThreshold: 1,
    highThreshold: 2,
    signer: { ed25519PublicKey: agentPublic, weight: 1 },
  });
}

export { Keypair, Operation, Asset, TransactionBuilder, BASE_FEE };
