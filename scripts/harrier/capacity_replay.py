#!/usr/bin/python3
"""Test-only token-exact replay. Used only inside a disposable benchmark directory."""

import hashlib
import mmap
import struct
import sys
from pathlib import Path


def frame(payload):
    sys.stdout.buffer.write(struct.pack("<I", len(payload) // 4) + payload)
    sys.stdout.buffer.flush()


def serve(data):
    stride = 32 + 4096
    if len(data) % stride:
        raise ValueError("partial fixture")
    offsets = {data[i : i + 32]: i + 32 for i in range(0, len(data), stride)}
    frame(struct.pack("<7I", 1, 13729, 1024, 512, 4, 1024, 151643))
    src = sys.stdin.buffer
    while length := src.read(4):
        (size,) = struct.unpack("<I", length)
        if not 5 <= size <= 1034:
            raise ValueError("invalid frame")
        request = src.read(size * 4)
        _, count = struct.unpack_from("<II", request)
        out = bytearray(request[:8])
        pos = 8
        for i in range(count):
            seq, n = struct.unpack_from("<II", request, pos)
            pos += 8
            if i != seq or n > 512:
                raise ValueError("bad sequence")
            key = hashlib.sha256(request[pos : pos + n * 4]).digest()
            pos += n * 4
            at = offsets[key]
            out.extend(struct.pack("<I", i))
            out.extend(data[at : at + 4096])
        if pos != len(request):
            raise ValueError("invalid length")
        frame(out)


if __name__ == "__main__":
    with (
        Path(__file__).with_name("fixture.bin").open("rb") as f,
        mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data,
    ):
        serve(data)
