// Minimal .env loader (no dependency). Loads KEY=VALUE lines into process.env
// without overwriting values already present in the environment.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, '..');

export function loadEnv(path = join(ROOT, '.env')) {
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

// Auto-load on first import. env.mjs has only node-builtin deps, so under ESM
// post-order evaluation it runs before any module that captures cfg() at the
// top level (e.g. wallet.mjs) — guaranteeing the API key is present.
loadEnv();

export function cfg() {
  return {
    unlinkEnv: process.env.UNLINK_ENV || 'arc-testnet',
    unlinkApiKey: process.env.UNLINK_API_KEY || '',
    dynamicEnvId: process.env.DYNAMIC_ENV_ID || '',
    chainId: Number(process.env.CHAIN_ID || 5042002),
    usdc: (process.env.USDC_ADDRESS || '0x3600000000000000000000000000000000000000').toLowerCase(),
    usdcDecimals: Number(process.env.USDC_DECIMALS || 6),
    arcRpcUrl: process.env.ARC_RPC_URL || 'https://rpc.testnet.arc.network',
    publicRpcUrl: process.env.PUBLIC_RPC_URL || 'https://rpc.testnet.arc.network',
    appId: process.env.APP_ID || 'chess-unlink',
    minStakeUsdc: Number(process.env.MIN_STAKE_USDC || 5),
    maxStakeUsdc: Number(process.env.MAX_STAKE_USDC || 100),
    gasReserveUsdc: Number(process.env.GAS_RESERVE_USDC || 3),
    socketPath: process.env.SOCKET_PATH || join(ROOT, 'run', 'app.sock'),
    port: process.env.PORT ? Number(process.env.PORT) : null,
  };
}
