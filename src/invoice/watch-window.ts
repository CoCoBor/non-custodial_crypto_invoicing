export const WATCH_AFTER_CLOSE_MS = 7 * 24 * 60 * 60 * 1000;

export const ROUTE_GRACE_MS = 24 * 60 * 60 * 1000;

export function watchUntil(closedAt: number): number {
  return closedAt + WATCH_AFTER_CLOSE_MS;
}
