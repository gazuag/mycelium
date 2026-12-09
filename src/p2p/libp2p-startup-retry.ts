export const BROWSER_LIBP2P_STARTUP_RETRY_DELAYS_MS = [
  15_000,
  30_000,
  60_000,
  120_000,
  300_000
] as const;

export function getBrowserLibp2pStartupRetryDelay(
  attempt: number,
  random: () => number = Math.random
): number {
  const index = Number.isFinite(attempt)
    ? Math.min(BROWSER_LIBP2P_STARTUP_RETRY_DELAYS_MS.length - 1, Math.max(0, Math.floor(attempt)))
    : 0;
  const baseDelay = BROWSER_LIBP2P_STARTUP_RETRY_DELAYS_MS[index]!;
  const sample = random();
  const boundedSample = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  return Math.round(baseDelay * (0.8 + boundedSample * 0.4));
}

export function shouldRetryBrowserLibp2pStartup(error: unknown): boolean {
  const name = error && typeof error === 'object' && 'name' in error
    ? String((error as { name?: unknown }).name ?? '')
    : '';
  if (name === 'AbortError' || name === 'NetworkError') return true;

  const message = error instanceof Error ? error.message : String(error);
  return /reservation|no routable (?:webrtc )?multiaddr|relay.{0,40}(?:refused|failed|timeout|timed out|unavailable|closed|connect)|(?:webrtc|ice|websocket).{0,40}(?:failed|timeout|timed out|unavailable|closed)|(?:timed out|timeout|network error|connection reset|connection refused|dial failed)/i.test(message);
}
