export type SavedTxFate<T> =
  | { fate: "landed"; seen: T }
  | { fate: "can_land" }
  | { fate: "wait"; reason: string }
  | { fate: "lost" };

export type LandingWindow = "open" | "closed" | { closing: string } | { unavailable: string };

export type SavedTxPort<T> = {
  lookup: () => Promise<T | null | undefined>;
  lookupFailed: string;
  window: () => Promise<LandingWindow>;
  windowBeforeLookup?: boolean;
  confirmUnknown?: () => Promise<"unknown" | { wait: string }>;
};

export function windowFromHead(input: { head: bigint; lastValid: bigint; margin: bigint; closing: string }): LandingWindow {
  if (input.head <= input.lastValid) return "open";
  if (input.head <= input.lastValid + input.margin) return { closing: input.closing };
  return "closed";
}

export async function savedTxFate<T>(port: SavedTxPort<T>): Promise<SavedTxFate<T>> {
  const wait = (reason: string): SavedTxFate<T> => ({ fate: "wait", reason });

  let window = port.windowBeforeLookup ? await port.window() : undefined;
  if (typeof window === "object" && "unavailable" in window) return wait(window.unavailable);

  const first = await port.lookup();
  if (first === undefined) return wait(port.lookupFailed);
  if (first !== null) return { fate: "landed", seen: first };

  window ??= await port.window();
  if (window === "open") return { fate: "can_land" };
  if (window !== "closed") return wait("closing" in window ? window.closing : window.unavailable);

  const again = await port.lookup();
  if (again === undefined) return wait(port.lookupFailed);
  if (again !== null) return { fate: "landed", seen: again };

  if (port.confirmUnknown !== undefined) {
    const confirmed = await port.confirmUnknown();
    if (confirmed !== "unknown") return wait(confirmed.wait);
  }
  return { fate: "lost" };
}
