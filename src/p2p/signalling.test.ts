import { afterEach, describe, expect, it, vi } from 'vitest';
import fixture from '../../tests/fixtures/network-contract.json';
import {
  connectToSignalling,
  requestOnlinePeerList,
  resolveOnlinePeerList,
  resolveSignalServerUrl
} from './signalling';

const DEFAULT_SIGNAL_URL = 'wss://discover.unfilter.ing:8443';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('signalling URL security', () => {
  it('rejects remote ws URLs with a warning and falls back to WSS', () => {
    vi.stubGlobal('VITE_SIGNAL_SERVER_URL', 'ws://signal.example:8080');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(resolveSignalServerUrl()).toBe(DEFAULT_SIGNAL_URL);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('loopback hosts'));
  });

  it('allows ws URLs only for loopback hosts', () => {
    for (const url of ['ws://localhost:8080/signal', 'ws://127.0.0.1:8080/signal', 'ws://[::1]:8080/signal']) {
      vi.stubGlobal('VITE_SIGNAL_SERVER_URL', url);
      expect(resolveSignalServerUrl()).toBe(url);
    }
  });

  it('allows wss URLs for remote hosts', () => {
    const url = 'wss://signal.example:8443/signal';
    vi.stubGlobal('VITE_SIGNAL_SERVER_URL', url);

    expect(resolveSignalServerUrl()).toBe(url);
  });
});

describe('online peer-list signalling', () => {
  it('correlates a live peer-list response to its request', async () => {
    vi.stubGlobal('WebSocket', { OPEN: 1 });
    const sentMessages: Array<Record<string, unknown>> = [];
    const socket = {
      readyState: 1,
      send: (message: string) => sentMessages.push(JSON.parse(message))
    } as unknown as WebSocket;

    const response = requestOnlinePeerList(socket, 'local-peer');
    const requestId = sentMessages[0].requestId;

    expect(sentMessages[0]).toMatchObject({
      type: 'peer-list-request',
      id: 'local-peer'
    });

    describe('browser signalling wire parser', () => {
      it('accepts encrypted signal envelopes and drops legacy plaintext signals', () => {
        class StubWebSocket extends EventTarget {
          static readonly OPEN = 1;
          readonly send = vi.fn();
          readonly url: string;
          readyState = StubWebSocket.OPEN;

          constructor(url: string) {
            super();
            this.url = url;
          }
        }

        vi.stubGlobal('WebSocket', StubWebSocket);
        const onMessage = vi.fn();
        const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const socket = connectToSignalling('00:00:00:00:00:00:00:01', onMessage) as unknown as StubWebSocket;
        socket.dispatchEvent(new Event('open'));
        socket.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(fixture.signals[0].message)
        }));
        expect(onMessage).not.toHaveBeenCalled();

        const encrypted = fixture.encryptedSignals[0].message;
        socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(encrypted) }));
        expect(onMessage).toHaveBeenCalledWith(encrypted);
        expect(warning).toHaveBeenCalledWith('Ignoring unencrypted peer signalling message');
      });
    });
    expect(resolveOnlinePeerList({
      type: 'peer-list',
      peers: ['online-peer'],
      requestId: String(requestId)
    })).toBe(true);
    await expect(response).resolves.toEqual(['online-peer']);
    expect(resolveOnlinePeerList({
      type: 'peer-list',
      peers: [],
      requestId: String(requestId)
    })).toBe(false);
  });

  it('rejects a request when the signalling socket is not open', async () => {
    vi.stubGlobal('WebSocket', { OPEN: 1 });
    const socket = { readyState: 0 } as WebSocket;

    await expect(requestOnlinePeerList(socket, 'local-peer'))
      .rejects.toThrow('WebSocket not open');
  });
});