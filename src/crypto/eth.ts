import { Wallet } from "ethers";
import { SealedSecret, sealSecret } from "../security/secret-envelope.js";
import { formatSealedSecretForEnv } from "./sol.js";

export function generateEthAddress(): {
  address: string;
  encryptedPrivateKey: SealedSecret;
} {
  const wallet = Wallet.createRandom();

  return {
    address: wallet.address,
    encryptedPrivateKey: sealSecret("ethereum-deposit-key", wallet.privateKey),
  };
}

export function generateEvmGasWallet(purpose: "ethereum-gas-wallet-key" | "bsc-gas-wallet-key"): {
  address: string;
  sealedKeyForEnv: string;
} {
  const wallet = Wallet.createRandom();
  return { address: wallet.address, sealedKeyForEnv: formatSealedSecretForEnv(sealSecret(purpose, wallet.privateKey)) };
}
