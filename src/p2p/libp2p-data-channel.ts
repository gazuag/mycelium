import type { Stream } from '@libp2p/interface';

import type { PeerDataChannel } from './webrtc';

export const MAX_LIBP2P_PEER_MESSAGE_BYTES = 1024 * 1024;
const FRAME_HEADER_BYTES = 4;
const MAX_BUFFERED_STREAM_BYTES = MAX_LIBP2P_PEER_MESSAGE_BYTES * 4;
const MAX_PENDING_MESSAGES = 32;
const MAX_PENDING_MESSAGE_BYTES = MAX_BUFFERED_STREAM_BYTES;

export function encodeLibp2pFrame(payload: Uint8Array): Uint8Array {
  if (payload.byteLength === 0 || payload.byteLength > MAX_LIBP2P_PEER_MESSAGE_BYTES) {
    throw new RangeError('Mycelium peer message has an invalid or oversized length');
  }
  const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, FRAME_HEADER_BYTES);
  return frame;
}

export class Libp2pFrameDecoder {
  private buffer = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    if (chunk.byteLength === 0) return [];
    const combined = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    combined.set(this.buffer);
    combined.set(chunk, this.buffer.byteLength);
    const frames: Uint8Array[] = [];
    let offset = 0;

    while (combined.byteLength - offset >= FRAME_HEADER_BYTES) {
      const length = new DataView(
        combined.buffer, combined.byteOffset + offset, FRAME_HEADER_BYTES
      ).getUint32(0, false);
      if (length === 0 || length > MAX_LIBP2P_PEER_MESSAGE_BYTES) {
        this.buffer = new Uint8Array(0);
        throw new RangeError('Incoming Mycelium peer frame has an invalid or oversized length');
      }
      const end = offset + FRAME_HEADER_BYTES + length;
      if (end > combined.byteLength) break;
      frames.push(combined.slice(offset + FRAME_HEADER_BYTES, end));
      offset = end;
    }

    this.buffer = combined.slice(offset);
    if (this.buffer.byteLength > FRAME_HEADER_BYTES + MAX_LIBP2P_PEER_MESSAGE_BYTES) {
      this.buffer = new Uint8Array(0);
      throw new RangeError('Incomplete Mycelium peer frame exceeds the configured maximum size');
    }
    return frames;
  }

  finish(): void {
    if (this.buffer.byteLength > 0) {
      this.buffer = new Uint8Array(0);
      throw new Error('Libp2p stream ended in the middle of a Mycelium frame');
    }
  }
}

export class Libp2pDataChannelAdapter implements PeerDataChannel {
  readonly label = 'mycelium-libp2p';
  readonly id = null;

  readyState: RTCDataChannelState = 'connecting';
  onopen: RTCDataChannel['onopen'] = null;
  onclose: RTCDataChannel['onclose'] = null;

  private messageHandler: RTCDataChannel['onmessage'] = null;
  private readonly pendingMessages: MessageEvent[] = [];
  private pendingMessageBytes = 0;

  get onmessage(): RTCDataChannel['onmessage'] {
    return this.messageHandler;
  }

  set onmessage(handler: RTCDataChannel['onmessage']) {
    this.messageHandler = handler;
    if (!handler || this.pendingMessages.length === 0) return;
    const pending = this.pendingMessages.splice(0);
    this.pendingMessageBytes = 0;
    for (const event of pending) {
      handler.call(this as unknown as RTCDataChannel, event);
    }
  }

  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private readonly frameDecoder = new Libp2pFrameDecoder();
  private closed = false;
  private readonly closeListeners = new Set<() => void>();

  constructor(private readonly stream: Stream) {
    stream.maxReadBufferLength = MAX_BUFFERED_STREAM_BYTES;
    stream.maxWriteBufferLength = MAX_BUFFERED_STREAM_BYTES;
    stream.addEventListener('message', (event) => this.handleMessage(event.data));
    stream.addEventListener('close', () => {
      try { this.frameDecoder.finish(); } catch { /* A reset stream is closed below. */ }
      this.finish();
    });
  }

  activate() {
    if (this.readyState !== 'connecting') return;
    this.readyState = 'open';
    queueMicrotask(() => {
      if (this.readyState !== 'open') return;
      const event = new Event('open');
      this.onopen?.call(this as unknown as RTCDataChannel, event);
    });
  }

  send(data: string) {
    if (this.readyState !== 'open') {
      throw new DOMException('The libp2p peer session is not open', 'InvalidStateError');
    }
    if (typeof data !== 'string') {
      throw new TypeError('Mycelium peer sessions currently send UTF-8 text messages only');
    }
    const bytes = this.encoder.encode(data);
    this.stream.send(encodeLibp2pFrame(bytes));
  }

  addCloseListener(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close() {
    if (this.readyState === 'closed' || this.readyState === 'closing') return;
    this.readyState = 'closing';
    this.stream.abort(new Error('Mycelium peer session closed'));
    this.finish();
  }

  private handleMessage(data: Uint8Array | { subarray(): Uint8Array }) {
    if (this.readyState !== 'open') return;
    try {
      const bytes = data instanceof Uint8Array ? data : data.subarray();
      for (const frame of this.frameDecoder.push(bytes)) {
        const message = new MessageEvent('message', { data: this.decoder.decode(frame) });
        if (this.messageHandler) {
          this.messageHandler.call(this as unknown as RTCDataChannel, message);
          continue;
        }
        if (this.pendingMessages.length >= MAX_PENDING_MESSAGES
          || this.pendingMessageBytes + frame.byteLength > MAX_PENDING_MESSAGE_BYTES) {
          this.stream.abort(new Error('Pending Mycelium peer messages exceeded the pre-attachment buffer limit'));
          this.finish();
          return;
        }
        this.pendingMessages.push(message);
        this.pendingMessageBytes += frame.byteLength;
      }
    } catch (error) {
      this.stream.abort(error instanceof Error ? error : new Error(String(error)));
      this.finish();
    }
  }

  private finish() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 'closed';
    this.pendingMessages.length = 0;
    this.pendingMessageBytes = 0;
    const event = new Event('close');
    this.onclose?.call(this as unknown as RTCDataChannel, event);
    for (const listener of this.closeListeners) listener();
    this.closeListeners.clear();
  }
}
