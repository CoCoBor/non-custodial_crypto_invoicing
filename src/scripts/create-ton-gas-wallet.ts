import { env } from "../config/env.js";
import { generateTonGasWallet } from "../crypto/ton.js";

if (env.tonGasWalletKey !== undefined) {
  console.error("TON_GAS_WALLET_KEY is already set. Move the TON out of that wallet before replacing it.");
  process.exit(1);
}

const wallet = await generateTonGasWallet();

console.log("Gas wallet address (send it a few TON; its first top-up deploys it):");
console.log(`  ${wallet.address}`);
console.log("");
console.log("Add this line to .env. It is encrypted with DATA_ENCRYPTION_KEY,");
console.log("so it only works together with that key:");
console.log(`TON_GAS_WALLET_KEY=${wallet.sealedKeyForEnv}`);
