import litecore from "bitcore-lib-ltc";
import { SealedSecret, sealSecret } from "../security/secret-envelope.js";

export function generateLtcAddress(): {
  address: string;
  encryptedPrivateKey: SealedSecret;
} {
  const network = litecore.Networks.livenet;
  const privateKey = new litecore.PrivateKey(undefined, network);

  return {
    address: privateKey.toAddress().toString(),
    encryptedPrivateKey: sealSecret("litecoin-deposit-key", privateKey.toWIF()),
  };
}
