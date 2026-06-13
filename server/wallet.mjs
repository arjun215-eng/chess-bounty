// House wallet + Unlink wiring (server-side, custodial).
//
// The house holds:
//   - a real EVM keypair on Arc testnet (the address the operator funds with USDC)
//   - an Unlink account (from a BIP-39 mnemonic) that holds the shielded "float"
//     used to pay winners and receive losing wagers.
//
// Both are generated once and persisted to data/house.json (mode 600).
import { readFileSync, writeFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createWalletClient, createPublicClient, http, defineChain, formatUnits, parseUnits } from 'viem';
import { privateKeyToAccount, generatePrivateKey, generateMnemonic, english } from 'viem/accounts';
import { createUnlinkAdmin } from '@unlink-xyz/sdk/admin';
import { account as unlinkAccount, createUnlinkClient, evm as unlinkEvm } from '@unlink-xyz/sdk/client';
import { ROOT, cfg } from './env.mjs';

const C = cfg();
const DATA_DIR = join(ROOT, 'data');
const HOUSE_FILE = join(DATA_DIR, 'house.json');

export const arcTestnet = defineChain({
  id: C.chainId,
  name: 'Arc Testnet',
  nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
  rpcUrls: { default: { http: [C.arcRpcUrl] } },
  blockExplorers: { default: { name: 'Arcscan', url: 'https://testnet.arcscan.app' } },
  testnet: true,
});

// Minimal ERC-20 ABI for balance reads.
const ERC20 = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'decimals', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
];

function loadOrCreateHouse() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (existsSync(HOUSE_FILE)) {
    return JSON.parse(readFileSync(HOUSE_FILE, 'utf8'));
  }
  const data = {
    evmPrivateKey: generatePrivateKey(),
    unlinkMnemonic: generateMnemonic(english),
    createdAt: new Date().toISOString(),
  };
  writeFileSync(HOUSE_FILE, JSON.stringify(data, null, 2));
  chmodSync(HOUSE_FILE, 0o600);
  return data;
}

let house = null; // singleton

export async function getHouse() {
  if (house) return house;
  const data = loadOrCreateHouse();

  const evmAccount = privateKeyToAccount(data.evmPrivateKey);
  const walletClient = createWalletClient({ account: evmAccount, chain: arcTestnet, transport: http(C.arcRpcUrl) });
  const publicClient = createPublicClient({ chain: arcTestnet, transport: http(C.arcRpcUrl) });

  const admin = createUnlinkAdmin({
    environment: C.unlinkEnv,
    apiKey: C.unlinkApiKey,
    dangerouslyAllowBrowser: false,
  });

  const uAccount = unlinkAccount.fromMnemonic({ mnemonic: data.unlinkMnemonic });
  const unlinkAddress = await uAccount.getAddress();

  const client = createUnlinkClient({
    environment: C.unlinkEnv,
    account: uAccount,
    evm: unlinkEvm.fromViem({ walletClient, publicClient }),
    register: (payload) => admin.users.register(payload),
    authorizationToken: {
      provider: () => admin.authorizationTokens.issue({ unlinkAddress }),
    },
  });

  house = {
    evmAddress: evmAccount.address,
    unlinkAddress,
    evmAccount, walletClient, publicClient, admin, client,
    registered: false,
  };
  return house;
}

export async function ensureHouseRegistered() {
  const h = await getHouse();
  if (h.registered) return h;
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      await h.client.ensureRegistered();
      h.registered = true;
      return h;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

// ---- balance helpers (amounts returned as decimal-string USDC) ----------
export async function houseEvmUsdcBalance() {
  const h = await getHouse();
  const raw = await h.publicClient.readContract({ address: C.usdc, abi: ERC20, functionName: 'balanceOf', args: [h.evmAddress] });
  return formatUnits(raw, C.usdcDecimals);
}

export async function houseShieldedRaw() {
  const h = await getHouse();
  const { balances } = await h.admin.users.getBalances({ address: h.unlinkAddress, token: C.usdc });
  const b = (balances || []).find((x) => (x.token || '').toLowerCase() === C.usdc) || balances?.[0];
  return BigInt(b?.amount ?? b?.balance ?? '0');
}

export async function houseShieldedUsdc() {
  try {
    return formatUnits(await houseShieldedRaw(), C.usdcDecimals);
  } catch {
    return '0';
  }
}

// Shielded USDC for any registered Unlink address (admin read). Used to show a
// remembered player's balance on reload without deriving their account.
export async function shieldedUsdcOf(address) {
  if (!address) return '0';
  const h = await getHouse();
  try {
    const { balances } = await h.admin.users.getBalances({ address, token: C.usdc });
    const b = (balances || []).find((x) => (x.token || '').toLowerCase() === C.usdc) || balances?.[0];
    return formatUnits(BigInt(b?.amount ?? b?.balance ?? '0'), C.usdcDecimals);
  } catch {
    return '0';
  }
}

// USDC -> smallest-unit string
export function toUnits(usdc) {
  return parseUnits(String(usdc), C.usdcDecimals).toString();
}
export function fromUnits(raw) {
  return formatUnits(BigInt(raw), C.usdcDecimals);
}
