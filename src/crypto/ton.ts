import { mnemonicNew, mnemonicToPrivateKey } from "@ton/crypto";
import { WalletContractV5R1 } from "@ton/ton";
import { SealedSecret, sealSecret } from "../security/secret-envelope.js";
import { formatSealedSecretForEnv } from "./sol.js";

export async function generateTonAddress(): Promise<{
  address: string;
  encryptedPrivateKey: SealedSecret;
}> {
  const words = await mnemonicNew(24);
  const keyPair = await mnemonicToPrivateKey(words);
  const wallet = WalletContractV5R1.create({
    workchain: 0,
    publicKey: keyPair.publicKey,
  });
  keyPair.secretKey.fill(0);

  // WHY: non-bounceable (UQ…) form: until its first payout the wallet has no code, and wallets send a
  // bounceable payment to it straight back to the payer.
  const address = wallet.address.toString({
    urlSafe: true,
    bounceable: false,
    testOnly: false,
  });

  return {
    address,
    encryptedPrivateKey: sealSecret("ton-deposit-key", words.join(" ")),
  };
}

export async function generateTonGasWallet(): Promise<{
  address: string;
  sealedKeyForEnv: string;
}> {
  const words = await mnemonicNew(24);
  const keyPair = await mnemonicToPrivateKey(words);
  const wallet = WalletContractV5R1.create({ workchain: 0, publicKey: keyPair.publicKey });
  keyPair.secretKey.fill(0);
  return {
    address: wallet.address.toString({ urlSafe: true, bounceable: false, testOnly: false }),
    sealedKeyForEnv: formatSealedSecretForEnv(sealSecret("ton-gas-wallet-key", words.join(" "))),
  };
}
