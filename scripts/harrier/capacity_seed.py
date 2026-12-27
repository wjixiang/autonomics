"""Create fresh deterministic SQLite source databases before normal app migration."""

import re
import sqlite3
import uuid
from collections import Counter
from contextlib import closing
from pathlib import Path


def document(i):
    return (
        f"sample{i:07}",
        f"Field observation {i} at station {i % 211}. Rainfall {i % 87} mm.",
    )


def seed(home, wiki, bib):
    home.mkdir()
    src = Path(__file__).resolve().parents[2] / "crates"
    for lib, count, schema, tables in [
        (
            "wiki",
            wiki,
            "wiki/src/storage/turso_wiki_storage.rs",
            ["entries", "search_docs", "search_postings"],
        ),
        ("bib", bib, "bib-base/src/bib_base.rs", ["articles"]),
    ]:
        if count == 0:
            continue
        ddl = (src / schema).read_text()
        with closing(sqlite3.connect(home / (lib + ".db"))) as db, db:
            for table in tables:
                offset = ddl.index("CREATE TABLE IF NOT EXISTS " + table + " (")
                db.execute(ddl[offset : ddl.index(";", offset)])
            for i in range(count):
                key = str(uuid.UUID(int=i + 1))
                title, body = document(i)
                if lib == "bib":
                    db.execute(
                        "INSERT INTO articles(id,citekey,title,abstract) VALUES(?,?,?,?)",
                        (key, title, title, body),
                    )
                else:
                    db.execute(
                        "INSERT INTO entries(id,title,content,ctime,mtime) VALUES(?,?,?,1,1)",
                        (key, title, body),
                    )
                    # Fixed ASCII-only fixture, matching wiki::search::tokenize.
                    tokens = re.findall("[a-z0-9]+", (title + " " + body).lower())
                    db.execute(
                        "INSERT INTO search_docs VALUES(?,?)", (key, len(tokens))
                    )
                    db.executemany(
                        "INSERT INTO search_postings VALUES(?,?,?)",
                        ((k, key, v) for k, v in Counter(tokens).items()),
                    )
