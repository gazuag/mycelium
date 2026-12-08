import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  encodeLibp2pFrame,
  Libp2pDataChannelAdapter,
  Libp2pFrameDecoder,
  MAX_LIBP2P_PEER_MESSAGE_BYTES
} from './libp2p-data-channel';
import type { Stream } from '@libp2p/interface';

class FakeStream extends EventTarget {
  maxReadBufferLength = 0;
  maxWriteBufferLength = 0;
  sent: Uint8Array[] = [];
  abort = vi.fn((error: Error) => {
    this.error = error;
    this.dispatchEvent(new Event('close'));
  });
  send = vi.fn((data: Uint8Array) => {
    this.sent.push(data);
    return true;
  });
  error: Error | undefined;

  emitMessage(data: Uint8Array) {
    const event = new Event('message');
    Object.defineProperty(event, 'data', { value: data });
    this.dispatchEvent(event);
  }
}

const decodeFrame = (frame: Uint8Array) =>
  new TextDecoder().decode(frame.subarray(4));

describe('Libp2pDataChannelAdapter', () => {
  afterEach(() => vi.restoreAllMocks());

  it('frames outbound messages and preserves packet boundaries across split and coalesced stream chunks', async () => {
    const stream = new FakeStream();
    const channel = new Libp2pDataChannelAdapter(stream as unknown as Stream);
    const opened = vi.fn();
    const received: string[] = [];
    channel.onopen = opened;
    channel.onmessage = ((event: MessageEvent) => received.push(event.data)) as RTCDataChannel['onmessage'];
    channel.activate();
    await Promise.resolve();
    expect(opened).toHaveBeenCalledOnce();

    channel.send('first Mycelium packet');
    channel.send('second Mycelium packet');
    expect(stream.sent.map(decodeFrame)).toEqual([
      'first Mycelium packet',
      'second Mycelium packet'
    ]);

    const first = encodeLibp2pFrame(new TextEncoder().encode('remote one'));
    const second = encodeLibp2pFrame(new TextEncoder().encode('remote two'));
    stream.emitMessage(first.subarray(0, 2));
    stream.emitMessage(new Uint8Array([...first.subarray(2), ...second]));
    expect(received).toEqual(['remote one', 'remote two']);
    expect(stream.maxReadBufferLength).toBe(MAX_LIBP2P_PEER_MESSAGE_BYTES * 4);
    expect(stream.maxWriteBufferLength).toBe(MAX_LIBP2P_PEER_MESSAGE_BYTES * 4);
  });

  it('buffers early packets until the application handler is attached', () => {
    const stream = new FakeStream();
    const channel = new Libp2pDataChannelAdapter(stream as unknown as Stream);
    channel.activate();

    stream.emitMessage(encodeLibp2pFrame(new TextEncoder().encode('early HELLO')));
    stream.emitMessage(encodeLibp2pFrame(new TextEncoder().encode('early PROFILE_UPDATE')));
    const received: string[] = [];
    expect(received).toEqual([]);

    channel.onmessage = ((event: MessageEvent) => received.push(event.data)) as RTCDataChannel['onmessage'];
    expect(received).toEqual(['early HELLO', 'early PROFILE_UPDATE']);
    channel.close();
  });

  it('rejects a pre-attachment message queue that exceeds its bounded capacity', () => {
    const stream = new FakeStream();
    const channel = new Libp2pDataChannelAdapter(stream as unknown as Stream);
    channel.activate();
    const frame = encodeLibp2pFrame(new TextEncoder().encode('queued'));
    for (let index = 0; index < 33; index += 1) stream.emitMessage(frame);
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(channel.readyState).toBe('closed');
  });

  it('decodes fragmented headers and bodies', () => {
    const decoder = new Libp2pFrameDecoder();
    const frame = encodeLibp2pFrame(new TextEncoder().encode('fragmented'));
    expect(decoder.push(frame.subarray(0, 1))).toEqual([]);
    expect(decoder.push(frame.subarray(1, 6))).toEqual([]);
    expect(decoder.push(frame.subarray(6)).map((value) => new TextDecoder().decode(value))).toEqual(['fragmented']);
    decoder.finish();
  });

  it('rejects zero-length and oversized frames', () => {
    const decoder = new Libp2pFrameDecoder();
    expect(() => decoder.push(new Uint8Array([0, 0, 0, 0]))).toThrow(/invalid or oversized/);
    expect(() => encodeLibp2pFrame(new Uint8Array(MAX_LIBP2P_PEER_MESSAGE_BYTES + 1))).toThrow(/invalid or oversized/);
  });

  it('rejects truncated frames when the stream closes', () => {
    const stream = new FakeStream();
    const channel = new Libp2pDataChannelAdapter(stream as unknown as Stream);
    channel.activate();
    stream.emitMessage(new Uint8Array([0, 0, 0, 3, 0x61]));
    stream.dispatchEvent(new Event('close'));
    expect(channel.readyState).toBe('closed');
  });

  it('rejects sends before opening or after closing', () => {
    const stream = new FakeStream();
    const channel = new Libp2pDataChannelAdapter(stream as unknown as Stream);
    expect(() => channel.send('too early')).toThrow(/not open/);
    channel.activate();
    channel.close();
    expect(channel.readyState).toBe('closed');
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(() => channel.send('too late')).toThrow(/not open/);
  });

  it('closes when malformed UTF-8 is received', () => {
    const stream = new FakeStream();
    const channel = new Libp2pDataChannelAdapter(stream as unknown as Stream);
    const closed = vi.fn();
    channel.onclose = closed;
    channel.activate();
    stream.emitMessage(encodeLibp2pFrame(new Uint8Array([0xff, 0xfe])));
    expect(stream.abort).toHaveBeenCalledOnce();
    expect(channel.readyState).toBe('closed');
    expect(closed).toHaveBeenCalledOnce();
  });
});
