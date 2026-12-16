// Exact decimal arithmetic for Stellar amounts (7 decimal places) using BigInt stroops.
const SCALE = 10_000_000n;

/** Parse a decimal string like "12.5" into stroops (BigInt). Throws on invalid input. */
export function toStroops(value) {
  const s = String(value).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(s)) throw new Error(`Invalid amount "${value}" (positive decimal, max 7 places)`);
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * SCALE + BigInt(frac.padEnd(7, '0'));
}

/** Format stroops (BigInt) as a decimal string with no trailing zeros. */
export function fromStroops(stroops) {
  const whole = stroops / SCALE;
  const frac = (stroops % SCALE).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}
