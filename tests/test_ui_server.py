import json
import threading
import urllib.error
import urllib.request

import pytest
from PIL import Image

from snapfind import db, embed, indexer, web

TOKEN = "test-token"


@pytest.fixture
def server(tmp_path, monkeypatch):
    monkeypatch.setattr(indexer, "default_folders", lambda: [])  # never scan the real folder
    opened = []
    monkeypatch.setattr(web, "open_folder", opened.append)
    img = tmp_path / "shot.png"
    Image.new("RGB", (800, 600), "white").save(img)
    con = db.connect(tmp_path / "i.db")
    text = "Payment successful Rs 1,499 to Riya"
    db.put(con, str(img), 1.0, 1, "s", embed.embed([text]).tobytes(), text, "")
    con.commit()
    srv = web.make_server(con, 0, TOKEN)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield port, str(img), opened
    srv.shutdown()
    srv.server_close()
    srv.cleanup()
    con.close()


def call(port, path, method="GET", token=TOKEN, host=None, body=None, ctype="application/json"):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", method=method,
                                 data=None if body is None else json.dumps(body).encode())
    req.add_header("Host", host or f"127.0.0.1:{port}")
    if token is not None:
        req.add_header("X-Token", token)
    if body is not None:
        req.add_header("Content-Type", ctype)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read(), r.headers
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers


def test_api_needs_the_token(server):
    port = server[0]
    assert call(port, "/api/state", token=None)[0] == 403
    assert call(port, "/api/state", token="wrong")[0] == 403
    assert call(port, "/api/open", "POST", token="wrong", body={"id": 1})[0] == 403
    status, body, _ = call(port, "/api/state")
    assert status == 200 and json.loads(body)["count"] == 1


def test_an_empty_server_token_never_authenticates(tmp_path):
    con = db.connect(tmp_path / "i.db")
    srv = web.make_server(con, 0)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        assert call(srv.server_address[1], "/api/state", token="")[0] == 403
    finally:
        srv.shutdown()
        srv.server_close()
        con.close()


def test_other_hostnames_are_refused(server):
    # A DNS-rebinding page would arrive with its own hostname in the Host header.
    port = server[0]
    assert call(port, "/api/state", host=f"evil.example:{port}")[0] == 403
    assert call(port, "/", host=f"evil.example:{port}")[0] == 403
    assert call(port, "/api/state", host=f"localhost:{port}")[0] == 200


def test_static_files_stay_inside_the_ui_folder(server):
    port = server[0]
    status, body, headers = call(port, "/", token=None)
    assert status == 200 and b"snapfind" in body
    assert "default-src 'self'" in headers["Content-Security-Policy"]
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert call(port, "/app.js", token=None)[0] == 200
    assert call(port, "/fonts/schibsted-grotesk-latin-500-normal.woff2", token=None)[0] == 200
    for bad in ("/../pyproject.toml", "/%2e%2e/pyproject.toml", "/..%5cpyproject.toml",
                "/fonts/../../pyproject.toml"):
        assert call(port, bad, token=None)[0] == 404, bad


def test_search_returns_hits_with_dates(server):
    port, path, _ = server
    status, body, _ = call(port, "/api/search?q=riya+payment&mode=keyword")
    hit = json.loads(body)["hits"][0]
    assert status == 200 and hit["path"] == path and hit["name"] == "shot.png"
    assert hit["date"] == "1970-01-01" and "\x02" in hit["snippet"]
    assert call(port, "/api/search?q=")[0] == 200


def test_item_has_highlighted_full_text(server):
    text = json.loads(call(server[0], "/api/item?id=1&q=riya")[1])["text"]
    assert "\x02Riya\x03" in text and text.startswith("Payment")
    assert call(server[0], "/api/item?id=99")[0] == 404


def test_images_only_by_indexed_id(server):
    port = server[0]
    assert call(port, "/api/image?id=1")[0] == 200
    status, body, headers = call(port, "/api/thumb?id=1")
    assert status == 200 and headers["Content-Type"] == "image/jpeg"
    assert call(port, "/api/image?id=999")[0] == 404
    assert call(port, "/api/image?id=../../etc/passwd")[0] == 404
    assert call(port, "/api/image?path=C:/Windows/win.ini")[0] == 404
    assert call(port, "/api/image?id=1", token=None)[0] == 403


