import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog, GENESIS } from '../src/auditlog.js';

function freshLog(n = 4) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purse-'));
  const file = path.join(dir, 'audit.jsonl');
  const log = new AuditLog(file);
  for (let i = 0; i < n; i++) log.append('decision', { i, amount: String(i + 1) }, 1000 + i);
  return { log, file };
}
const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
const write = (file, ls) => fs.writeFileSync(file, `${ls.join('\n')}\n`);

test('an untouched chain verifies and links to genesis', () => {
  const { log } = freshLog();
  const r = log.verify();
  assert.equal(r.ok, true);
  assert.equal(r.entries, 4);
  assert.equal(log.read()[0].prev, GENESIS);
  assert.equal(log.read()[1].prev, log.read()[0].hash);
});

test('an empty or missing log verifies as empty', () => {
  const r = new AuditLog(path.join(os.tmpdir(), 'does-not-exist.jsonl')).verify();
  assert.deepEqual([r.ok, r.entries], [true, 0]);
});

test('editing a field is detected at that entry', () => {
  const { log, file } = freshLog();
  const ls = lines(file);
  const e = JSON.parse(ls[2]);
  e.data.amount = '9999';
  ls[2] = JSON.stringify(e);
  write(file, ls);
  const r = log.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 2);
  assert.match(r.reason, /edited/);
});

test('editing an entry AND recomputing its own hash still breaks the next link', () => {
  const { log, file } = freshLog();
  const ls = lines(file);
  const e = JSON.parse(ls[1]);
  e.data.amount = '0';
  // attacker re-hashes this entry honestly
  e.hash = log.constructor === AuditLog ? (await_hash(e)) : e.hash;
  ls[1] = JSON.stringify(e);
  write(file, ls);
  const r = log.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 2);
  assert.match(r.reason, /chain broken/);
});

test('deleting a middle entry is detected', () => {
  const { log, file } = freshLog();
  const ls = lines(file);
  ls.splice(1, 1);
  write(file, ls);
  const r = log.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 1);
});

test('reordering entries is detected', () => {
  const { log, file } = freshLog();
  const ls = lines(file);
  [ls[1], ls[2]] = [ls[2], ls[1]];
  write(file, ls);
  assert.equal(log.verify().ok, false);
});

test('garbage lines are reported, not thrown', () => {
  const { log, file } = freshLog();
  fs.appendFileSync(file, 'not json\n');
  const r = log.verify();
  assert.equal(r.ok, false);
  assert.equal(r.brokenAt, 4);
});

test('tail truncation is only caught with a recorded head hash', () => {
  const { log, file } = freshLog();
  const head = log.head();
  write(file, lines(file).slice(0, 3));
  assert.equal(log.verify().ok, true); // honest limitation: a shorter valid chain looks valid
  const r = log.verify({ expectedHead: head });
  assert.equal(r.ok, false);
  assert.match(r.reason, /truncated/);
});

test('key order in stored JSON does not change the hash', () => {
  const { log, file } = freshLog(2);
  const ls = lines(file).map((l) => { const o = JSON.parse(l); return JSON.stringify(Object.fromEntries(Object.entries(o).reverse())); });
  write(file, ls);
  assert.equal(log.verify().ok, true);
});

import { hashEntry } from '../src/auditlog.js';
function await_hash(e) { return hashEntry(e); }
