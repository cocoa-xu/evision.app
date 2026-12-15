#!/usr/bin/env python3
"""Range-aware, COOP/COEP-enabled static HTTP server for the unkernel + evision Phase 0 demo."""

import email.utils
import mimetypes
import os
import posixpath
import re
import sys
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "public"))
PORT = int(os.environ.get("PORT", "8080"))
HOST = os.environ.get("HOST", "0.0.0.0")

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/octet-stream", ".erofs")
mimetypes.add_type("application/octet-stream", ".img")

RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


class UnkernelHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # Keep logs concise so range bursts stay readable.
        sys.stderr.write(f"[http] {self.address_string()} {fmt % args}\n")

    def _resolve_path(self):
        parsed = urllib.parse.urlsplit(self.path)
        rel = posixpath.normpath(urllib.parse.unquote(parsed.path))
        if rel == "/":
            rel = "/index.html"
        rel = rel.lstrip("/")
        full = os.path.abspath(os.path.join(ROOT, rel))
        if not (full == ROOT or full.startswith(ROOT + os.sep)):
            return None
        if os.path.isdir(full):
            full = os.path.join(full, "index.html")
        return full

    def _common_headers(self, full_path):
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Range")
        self.send_header("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
        if full_path.endswith((".erofs", ".wasm", ".min.js", ".min.css")):
            self.send_header("Cache-Control", "public, max-age=86400")
        else:
            self.send_header("Cache-Control", "no-cache")

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self._common_headers("")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self._serve(send_body=False)

    def do_GET(self):
        self._serve(send_body=True)

    def _serve(self, send_body: bool):
        full = self._resolve_path()
        if not full or not os.path.isfile(full):
            body = b"Not Found\n"
            self.send_response(HTTPStatus.NOT_FOUND)
            self._common_headers("")
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if send_body:
                self.wfile.write(body)
            return

        st = os.stat(full)
        total = st.st_size
        ctype, _ = mimetypes.guess_type(full)
        ctype = ctype or "application/octet-stream"

        start = 0
        end = total - 1
        status = HTTPStatus.OK

        range_hdr = self.headers.get("Range")
        if range_hdr and total > 0:
            m = RANGE_RE.match(range_hdr.strip())
            if not m:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self._common_headers(full)
                self.send_header("Content-Range", f"bytes */{total}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            g_start, g_end = m.groups()
            if g_start == "" and g_end == "":
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self._common_headers(full)
                self.send_header("Content-Range", f"bytes */{total}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if g_start == "":
                suffix = int(g_end)
                start = max(0, total - suffix)
                end = total - 1
            else:
                start = int(g_start)
                end = int(g_end) if g_end != "" else total - 1
            if start >= total or start > end:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self._common_headers(full)
                self.send_header("Content-Range", f"bytes */{total}")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            end = min(end, total - 1)
            status = HTTPStatus.PARTIAL_CONTENT

        length = 0 if total == 0 else (end - start + 1)

        self.send_response(status)
        self._common_headers(full)
        self.send_header("Content-Type", ctype)
        self.send_header("Last-Modified", email.utils.formatdate(st.st_mtime, usegmt=True))
        if status == HTTPStatus.PARTIAL_CONTENT:
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
        self.send_header("Content-Length", str(length))
        self.end_headers()

        if not send_body or length == 0:
            return

        with open(full, "rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(262144, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    break
                remaining -= len(chunk)


if __name__ == "__main__":
    ThreadingHTTPServer.allow_reuse_address = True
    httpd = ThreadingHTTPServer((HOST, PORT), UnkernelHandler)
    print(f"Serving {ROOT} on http://{HOST}:{PORT}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
