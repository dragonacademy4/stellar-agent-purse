#!/usr/bin/env node
// MCP server (stdio). Exposes the purse to an AI agent. The agent never sees any secret key
// and cannot widen its own policy: policy is a file the human edits, loaded at startup.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AuditLog } from './auditlog.js';
import { loadPurse, paths } from './config.js';

const purse = loadPurse();
const server = new McpServer({ name: 'stellar-agent-purse', version: '0.1.0' });
const text = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o, null, 2) }] });

server.registerTool('purse_pay', {
  description: 'Pay on Stellar TESTNET within the human-set spending policy. Returns status paid | denied | approval_required | failed. '
    + 'approval_required returns an unsigned XDR that a human must sign; do not try to sign it yourself.',
  inputSchema: {
    destination: z.string().describe('Stellar account ID (G...)'),
    amount: z.string().describe('Decimal amount, e.g. "2.5"'),
    asset: z.string().default('XLM').describe('XLM or CODE:ISSUER'),
    memo: z.string().optional().describe('Text memo (max 28 bytes). Required if the policy says so.'),
  },
}, async (args) => text(await purse.pay(args)));

server.registerTool('purse_policy', {
  description: 'Show the spending policy that applies to this agent (read-only).',
  inputSchema: {},
}, async () => text(purse.policy));

server.registerTool('purse_balance', {
  description: 'Show balances of the purse account.',
  inputSchema: {},
}, async () => text(await purse.balances()));

server.registerTool('purse_audit_tail', {
  description: 'Show the latest audit-log entries and whether the hash chain verifies.',
  inputSchema: { n: z.number().int().min(1).max(50).default(5) },
}, async ({ n }) => {
  const log = new AuditLog(paths().log);
  return text({ verify: log.verify(), entries: log.read().slice(-n) });
});

await server.connect(new StdioServerTransport());
