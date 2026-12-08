"""The local web UI. Stdlib only, bound to 127.0.0.1, no external assets (works offline).

Every /api call needs the per-run token (X-Token header), the Host header must be ours, and images
are served only for paths that are in the index.
"""

import hmac
import io
import json
import os
import secrets
import shutil
import sys
import tempfile
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from snapfind import db, indexer, search
from snapfind.dates import _FILENAME_DATE

UI_DIR = Path(__file__).parent / "ui"
CSP = ("default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; "
       "font-src 'self'; connect-src 'self'")
TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".js": "text/javascript; charset=utf-8", ".woff2": "font/woff2",
         ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
         ".webp": "image/webp", ".bmp": "image/bmp"}
MODES = ("hybrid", "keyword", "semantic")
PAGE = 24  # results per search, and frames on the "newest" sheet
THUMB_WIDTH = 480


def open_folder(path: str) -> None:
    if not hasattr(os, "startfile"):  # shortcut: Windows only, like the Screenshots lookup
        raise OSError("opening a folder is only supported on Windows")
    os.startfile(os.path.dirname(path))


def taken_date(path: str, mtime: float) -> str:
    m = _FILENAME_DATE.search(os.path.basename(path))
    return f"{m[1]}-{m[2]}-{m[3]}" if m else time.strftime("%Y-%m-%d", time.localtime(mtime))


class Cancelled(Exception):
    pass