def test_open_folder_only_for_indexed_ids(server):
    port, path, opened = server
    assert call(port, "/api/open", "POST", body={"id": 1})[0] == 200
    assert opened == [path]
    assert call(port, "/api/open", "POST", body={"id": 999})[0] == 404
    assert call(port, "/api/open", "POST", body={"id": "1"})[0] == 404
    assert call(port, "/api/open", "POST", body={"path": "C:/"})[0] == 400
    assert call(port, "/api/open", "POST", body={"id": 1}, ctype="text/plain")[0] == 404
    assert opened == [path]


def test_demo_and_index_endpoints_need_the_token(server):
    port = server[0]
    for path in ("/api/demo", "/api/index", "/api/index/cancel"):
        assert call(port, path, "POST", token=None, body={})[0] == 403, path
        assert call(port, path, "POST", token="wrong", body={})[0] == 403, path
    assert call(port, "/api/index/status", token=None)[0] == 403


def test_demo_runs_on_a_temp_copy_and_never_opens_the_real_index(tmp_path, monkeypatch):
    real = tmp_path / "real" / "index.db"
    monkeypatch.setattr(db, "default_path", lambda: real)
    opened = []
    real_connect = db.connect
    monkeypatch.setattr(db, "connect", lambda p=None: opened.append(p) or real_connect(p))
    monkeypatch.setattr(indexer, "default_folders", lambda: pytest.fail("scanned real folders"))
    srv = web.make_server(None, 0, TOKEN, demo=True)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    demo_dir = srv.RequestHandlerClass.ctx["dir"]
    try:
        state = json.loads(call(port, "/api/state")[1])
        assert state["demo"] and state["count"] == 24
        hits = json.loads(call(port, "/api/search?q=train+ticket&mode=keyword")[1])["hits"]
        assert hits and str(demo_dir) in hits[0]["path"]
        assert call(port, "/api/index", "POST", body={})[0] == 409  # no indexing in demo mode
        assert not real.exists() and not real.parent.exists()
        assert all(str(demo_dir) in str(p) for p in opened)
    finally:
        srv.shutdown()
        srv.server_close()
        srv.cleanup()
    assert not demo_dir.exists()


def test_demo_can_be_started_from_a_running_server(server):
    port = server[0]
    assert json.loads(call(port, "/api/state")[1])["demo"] is False
    assert call(port, "/api/demo", "POST", body={})[0] == 200
    state = json.loads(call(port, "/api/state")[1])
    assert state["demo"] and state["count"] == 24
    assert call(port, "/api/demo", "POST", body={})[0] == 200  # idempotent


def test_cli_demo_does_not_connect_to_any_index(monkeypatch):
    from snapfind import cli

    served = {}
    monkeypatch.setattr(db, "connect", lambda *a: pytest.fail("opened an index in demo mode"))
    monkeypatch.setattr(web, "serve", lambda con, port, **kw: served.update(con=con, **kw))
    assert cli.main(["ui", "--demo", "--no-open"]) == 0
    assert served == {"con": None, "open_browser": False, "demo": True}


def test_index_runs_in_the_background_one_at_a_time_and_cancels(server, monkeypatch, tmp_path):
    port = server[0]
    started, release = threading.Event(), threading.Event()

    def fake_update(con, roots=None, limit=None, progress=None):
        for i in range(1, 5):
            progress(i, 4, 0.1)
            started.set()
            release.wait(5)
        return {}

    monkeypatch.setattr(indexer, "update", fake_update)
    monkeypatch.setattr(indexer, "folders", lambda con: [tmp_path])
    assert call(port, "/api/index", "POST", body={})[0] == 200
    assert started.wait(5)
    assert call(port, "/api/index", "POST", body={})[0] == 409  # one run at a time
    status = json.loads(call(port, "/api/index/status")[1])
    assert status["state"] == "running" and status["total"] == 4
    assert call(port, "/api/index/cancel", "POST", body={})[0] == 200
    release.set()
    for _ in range(50):
        status = json.loads(call(port, "/api/index/status")[1])
        if status["state"] != "running":
            break
        threading.Event().wait(0.1)
    assert status["state"] == "cancelled"
    monkeypatch.setattr(indexer, "update", lambda con, progress=None, **kw: progress(2, 2, 0.1))
    assert call(port, "/api/index", "POST", body={})[0] == 200  # a new run is allowed after


def test_index_without_a_screenshots_folder_says_so(server, monkeypatch):
    monkeypatch.setattr(indexer, "folders", lambda con: [])
    status, body, _ = call(server[0], "/api/index", "POST", body={})
    assert status == 400 and b"snapfind index <folder>" in body
