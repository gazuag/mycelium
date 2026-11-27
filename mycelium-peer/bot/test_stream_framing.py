import unittest

from .stream_framing import FrameDecoder, FrameError, encode_frame


class StreamFramingTests(unittest.TestCase):
    def test_round_trip_and_split_header_and_body(self):
        frame = encode_frame(b"hello world")
        decoder = FrameDecoder()
        self.assertEqual(decoder.feed(frame[:2]), [])
        self.assertEqual(decoder.feed(frame[2:7]), [])
        self.assertEqual(decoder.feed(frame[7:]), [b"hello world"])
        decoder.finish()

    def test_decodes_multiple_coalesced_frames(self):
        decoder = FrameDecoder()
        self.assertEqual(
            decoder.feed(encode_frame(b"one") + encode_frame(b"two") + encode_frame(b"three")),
            [b"one", b"two", b"three"],
        )
        decoder.finish()

    def test_rejects_empty_and_oversized_frames(self):
        with self.assertRaises(FrameError):
            encode_frame(b"")
        with self.assertRaises(FrameError):
            encode_frame(b"1234", max_frame_bytes=3)
        decoder = FrameDecoder(max_frame_bytes=3)
        with self.assertRaises(FrameError):
            decoder.feed(b"\x00\x00\x00\x04")

    def test_rejects_truncated_header_or_body_at_eof(self):
        for partial in (b"\x00\x00", b"\x00\x00\x00\x03ab"):
            decoder = FrameDecoder()
            decoder.feed(partial)
            with self.assertRaises(FrameError):
                decoder.finish()

    def test_preserves_partial_next_frame_after_complete_frame(self):
        first = encode_frame(b"first")
        second = encode_frame(b"second")
        decoder = FrameDecoder()
        self.assertEqual(decoder.feed(first + second[:5]), [b"first"])
        self.assertEqual(decoder.feed(second[5:]), [b"second"])


if __name__ == "__main__":
    unittest.main()
