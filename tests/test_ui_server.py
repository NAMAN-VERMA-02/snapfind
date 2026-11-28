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
