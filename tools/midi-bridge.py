#!/usr/bin/env python3
"""A+Piano local MIDI bridge for Linux kernels without ALSA sequencer (snd-seq).

Reads raw ALSA MIDI from /dev/snd/midiC*D* and streams it over a WebSocket on
127.0.0.1:8788, which A+Piano uses when the browser's Web MIDI fails with
InvalidStateError. Python 3 standard library only.

Only A+Piano pages may connect: the public site, or a copy served from this
computer. Any other website open in the browser is refused.

  python3 midi-bridge.py                       # serve 127.0.0.1:8788
  python3 midi-bridge.py --device FIFO --name "Garagekey Mini"   # testing
  python3 midi-bridge.py --origin https://example.org             # also allow this site
"""
import argparse
import base64
import glob
import hashlib
import json
import os
import re
import select
import signal
import socket
import struct
import sys
import time

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
RESCAN_S = 1.0
SITE_ORIGIN = "https://abacus-plus-org.github.io"
LOCAL_ORIGIN = re.compile(r"https?://(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?")


def origin_allowed(origin, extra=()):
    """Browsers always send Origin on a WebSocket and pages cannot change it.
    No Origin means a program on this computer, which can read the keyboard anyway."""
    if origin is None:
        return True
    origin = origin.lower()
    return (origin == SITE_ORIGIN or LOCAL_ORIGIN.fullmatch(origin) is not None
            or origin in [o.lower().rstrip("/") for o in extra])


def device_name(path):
    base = os.path.basename(path)
    m = re.match(r"midiC(\d+)D(\d+)$", base)
    if m:
        n, d = m.group(1), m.group(2)
        for p in (
            "/proc/asound/card%s/midi%s" % (n, d),
            "/sys/class/sound/card%s/device/../product" % n,
            "/sys/class/sound/card%s/device/product" % n,
            "/proc/asound/card%s/id" % n,
        ):
            try:
                with open(p) as f:
                    name = f.readline().strip()
                if name:
                    return name
            except OSError:
                pass
    return base


class Parser:
    """Raw MIDI byte stream -> complete channel messages (running status, SysEx, realtime)."""

    def __init__(self):
        self.status = 0
        self.buf = []
        self.need = 0
        self.sysex = False

    def feed(self, data):
        out = []
        for b in data:
            if b >= 0xF8:  # system realtime: may land anywhere, leaves running status alone
                continue
            if b & 0x80:
                if b == 0xF0:
                    self.sysex = True
                    self.status, self.buf = 0, []
                    continue
                if b == 0xF7:
                    self.sysex = False
                    self.status, self.buf = 0, []
                    continue
                if b >= 0xF1:  # system common: cancels running status
                    self.sysex = False
                    self.status, self.buf = 0, []
                    continue
                self.sysex = False
                self.status = b
                self.buf = []
                self.need = 1 if 0xC0 <= b <= 0xDF else 2
                continue
            if self.sysex or not self.status:
                continue
            self.buf.append(b)
            if len(self.buf) == self.need:
                out.append([self.status] + self.buf)
                self.buf = []
        return out


class Device:
    def __init__(self, path, name):
        self.path = path
        self.id = os.path.basename(path)
        self.name = name
        self.fd = None
        self.parser = Parser()

    def open(self):
        try:
            self.fd = os.open(self.path, os.O_RDONLY | os.O_NONBLOCK)
            self.parser = Parser()
            return True
        except OSError:
            self.fd = None
            return False

    def close(self):
        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None


class Client:
    def __init__(self, sock):
        self.sock = sock
        self.buf = b""
        self.handshook = False
        self.frag = b""
        self.frag_op = 0


def ws_frame(payload, opcode=0x1):
    n = len(payload)
    if n < 126:
        head = struct.pack("!BB", 0x80 | opcode, n)
    elif n < 65536:
        head = struct.pack("!BBH", 0x80 | opcode, 126, n)
    else:
        head = struct.pack("!BBQ", 0x80 | opcode, 127, n)
    return head + payload


