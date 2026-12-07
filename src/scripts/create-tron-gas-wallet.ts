import { env } from "../config/env.js";
import { generateTronGasWallet } from "../crypto/tron.js";

if (env.trxGasWalletKey !== undefined) {
  console.error("TRX_GAS_WALLET_KEY is already set. Move the TRX out of that wallet before replacing it.");
  process.exit(1);
}

const wallet = generateTronGasWallet();

console.log("Gas wallet address (send it some TRX for USDT payout fees):");
console.log(`  ${wallet.address}`);
console.log("");
console.log("Add this line to .env. It is encrypted with DATA_ENCRYPTION_KEY,");
console.log("so it only works together with that key:");
console.log(`TRX_GAS_WALLET_KEY=${wallet.sealedKeyForEnv}`);
