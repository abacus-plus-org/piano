#!/usr/bin/env python3
"""Checks which pages tools/midi-bridge.py lets in. Run: python3 tests/midi_bridge_test.py"""
import os
import socket
import subprocess
import sys
import unittest

BRIDGE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools", "midi-bridge.py")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class OriginTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.port = free_port()
        cls.proc = subprocess.Popen(
            [sys.executable, BRIDGE, "--port", str(cls.port), "--device", "/nonexistent", "--origin", "https://example.org"],
            stdout=subprocess.PIPE, text=True)
        cls.proc.stdout.readline()  # printed once it is listening

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.communicate(timeout=5)

    def connect(self, origin):
        head = ("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n")
        if origin is not None:
            head += "Origin: %s\r\n" % origin
        with socket.create_connection(("127.0.0.1", self.port), timeout=5) as s:
            s.sendall((head + "\r\n").encode())
            return int(s.recv(4096).split()[1])

    def test_allowed(self):
        for origin in ("https://abacus-plus-org.github.io", "http://localhost:8766", "http://127.0.0.1:8000",
                       "http://localhost", "http://[::1]:8080", "https://example.org", None):
            with self.subTest(origin=origin):
                self.assertEqual(self.connect(origin), 101)

    def test_refused(self):
        for origin in ("https://evil.example", "https://abacus-plus-org.github.io.evil.example",
                       "http://abacus-plus-org.github.io", "http://localhost.evil.example",
                       "http://localhost:80.evil.example", "https://other.github.io", "null", ""):
            with self.subTest(origin=origin):
                self.assertEqual(self.connect(origin), 403)


if __name__ == "__main__":
    unittest.main()
