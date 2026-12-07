import { decodeBase58, encodeBase58, getAddress, sha256, toBeArray } from "ethers";

const MAINNET_PREFIX = 0x41;
const ADDRESS_BYTES = 21;

function checksum(payload: Uint8Array): Buffer {
  return Buffer.from(sha256(sha256(payload)).slice(2), "hex").subarray(0, 4);
}

export function tronAddressBytes(address: string): Buffer | undefined {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return undefined;
  let decoded: Buffer;
  try {
    decoded = Buffer.from(toBeArray(decodeBase58(address)));
  } catch {
    return undefined;
  }
  if (decoded.length !== ADDRESS_BYTES + 4) return undefined;
  const payload = decoded.subarray(0, ADDRESS_BYTES);
  if (payload[0] !== MAINNET_PREFIX) return undefined;
  if (!checksum(payload).equals(decoded.subarray(ADDRESS_BYTES))) return undefined;
  return Buffer.from(payload);
}

export function isValidTronAddress(address: string): boolean {
  const bytes = tronAddressBytes(address);
  return bytes !== undefined && bytes.subarray(1).some((byte) => byte !== 0);
}

export function tronAddressFromBytes(bytes: Uint8Array): string {
  if (bytes.length !== ADDRESS_BYTES || bytes[0] !== MAINNET_PREFIX) throw new Error("not a 21-byte Tron address");
  return encodeBase58(Buffer.concat([bytes, checksum(bytes)]));
}

export function tronAddressFromEvm(evmAddress: string): string {
  return tronAddressFromBytes(Buffer.concat([Buffer.from([MAINNET_PREFIX]), Buffer.from(getAddress(evmAddress).slice(2), "hex")]));
}

export function evmFormOfTronAddress(address: string): string | undefined {
  const bytes = tronAddressBytes(address);
  return bytes === undefined ? undefined : getAddress("0x" + bytes.subarray(1).toString("hex"));
}
