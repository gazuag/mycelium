"""Length-prefixed framing for Mycelium packets over byte-stream transports."""

from __future__ import annotations

import struct

from .protocol import MAX_PACKET_BYTES

HEADER_BYTES = 4
_HEADER = struct.Struct(">I")


class FrameError(ValueError):
    """Raised when a stream contains an invalid or incomplete frame."""


def encode_frame(payload: bytes, *, max_frame_bytes: int = MAX_PACKET_BYTES) -> bytes:
    if not isinstance(payload, bytes) or not payload:
        raise FrameError("frame payload must be non-empty bytes")
    if len(payload) > max_frame_bytes:
        raise FrameError("frame payload exceeds the configured maximum size")
    return _HEADER.pack(len(payload)) + payload


class FrameDecoder:
    """Incrementally decode 4-byte big-endian length-prefixed frames."""

    def __init__(self, *, max_frame_bytes: int = MAX_PACKET_BYTES):
        if type(max_frame_bytes) is not int or max_frame_bytes < 1 or max_frame_bytes > 0xFFFFFFFF:
            raise ValueError("max_frame_bytes must be an integer from 1 to 2^32-1")
        self.max_frame_bytes = max_frame_bytes
        self._buffer = bytearray()

    def feed(self, chunk: bytes | bytearray | memoryview) -> list[bytes]:
        if not isinstance(chunk, (bytes, bytearray, memoryview)):
            raise TypeError("stream chunks must be bytes-like")
        self._buffer.extend(chunk)
        frames: list[bytes] = []
        offset = 0
        while len(self._buffer) - offset >= HEADER_BYTES:
            (length,) = _HEADER.unpack_from(self._buffer, offset)
            if length == 0 or length > self.max_frame_bytes:
                self._buffer.clear()
                raise FrameError("incoming frame has an invalid or oversized length")
            frame_end = offset + HEADER_BYTES + length
            if frame_end > len(self._buffer):
                break
            frames.append(bytes(self._buffer[offset + HEADER_BYTES:frame_end]))
            offset = frame_end
        if offset:
            del self._buffer[:offset]
        if len(self._buffer) > HEADER_BYTES + self.max_frame_bytes:
            self._buffer.clear()
            raise FrameError("incomplete incoming frame exceeds the configured maximum size")
        return frames

    def finish(self) -> None:
        if self._buffer:
            self._buffer.clear()
            raise FrameError("stream ended in the middle of a frame")
