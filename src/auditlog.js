import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const GENESIS = '0'.repeat(64);

/** Deterministic JSON: object keys sorted recursively so the hash does not depend on key order. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function hashEntry(entry) {
  const { hash: _ignored, ...body } = entry;
  return createHash('sha256').update(canonical(body)).digest('hex');
}

/**
 * Append-only JSON-lines log. Each line: { seq, ts, type, data, prev, hash }
 * where hash = sha256(canonical({seq, ts, type, data, prev})) and prev is the previous entry's hash.
 */
export class AuditLog {
  constructor(file) {
    this.file = file;
  }

  read() {
    if (!fs.existsSync(this.file)) return [];
    return fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  head() {
    const entries = this.read();
    return entries.length ? entries[entries.length - 1].hash : GENESIS;
  }

  append(type, data, ts = Date.now()) {
    const entries = this.read();
    const prev = entries.length ? entries[entries.length - 1].hash : GENESIS;
    const body = { seq: entries.length, ts, type, data, prev };
    const entry = { ...body, hash: hashEntry(body) };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
    return entry;
  }

  verify(opts) {
    let raw = '';
    if (fs.existsSync(this.file)) raw = fs.readFileSync(this.file, 'utf8');
    return verifyLines(raw.split('\n').filter(Boolean), opts);
  }
}

/**
 * Verify a chain. Detects edited fields, deleted or inserted entries in the middle,
 * reordering, and unparsable lines. Truncating the tail is only detectable if the caller
 * supplies the head hash they previously recorded (opts.expectedHead) or entry count.
 */
export function verifyLines(lines, { expectedHead } = {}) {
  let prev = GENESIS;
  for (let i = 0; i < lines.length; i++) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { return fail(i, 'line is not valid JSON'); }
    if (e.seq !== i) return fail(i, `sequence is ${e.seq}, expected ${i} (entry deleted, inserted or reordered)`);
    if (e.prev !== prev) return fail(i, 'prev hash does not match the previous entry (chain broken)');
    if (hashEntry(e) !== e.hash) return fail(i, 'entry contents do not match its hash (entry was edited)');
    prev = e.hash;
  }
  if (expectedHead && expectedHead !== prev) {
    return { ok: false, entries: lines.length, head: prev, brokenAt: lines.length, reason: 'head hash differs from the expected head (log truncated or extended)' };
  }
  return { ok: true, entries: lines.length, head: prev };

  function fail(i, reason) {
    return { ok: false, entries: lines.length, head: prev, brokenAt: i, reason };
  }
}
