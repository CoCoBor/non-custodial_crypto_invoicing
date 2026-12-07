import { Wallet } from "ethers";

import { tronAddressFromEvm } from "../chains/tron-address.js";
import { sealSecret, type SealedSecret } from "../security/secret-envelope.js";
import { formatSealedSecretForEnv } from "./sol.js";

export function generateTronAddress(): { address: string; encryptedPrivateKey: SealedSecret } {
  const wallet = Wallet.createRandom();
  return { address: tronAddressFromEvm(wallet.address), encryptedPrivateKey: sealSecret("tron-deposit-key", wallet.privateKey) };
}

export function generateTronGasWallet(): { address: string; sealedKeyForEnv: string } {
  const wallet = Wallet.createRandom();
  return {
    address: tronAddressFromEvm(wallet.address),
    sealedKeyForEnv: formatSealedSecretForEnv(sealSecret("tron-gas-wallet-key", wallet.privateKey)),
  };
}
