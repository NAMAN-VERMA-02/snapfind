"""Demo data: 24 synthetic screenshots (the eval set's, all made up) with their OCR text, so
the demo needs no OCR at startup. build() copies them into a fresh folder and indexes them there."""

import json
import os
import shutil
import time
from pathlib import Path

from snapfind import db, embed, indexer
from snapfind.dates import taken_words, text_date_words

DEMO_DIR = Path(__file__).parent / "demo_data"


def build(dest: Path):
    """Copy the demo screenshots under `dest` and return an open connection to a new index there."""
    shots = Path(dest) / "shots"
    shots.mkdir(parents=True)
    con = db.connect(Path(dest) / "index.db")
    now = time.time()
    for item in json.loads((DEMO_DIR / "index.json").read_text(encoding="utf-8")):
        path = shots / item["file"]
        shutil.copyfile(DEMO_DIR / item["file"], path)
        mtime = now - item["days"] * 86400
        os.utime(path, (mtime, mtime))
        text = item["text"]
        parts = embed.chunks(text)
        emb = embed.embed(parts).tobytes() if parts else None
        dates = f"{taken_words(str(path), mtime)} {text_date_words(text)}".strip()
        sha1 = indexer._sha1(str(path))
        db.put(con, str(path), mtime, path.stat().st_size, sha1, emb, text, dates)
    con.commit()
    return con