def make_handler(con, port: int, token: str = ""):
    lock = threading.Lock()  # one sqlite connection, shared by the server's threads
    ctx = {"port": port, "demo": False, "dir": None, "real": None}
    job = {"state": "idle", "done": 0, "total": 0, "error": "", "cancel": False}
    job_lock = threading.Lock()
    thumbs: dict[tuple[int, float], bytes] = {}

    def start_demo() -> None:
        """Switch this server to a throwaway copy of the demo data. Writes stay in a temp folder."""
        nonlocal con
        from snapfind import demo

        with lock:
            if ctx["demo"]:
                return
            d = Path(tempfile.mkdtemp(prefix="snapfind-demo-"))
            demo_con = demo.build(d)
            ctx.update(real=con, demo=True, dir=d)
            con = demo_con
            thumbs.clear()

    def cleanup() -> None:
        if ctx["dir"]:
            if ctx["demo"]:
                con.close()
            shutil.rmtree(ctx["dir"], ignore_errors=True)
            ctx["dir"] = None

    def run_index(path: str) -> None:
        own = db.connect(path)  # the shared connection stays free for searches

        def progress(i, total, _secs):
            job.update(done=i, total=total)
            if job["cancel"]:
                raise Cancelled

        try:
            indexer.update(own, progress=progress)
            job["state"] = "done"
        except Cancelled:
            own.commit()  # keep what was indexed; the next run resumes
            job["state"] = "cancelled"
        except Exception as e:
            job.update(state="error", error=str(e))
        finally:
            own.close()

    def row(rid):
        return con.execute("SELECT path, mtime FROM images WHERE id=?", (rid,)).fetchone()

    def item(h: dict) -> dict:
        path, mtime = row(h["id"])
        return {"id": h["id"], "path": path, "name": os.path.basename(path),
                "date": taken_date(path, mtime), "copies": h["copies"], "snippet": h["snippet"]}

    def full_text(rid: int, q: str) -> str:
        match = search.fts_query(q)
        if match:
            hit = con.execute("SELECT highlight(fts, 0, ?, ?) FROM fts WHERE fts MATCH ? "
                              "AND rowid=?", (*search.HL, match, rid)).fetchone()
            if hit:
                return hit[0]
        return con.execute("SELECT text FROM fts WHERE rowid=?", (rid,)).fetchone()[0]

    def thumb(rid: int, path: str, mtime: float) -> tuple[bytes, str]:
        key = (rid, mtime)
        if key not in thumbs:
            from PIL import Image  # already installed: OCR needs it

            with Image.open(path) as im:
                im = im.convert("RGB")
                im.thumbnail((THUMB_WIDTH, THUMB_WIDTH * 2))
                buf = io.BytesIO()
                im.save(buf, "JPEG", quality=82)
            if len(thumbs) > 300:
                thumbs.clear()
            thumbs[key] = buf.getvalue()
        return thumbs[key], "image/jpeg"

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code: int, body: bytes, ctype: str, cache: bool = False) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", CSP)
            self.send_header("Cache-Control", "private, max-age=3600" if cache else "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _json(self, obj, code: int = 200) -> None:
            self._send(code, json.dumps(obj).encode(), "application/json")

        def _guard(self, api: bool) -> bool:
            # The Host check blocks DNS rebinding: a web page can't read results through
            # another hostname. The token keeps other local processes and pages out of /api.
            if self.headers.get("Host") not in (f"127.0.0.1:{ctx['port']}", f"localhost:{ctx['port']}"):
                self._send(403, b"forbidden host", "text/plain")
                return False
            if api and not (token and hmac.compare_digest(self.headers.get("X-Token", ""), token)):
                self._send(403, b"forbidden", "text/plain")
                return False
            return True

        def do_GET(self):
            url = urlparse(self.path)
            qs = parse_qs(url.query)
            if not self._guard(url.path.startswith("/api/")):
                return
            if not url.path.startswith("/api/"):
                return self._static(url.path)
            arg = lambda k, d="": qs.get(k, [d])[0]  # noqa: E731
            rid = int(arg("id")) if arg("id").isdigit() else None
            if url.path == "/api/state":
                with lock:
                    (n,) = con.execute("SELECT count(*) FROM images").fetchone()
                return self._json({"count": n, "demo": ctx["demo"], "mode": "hybrid", "modes": MODES,
                                   "command": "snapfind index <folder>"})
            if url.path == "/api/search":
                q, mode = arg("q").strip(), arg("mode", "hybrid")
                mode = mode if mode in MODES else "hybrid"
                t = time.perf_counter()
                with lock:
                    if not ctx["demo"]:  # a demo session never scans the real folders
                        indexer.update(con, limit=20)
                    hits = [item(h) for h in search.search(con, q, n=PAGE, mode=mode)] if q else []
                return self._json({"hits": hits, "ms": round((time.perf_counter() - t) * 1000)})
            if url.path == "/api/recent":
                with lock:
                    ids = [r for (r,) in con.execute(
                        "SELECT id FROM images ORDER BY mtime DESC LIMIT ?", (PAGE,))]
                    out = []
                    for i in ids:
                        (text,) = con.execute("SELECT text FROM fts WHERE rowid=?", (i,)).fetchone()
                        text = " ".join(text.split())
                        out.append(item({"id": i, "copies": [], "snippet": text[:160]}))
                return self._json({"hits": out})
            if url.path == "/api/item" and rid is not None:
                with lock:
                    r = row(rid)
                    if r:
                        out = item({"id": rid, "copies": [], "snippet": ""})
                        out["text"] = full_text(rid, arg("q"))
                if r:
                    return self._json(out)
            if url.path == "/api/index/status":
                return self._json({k: job[k] for k in ("state", "done", "total", "error")})
            if url.path in ("/api/image", "/api/thumb") and rid is not None:
                # Only ids that are in the index: there is no path parameter to abuse.
                with lock:
                    r = row(rid)
                if r:
                    try:
                        if url.path == "/api/thumb":
                            with lock:
                                body, ctype = thumb(rid, r[0], r[1])
                        else:
                            with open(r[0], "rb") as f:
                                body = f.read()
                            ctype = TYPES.get(Path(r[0]).suffix.lower(), "application/octet-stream")
                        return self._send(200, body, ctype, cache=True)
                    except OSError:
                        pass
            return self._send(404, b"not found", "text/plain")

        def do_POST(self):
            # Read the body before any reply, even a 403: closing with unread bytes in the
            # socket makes Windows reset the connection, and the client sees an error, not the 403.
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = -1
            raw = self.rfile.read(min(length, 4096)) if length > 0 else b""
            if not self._guard(True):
                return
            path = urlparse(self.path).path
            # A cross-site form can't send JSON, and needs the token anyway.
            if (self.headers.get("Content-Type", "").split(";")[0] != "application/json"
                    or path not in ("/api/open", "/api/demo", "/api/index", "/api/index/cancel")):
                return self._send(404, b"not found", "text/plain")
            try:
                if length < 0:
                    raise ValueError
                body = json.loads(raw or b"{}")
            except ValueError:
                return self._json({"error": "bad request"}, 400)
            if path == "/api/demo":
                start_demo()
                return self._json({"ok": True})
            if path == "/api/index/cancel":
                job["cancel"] = True
                return self._json({"ok": True})
            if path == "/api/index":
                return self._start_index()
            try:
                rid = body["id"]
                with lock:
                    r = row(rid) if isinstance(rid, int) else None
            except (KeyError, TypeError):
                return self._json({"error": "bad request"}, 400)
            if not r:
                return self._send(404, b"not found", "text/plain")
            try:
                open_folder(r[0])
            except OSError as e:
                return self._json({"error": str(e)}, 500)
            return self._json({"ok": True})

        def _start_index(self) -> None:
            if ctx["demo"]:
                return self._json({"error": "indexing is off in demo mode"}, 409)
            with lock:
                folders = indexer.folders(con)
                db_path = con.execute("PRAGMA database_list").fetchone()[2]
            if not folders:
                return self._json({"error": "No Screenshots folder found. Index one with: "
                                   "snapfind index <folder>"}, 400)
            if not job_lock.acquire(blocking=False):
                return self._json({"error": "already running"}, 409)
            job.update(state="running", done=0, total=0, error="", cancel=False)

            def work():
                try:
                    run_index(db_path)
                finally:
                    job_lock.release()

            threading.Thread(target=work, daemon=True).start()
            return self._json({"ok": True})

        def _static(self, path: str) -> None:
            name = "index.html" if path == "/" else unquote(path).lstrip("/")
            target = (UI_DIR / name).resolve()
            if target.is_file() and target.is_relative_to(UI_DIR.resolve()) \
                    and target.suffix in TYPES:
                return self._send(200, target.read_bytes(), TYPES[target.suffix])
            return self._send(404, b"not found", "text/plain")

    Handler.ctx, Handler.start_demo, Handler.cleanup = ctx, start_demo, cleanup
    return Handler


def make_server(con, port: int, token: str = "", demo: bool = False) -> ThreadingHTTPServer:
    handler = make_handler(con, port, token)
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    handler.ctx["port"] = srv.server_address[1]  # port 0 picks a free port; the Host check needs it
    srv.cleanup = handler.cleanup
    if demo:
        handler.start_demo()
    return srv


def serve(con, port: int = 8765, open_browser: bool = True, demo: bool = False) -> None:
    token = secrets.token_urlsafe(32)
    server = make_server(con, port, token, demo)
    url = f"http://127.0.0.1:{server.server_address[1]}/#t={token}"
    print(f"snapfind UI: {url}  (Ctrl+C stops)", file=sys.stderr)
    if open_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        server.cleanup()  # deletes the demo copy, if there was one
