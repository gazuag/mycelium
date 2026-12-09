import { describe, expect, it } from 'vitest';
import {
  BROWSER_LIBP2P_STARTUP_RETRY_DELAYS_MS,
  getBrowserLibp2pStartupRetryDelay,
  shouldRetryBrowserLibp2pStartup
} from './libp2p-startup-retry';

describe('browser libp2p startup retry', () => {
  it('uses capped exponential backoff with bounded jitter', () => {
    expect(getBrowserLibp2pStartupRetryDelay(0, () => 0.5)).toBe(15_000);
    expect(getBrowserLibp2pStartupRetryDelay(1, () => 0.5)).toBe(30_000);
    expect(getBrowserLibp2pStartupRetryDelay(2, () => 0.5)).toBe(60_000);
    expect(getBrowserLibp2pStartupRetryDelay(3, () => 0.5)).toBe(120_000);
    expect(getBrowserLibp2pStartupRetryDelay(4, () => 0.5)).toBe(300_000);
    expect(getBrowserLibp2pStartupRetryDelay(99, () => 0.5)).toBe(300_000);
    expect(getBrowserLibp2pStartupRetryDelay(-1, () => 0)).toBe(12_000);
    expect(getBrowserLibp2pStartupRetryDelay(Number.NaN, () => 1)).toBe(18_000);
    expect(BROWSER_LIBP2P_STARTUP_RETRY_DELAYS_MS[BROWSER_LIBP2P_STARTUP_RETRY_DELAYS_MS.length - 1]).toBe(300_000);
  });

  it('retries transient relay, reservation and network startup failures', () => {
    expect(shouldRetryBrowserLibp2pStartup(new Error(
      'Connected to relay, but libp2p advertised no routable WebRTC multiaddr'
    ))).toBe(true);
    expect(shouldRetryBrowserLibp2pStartup(new Error(
      'reservation failed with status RESERVATION_REFUSED'
    ))).toBe(true);
    expect(shouldRetryBrowserLibp2pStartup(new Error('WebSocket connection timed out'))).toBe(true);
    expect(shouldRetryBrowserLibp2pStartup({ name: 'AbortError' })).toBe(true);
  });

  it('does not retry permanent identity or configuration errors', () => {
    expect(shouldRetryBrowserLibp2pStartup(new Error('Invalid signed transport binding'))).toBe(false);
    expect(shouldRetryBrowserLibp2pStartup(new Error('Invalid relay multiaddr syntax'))).toBe(false);
  });
});