class Bridge:
    def __init__(self, args):
        self.args = args
        self.devices = {}  # path -> Device
        self.clients = []
        self.running = True
        self.last_scan = 0.0
        self.srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.srv.bind((args.host, args.port))
        self.srv.listen(8)
        self.srv.setblocking(False)

    def log(self, msg):
        print(msg, flush=True)

    # ---- devices ----
    def wanted(self):
        if self.args.device:
            return [(p, self.args.name or os.path.basename(p)) for p in self.args.device]
        return [(p, device_name(p)) for p in sorted(glob.glob("/dev/snd/midiC*D*"))]

    def scan(self):
        self.last_scan = time.monotonic()
        want = dict(self.wanted())
        changed = False
        for path in list(self.devices):
            d = self.devices[path]
            if path not in want or d.fd is None or d.name != want.get(path):
                if d.fd is not None:
                    self.log("MIDI device gone: %s (%s)" % (d.id, d.name))
                d.close()
                del self.devices[path]
                changed = True
        for path, name in want.items():
            if path in self.devices:
                continue
            d = Device(path, name)
            self.devices[path] = d
            if d.open():
                self.log("MIDI device: %s (%s)" % (d.id, d.name))
                changed = True
        if changed:
            self.broadcast(self.devices_msg())

    def devices_msg(self):
        return {"type": "devices", "devices": [
            {"id": d.id, "name": d.name} for d in self.devices.values() if d.fd is not None]}

    # ---- websocket ----
    def send(self, c, payload, opcode=0x1):
        try:
            c.sock.sendall(ws_frame(payload, opcode))
            return True
        except OSError:
            return False

    def send_json(self, c, obj):
        return self.send(c, json.dumps(obj, separators=(",", ":")).encode())

    def broadcast(self, obj):
        data = json.dumps(obj, separators=(",", ":")).encode()
        for c in list(self.clients):
            if c.handshook and not self.send(c, data):
                self.drop(c)

    def drop(self, c):
        if c in self.clients:
            self.clients.remove(c)
        try:
            c.sock.close()
        except OSError:
            pass

    def accept(self):
        try:
            sock, _ = self.srv.accept()
        except OSError:
            return
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        sock.setblocking(False)
        self.clients.append(Client(sock))

    def handshake(self, c):
        end = c.buf.find(b"\r\n\r\n")
        if end < 0:
            if len(c.buf) > 16384:
                self.drop(c)
            return
        head = c.buf[:end].decode("latin-1")
        c.buf = c.buf[end + 4:]
        key = origin = None
        for line in head.split("\r\n")[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                if k.strip().lower() == "sec-websocket-key":
                    key = v.strip()
                elif k.strip().lower() == "origin":
                    origin = v.strip()
        if not key or "upgrade: websocket" not in head.lower():
            try:
                c.sock.sendall(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            except OSError:
                pass
            self.drop(c)
            return
        if not origin_allowed(origin, self.args.origin):
            self.log("Refused a connection from %r (allow it with --origin)." % origin)
            try:
                c.sock.sendall(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            except OSError:
                pass
            self.drop(c)
            return
        acc = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        resp = ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                "Connection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n" % acc)
        try:
            c.sock.sendall(resp.encode())
        except OSError:
            self.drop(c)
            return
        c.handshook = True
        self.log("A+Piano connected.")
        if not self.send_json(c, self.devices_msg()):
            self.drop(c)

    def read_client(self, c):
        try:
            data = c.sock.recv(65536)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            data = b""
        if not data:
            was = c.handshook
            self.drop(c)
            if was:
                self.log("A+Piano disconnected.")
            return
        c.buf += data
        if not c.handshook:
            self.handshake(c)
            if not c.handshook:
                return
        self.parse_frames(c)

    def parse_frames(self, c):
        while c in self.clients:
            b = c.buf
            if len(b) < 2:
                return
            fin, op = b[0] & 0x80, b[0] & 0x0F
            masked, n = b[1] & 0x80, b[1] & 0x7F
            i = 2
            if n == 126:
                if len(b) < 4:
                    return
                n = struct.unpack("!H", b[2:4])[0]
                i = 4
            elif n == 127:
                if len(b) < 10:
                    return
                n = struct.unpack("!Q", b[2:10])[0]
                i = 10
            mask = b""
            if masked:
                if len(b) < i + 4:
                    return
                mask = b[i:i + 4]
                i += 4
            if len(b) < i + n:
                return
            payload = b[i:i + n]
            if masked:
                payload = bytes(x ^ mask[j % 4] for j, x in enumerate(payload))
            c.buf = b[i + n:]
            if op == 0x8:  # close
                self.send(c, payload[:2], 0x8)
                self.drop(c)
                self.log("A+Piano disconnected.")
                return
            if op == 0x9:  # ping
                if not self.send(c, payload, 0xA):
                    self.drop(c)
                continue
            if op == 0xA:  # pong
                continue
            if op in (0x1, 0x2, 0x0):
                if op:
                    c.frag_op, c.frag = op, b""
                c.frag += payload
                if fin:
                    c.frag = b""  # client -> bridge messages are not used

    # ---- midi ----
    def read_device(self, d):
        try:
            data = os.read(d.fd, 1024)
        except (BlockingIOError, InterruptedError):
            return
        except OSError:
            data = b""
        if not data:
            # unplugged (or a test FIFO whose writer closed): rescan reopens it if it is still there
            self.log("MIDI device closed: %s (%s)" % (d.id, d.name))
            d.close()
            self.broadcast(self.devices_msg())
            return
        for msg in d.parser.feed(data):
            self.broadcast({"type": "midi", "id": d.id, "data": msg})

    def run(self):
        self.log("A+Piano MIDI bridge on ws://%s:%d" % (self.args.host, self.args.port))
        while self.running:
            closed = any(d.fd is None for d in self.devices.values())
            if closed or time.monotonic() - self.last_scan >= RESCAN_S:
                self.scan()
                if closed and any(d.fd is None for d in self.devices.values()):
                    # still unreadable (e.g. a test FIFO nobody writes to): retry on the next scan
                    for path in [p for p, d in self.devices.items() if d.fd is None]:
                        del self.devices[path]
            rlist = [self.srv] + [c.sock for c in self.clients]
            fds = {d.fd: d for d in self.devices.values() if d.fd is not None}
            rlist += list(fds)
            timeout = max(0.05, RESCAN_S - (time.monotonic() - self.last_scan))
            if len(self.devices) < len(self.wanted()):
                timeout = min(timeout, 0.25)  # a test FIFO / device waiting to be opened
            try:
                ready, _, _ = select.select(rlist, [], [], timeout)
            except InterruptedError:
                continue
            for r in ready:
                if r is self.srv:
                    self.accept()
                elif isinstance(r, socket.socket):
                    for c in list(self.clients):
                        if c.sock is r:
                            self.read_client(c)
                            break
                elif r in fds:
                    self.read_device(fds[r])

    def close(self):
        for c in list(self.clients):
            if c.handshook:
                self.send(c, struct.pack("!H", 1001), 0x8)
            self.drop(c)
        for d in self.devices.values():
            d.close()
        self.srv.close()


def main():
    ap = argparse.ArgumentParser(description="A+Piano local raw-MIDI WebSocket bridge")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8788)
    ap.add_argument("--device", action="append", help="read this device path (or FIFO) instead of /dev/snd/midiC*D*")
    ap.add_argument("--name", help="device name to report for --device")
    ap.add_argument("--origin", action="append", default=[], help="also allow pages from this origin, e.g. https://example.org")
    args = ap.parse_args()
    bridge = Bridge(args)

    def stop(signum, frame):
        bridge.running = False

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        bridge.run()
    finally:
        bridge.close()
        print("MIDI bridge stopped.", flush=True)


if __name__ == "__main__":
    main()
