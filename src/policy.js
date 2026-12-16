import { toStroops, fromStroops } from './amount.js';

/**
 * Pure policy engine: no I/O, no clock, no network. Everything it needs is passed in,
 * which is what makes it unit-testable offline.
 *
 * Policy shape:
 * {
 *   allowlist: ["G...", ...],            // destinations the agent may pay; empty = nobody
 *   requireMemo: true,                   // every payment must carry a memo
 *   approvalAboveCap: true,              // over per-payment cap => "approval_required" instead of "deny"
 *   assets: {                            // per-asset limits; an asset not listed is denied
 *     "XLM": { perPaymentCap: "50", dailyCap: "100" },
 *     "AGENTUSD:G<issuer>": { perPaymentCap: "20", dailyCap: "50" }
 *   }
 * }
 *
 * Request: { destination, asset: "XLM" | "CODE:ISSUER", amount: "1.5", memo?: string }
 * History: [{ ts: epochMs, asset, amount }]  executed spends only.
 *
 * Decision: { decision: "allow" | "deny" | "approval_required", reasons: string[] }
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MEMO_MAX = 28; // Stellar text memo limit in bytes

export function validatePolicy(policy) {
  const problems = [];
  if (!policy || typeof policy !== 'object') return ['policy must be an object'];
  if (!Array.isArray(policy.allowlist)) problems.push('allowlist must be an array');
  if (!policy.assets || typeof policy.assets !== 'object') problems.push('assets must be an object');
  for (const [asset, lim] of Object.entries(policy.assets ?? {})) {
    for (const k of ['perPaymentCap', 'dailyCap']) {
      try { toStroops(lim?.[k]); } catch { problems.push(`assets.${asset}.${k} must be a positive decimal string`); }
    }
  }
  return problems;
}

export function evaluate(policy, request, history = [], now = Date.now()) {
  const problems = validatePolicy(policy);
  if (problems.length) return { decision: 'deny', reasons: problems.map((p) => `invalid policy: ${p}`) };

  const deny = [];
  let amount;
  try {
    amount = toStroops(request.amount);
    if (amount <= 0n) throw new Error('amount must be greater than zero');
  } catch (e) {
    return { decision: 'deny', reasons: [e.message] };
  }

  // Hard rules first: these always produce "deny", never "approval_required",
  // because a human signing a payment to a stranger is not what the allowlist is for.
  if (!policy.allowlist.includes(request.destination)) {
    deny.push(`destination ${request.destination} is not on the allowlist`);
  }
  const limits = policy.assets[request.asset];
  if (!limits) deny.push(`asset ${request.asset} is not permitted by policy`);

  if (policy.requireMemo) {
    const memo = request.memo;
    if (typeof memo !== 'string' || memo.length === 0) deny.push('a memo is required by policy');
  }
  if (typeof request.memo === 'string' && Buffer.byteLength(request.memo) > DEFAULT_MEMO_MAX) {
    deny.push(`memo exceeds ${DEFAULT_MEMO_MAX} bytes`);
  }

  if (deny.length) return { decision: 'deny', reasons: deny };

  // Over the per-payment cap: a human decides. This deliberately comes before the daily-cap
  // check, because the daily cap limits what the agent can do on its own, not what a human approves.
  if (amount > toStroops(limits.perPaymentCap)) {
    const reason = `amount ${fromStroops(amount)} exceeds per-payment cap ${limits.perPaymentCap} ${request.asset}`;
    return policy.approvalAboveCap === false
      ? { decision: 'deny', reasons: [reason] }
      : { decision: 'approval_required', reasons: [reason] };
  }

  const spent = history
    .filter((h) => h.asset === request.asset && h.ts <= now && now - h.ts < DAY_MS)
    .reduce((sum, h) => sum + toStroops(h.amount), 0n);
  if (spent + amount > toStroops(limits.dailyCap)) {
    return {
      decision: 'deny',
      reasons: [`rolling 24h cap exceeded: spent ${fromStroops(spent)} + ${fromStroops(amount)} > ${limits.dailyCap} ${request.asset}`],
    };
  }
  return { decision: 'allow', reasons: ['within policy'] };
}
