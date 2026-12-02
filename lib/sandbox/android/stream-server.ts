// Python source of the live view + input server we start inside the Android
// device sandbox (E2B `android-16`, Ubuntu 24.04, python3 present). Kept as a
// TS string so it ships with the server bundle and is written at boot.
//
//   GET  /health                      -> "ok" (no token, no data)
//   GET  /<view>/stream.mjpg          -> multipart/x-mixed-replace MJPEG, ~5 fps
//   GET  /<view>/frame.jpg            -> one frame
//   POST /<control>/input  {type,...} -> adb input (tap, swipe, text, key)
//
// One capture loop feeds every viewer and only runs while someone watches.
// JPEG needs python3-pil (installed by apt in the background at boot); until
// it is there frames are PNG. Tokens come from the environment, are compared
// in constant time and never logged.

export const STREAM_SERVER_PATH = '/opt/dllm/stream.py';

export const STREAM_SERVER_PY = String.raw`#!/usr/bin/env python3
import hmac, io, json, os, re, struct, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1])
VIEW = os.environ.get("DLLM_VIEW", "")
CTRL = os.environ.get("DLLM_CTRL", "")
SERIAL = os.environ.get("DLLM_SERIAL", "127.0.0.1:5555")
if len(VIEW) < 24 or len(CTRL) < 24:
    sys.exit("tokens missing")

MAX_VIEWERS = 4
FRAME_INTERVAL = 0.18
MAX_STREAM_SECONDS = 45 * 60
KEYS = {"BACK", "HOME", "ENTER", "DEL", "TAB", "APP_SWITCH", "DPAD_UP", "DPAD_DOWN", "DPAD_LEFT", "DPAD_RIGHT", "ESCAPE", "SPACE"}
TEXT_RE = re.compile(r"^[\x20-\x7e]{1,200}$")

cond = threading.Condition()
state = {"frame": None, "ctype": "image/jpeg", "seq": 0, "viewers": 0, "wanted": 0.0}


def adb(*args, timeout=10):
    return subprocess.run(["adb", "-s", SERIAL, *args], capture_output=True, timeout=timeout)


def grab():
    raw = adb("exec-out", "screencap").stdout
    if len(raw) < 16:
        return None, None
    w, h, _ = struct.unpack("<III", raw[:12])
    off = len(raw) - w * h * 4
    try:
        from PIL import Image
        im = Image.frombuffer("RGBA", (w, h), raw[off:], "raw", "RGBA", 0, 1).convert("RGB")
        im = im.resize((w // 2, h // 2), Image.BILINEAR)
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=70)
        return buf.getvalue(), "image/jpeg"
    except ImportError:
        png = adb("exec-out", "screencap", "-p").stdout
        return (png, "image/png") if png else (None, None)


def capture_loop():
    while True:
        with cond:
            while state["viewers"] == 0 and time.time() > state["wanted"]:
                cond.wait(timeout=1.0)
        start = time.time()
        try:
            frame, ctype = grab()
        except Exception:
            frame, ctype = None, None
        if frame:
            with cond:
                state["frame"], state["ctype"] = frame, ctype
                state["seq"] += 1
                cond.notify_all()
        time.sleep(max(0.0, FRAME_INTERVAL - (time.time() - start)))


def sh_quote(s):
    return "'" + s.replace("'", "'\\''") + "'"


def do_input(body):
    t = body.get("type")
    def num(k, hi):
        v = body.get(k)
        if not isinstance(v, (int, float)) or v != v or v < 0 or v > hi:
            raise ValueError(k)
        return str(int(v))
    if t == "tap":
        adb("shell", "input", "tap", num("x", 4096), num("y", 4096))
    elif t == "swipe":
        ms = body.get("ms", 300)
        ms = int(ms) if isinstance(ms, (int, float)) and 50 <= ms <= 3000 else 300
        adb("shell", "input", "swipe", num("x1", 4096), num("y1", 4096), num("x2", 4096), num("y2", 4096), str(ms))
    elif t == "text":
        text = body.get("text")
        if not isinstance(text, str) or not TEXT_RE.match(text):
            raise ValueError("text")
        # One device-shell argument: spaces become %s for "input text".
        adb("shell", "input text " + sh_quote(text.replace(" ", "%s")))
    elif t == "key":
        key = body.get("key")
        if key not in KEYS:
            raise ValueError("key")
        adb("shell", "input", "keyevent", "KEYCODE_" + key)
    else:
        raise ValueError("type")
    with cond:
        state["wanted"] = time.time() + 3
        cond.notify_all()


class Handler(BaseHTTPRequestHandler):
    server_version = "dllm-device"
    sys_version = ""

    def log_message(self, *args):
        pass  # never log paths (they carry tokens)

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type")
        self.send_header("Cache-Control", "no-store")

    def deny(self, code=404):
        self.send_response(code)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def token_path(self, token, rest):
        parts = self.path.split("?", 1)[0].split("/")
        return len(parts) == 3 and parts[2] == rest and hmac.compare_digest(parts[1].encode(), token.encode())

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if self.path == "/health":
            body = b"ok"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.token_path(VIEW, "frame.jpg"):
            return self.one_frame()
        if self.token_path(VIEW, "stream.mjpg"):
            return self.stream()
        self.deny()

    def wait_frame(self, after, timeout=6.0):
        with cond:
            state["wanted"] = max(state["wanted"], time.time() + 2)
            cond.notify_all()
            end = time.time() + timeout
            while state["seq"] <= after and time.time() < end:
                cond.wait(timeout=0.5)
            return state["seq"], state["frame"], state["ctype"]

    def one_frame(self):
        _, frame, ctype = self.wait_frame(0)
        if not frame:
            return self.deny(503)
        self.send_response(200)
        self.cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(frame)))
        self.end_headers()
        self.wfile.write(frame)

    def stream(self):
        with cond:
            if state["viewers"] >= MAX_VIEWERS:
                return self.deny(429)
            state["viewers"] += 1
            cond.notify_all()
        try:
            self.send_response(200)
            self.cors()
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            seq, started = 0, time.time()
            while time.time() - started < MAX_STREAM_SECONDS:
                seq, frame, ctype = self.wait_frame(seq, timeout=10.0)
                if not frame:
                    continue
                self.wfile.write(b"--frame\r\nContent-Type: " + ctype.encode() + b"\r\nContent-Length: " + str(len(frame)).encode() + b"\r\n\r\n" + frame + b"\r\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        finally:
            with cond:
                state["viewers"] -= 1

    def do_POST(self):
        if not self.token_path(CTRL, "input"):
            return self.deny()
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if n <= 0 or n > 2048:
                raise ValueError("size")
            do_input(json.loads(self.rfile.read(n)))
        except Exception:
            return self.deny(400)
        self.send_response(204)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()


threading.Thread(target=capture_loop, daemon=True).start()
ThreadingHTTPServer.daemon_threads = True
ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
`;
