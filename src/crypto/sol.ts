import { randomBytes } from "node:crypto";
import {
  createKeyPairSignerFromPrivateKeyBytes,
  getAddressEncoder,
  getBase58Decoder,
} from "@solana/kit";
import {
  SealedSecret,
  SecretPurpose,
  sealSecret,
} from "../security/secret-envelope.js";

async function generateSolKey(): Promise<{ address: string; secret: string }> {
  const seed = new Uint8Array(randomBytes(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);

  const keyPair = new Uint8Array(64);
  keyPair.set(seed, 0);
  keyPair.set(getAddressEncoder().encode(signer.address), 32);
  const secret = getBase58Decoder().decode(keyPair);

  seed.fill(0);
  keyPair.fill(0);

  return { address: signer.address, secret };
}

async function generateSealedSolKey(purpose: SecretPurpose) {
  const { address, secret } = await generateSolKey();
  return { address, sealed: sealSecret(purpose, secret) };
}

export async function generateSolAddress(): Promise<{
  address: string;
  encryptedPrivateKey: SealedSecret;
}> {
  const { address, sealed } = await generateSealedSolKey("solana-deposit-key");
  return { address, encryptedPrivateKey: sealed };
}

export async function generateSolGasWallet(): Promise<{
  address: string;
  sealedKeyForEnv: string;
}> {
  const { address, sealed } = await generateSealedSolKey("solana-gas-wallet-key");
  return { address, sealedKeyForEnv: formatSealedSecretForEnv(sealed) };
}

export function formatSealedSecretForEnv(sealed: SealedSecret): string {
  return [
    String(sealed.keyVersion),
    sealed.initialisationVector.toString("base64"),
    sealed.authenticationTag.toString("base64"),
    sealed.ciphertext.toString("base64"),
  ].join(".");
}
