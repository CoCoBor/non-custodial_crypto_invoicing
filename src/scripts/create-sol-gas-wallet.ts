import { env } from "../config/env.js";
import { generateSolGasWallet } from "../crypto/sol.js";

if (env.solGasWalletKey !== undefined) {
  console.error(
    "SOL_GAS_WALLET_KEY is already set. Move the SOL out of that wallet before replacing it.",
  );
  process.exit(1);
}

const wallet = await generateSolGasWallet();

console.log("Gas wallet address (send it about 0.05 SOL):");
console.log(`  ${wallet.address}`);
console.log("");
console.log("Add this line to .env. It is encrypted with DATA_ENCRYPTION_KEY,");
console.log("so it only works together with that key:");
console.log(`SOL_GAS_WALLET_KEY=${wallet.sealedKeyForEnv}`);
