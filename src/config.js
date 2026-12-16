import fs from 'node:fs';
import path from 'node:path';
import { Purse } from './purse.js';
import { StellarAdapter } from './stellar.js';

/** All local state lives in one directory (default ./.purse, git-ignored). */
export function home() {
  return path.resolve(process.env.PURSE_HOME ?? '.purse');
}

export const paths = (dir = home()) => ({
  dir,
  keys: path.join(dir, 'keys.json'),      // SECRET: testnet throwaway keys, never commit
  policy: path.join(dir, 'policy.json'),
  log: path.join(dir, 'audit.jsonl'),
});

export function writeSecret(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), { mode: 0o600 });
}

export function readJson(file) {
  if (!fs.existsSync(file)) throw new Error(`Missing ${file}. Run "node src/cli.js init" first.`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function loadPurse(dir = home(), adapter = new StellarAdapter()) {
  const p = paths(dir);
  const keys = readJson(p.keys);
  return new Purse({
    account: keys.account,
    agentSecret: keys.agentSecret,
    policy: readJson(p.policy),
    logFile: p.log,
    adapter,
  });
}
