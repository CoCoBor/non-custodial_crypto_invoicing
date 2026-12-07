export function percentToBasisPoints(
  percent: number,
  min: number,
  max: number,
): bigint | undefined {
  if (!Number.isFinite(percent) || percent < min || percent > max) return undefined;
  const basisPoints = Math.round(percent * 100);
  if (Math.abs(basisPoints - percent * 100) > 1e-9) return undefined;
  return BigInt(basisPoints);
}
