import json
import sqlite3
from contextlib import closing
from datetime import UTC, datetime

SCHEDULE_VERSION = "2/"

from planner import analyse, apply, empty, local_today


class Conflict(ValueError):
    pass


class Store:
    def __init__(self, path):
        self.path = path
        with closing(self.connect()) as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1), rev INTEGER NOT NULL, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS history(rev INTEGER PRIMARY KEY, at TEXT, actor TEXT, kind TEXT, ident TEXT, patch TEXT, previous TEXT, operation TEXT UNIQUE);
                CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY, due TEXT, until_day TEXT, message TEXT, sent INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
            """)
            db.execute(
                "INSERT OR IGNORE INTO state VALUES (1,0,?)", (json.dumps(empty()),)
            )
            db.commit()

    def connect(self):
        db = sqlite3.connect(self.path, timeout=8)
        db.row_factory = sqlite3.Row
        return db

    def setting(self, key, value=None):
        with closing(self.connect()) as db:
            if value is not None:
                db.execute(
                    "INSERT INTO settings VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
                    (key, value),
                )
                db.commit()
            row = db.execute(
                "SELECT value FROM settings WHERE name=?", (key,)
            ).fetchone()
            return row[0] if row else None

    def view(self, today=None):
        with closing(self.connect()) as db:
            db.execute("BEGIN")
            rev, data = db.execute("SELECT rev,data FROM state").fetchone()
            history = [
                dict(r)
                for r in db.execute(
                    "SELECT rev,at,actor,kind,ident,patch,previous FROM history ORDER BY rev DESC"
                )
            ]
        for r in history:
            r["patch"], r["previous"] = (
                json.loads(r["patch"]),
                json.loads(r["previous"]),
            )
        return analyse(json.loads(data), today) | {"revision": rev, "history": history}

    def sync(self, db, data, today):
        current = analyse(data, today)["reminders"]
        db.execute("UPDATE alerts SET active=0 WHERE active=1")
        db.executemany(
            """INSERT INTO alerts(id,due,until_day,message) VALUES(:key,:day,:until,:message)
            ON CONFLICT(id) DO UPDATE SET due=excluded.due,until_day=excluded.until_day,message=excluded.message,active=1""",
            current,
        )
        db.execute(
            "INSERT OR REPLACE INTO settings VALUES('asOf',?)",
            (SCHEDULE_VERSION + today.isoformat(),),
        )

    def change(self, cmd, actor, today=None):
        today = today or local_today()
        rev, kind, key, patch, op = (
            cmd.get(k) for k in ("revision", "kind", "id", "fields", "operation")
        )
        if type(rev) is not int or not isinstance(op, str) or not 1 <= len(op) <= 120:
            raise ValueError(
                "A revisão e um identificador único da operação são obrigatórios."
            )
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            prior = db.execute(
                "SELECT rev,kind,ident,patch FROM history WHERE operation=?", (op,)
            ).fetchone()
            if prior:
                if (prior[1], prior[2], json.loads(prior[3])) != (kind, key, patch):
                    raise Conflict("Identificador de operação reutilizado.")
                return prior[0]
            revision, raw = db.execute("SELECT rev,data FROM state").fetchone()
            if revision != rev:
                raise Conflict("O planejamento mudou. Atualize antes de salvar.")
            data = json.loads(raw)
            before = (
                data["scenario"]
                if kind == "scenario"
                else data.get("accounts" if kind == "resubscribe" else kind, {}).get(
                    key
                )
            )
            if (
                kind in ("resubscribe", "payments")
                and isinstance(patch, dict)
                and patch.get("date", "") > today.isoformat()
            ):
                raise ValueError(
                    "A reassinatura futura é um plano. Confirme o pagamento somente depois."
                )
            apply(data, kind, key, patch)
            db.execute("UPDATE state SET rev=?,data=?", (rev + 1, json.dumps(data)))
            db.execute(
                "INSERT INTO history VALUES(?,?,?,?,?,?,?,?)",
                (
                    rev + 1,
                    datetime.now(UTC).isoformat(),
                    actor,
                    kind,
                    key,
                    json.dumps(patch),
                    json.dumps(before),
                    op,
                ),
            )
            self.sync(db, data, today)
            db.commit()
            return rev + 1

    def dispatch(self, deliver, clock):
        today = clock.date()
        with closing(self.connect()) as db:
            db.execute("BEGIN IMMEDIATE")
            stored = db.execute(
                "SELECT value FROM settings WHERE name='asOf'"
            ).fetchone()
            if not stored or stored[0] != SCHEDULE_VERSION + today.isoformat():
                self.sync(
                    db,
                    json.loads(db.execute("SELECT data FROM state").fetchone()[0]),
                    today,
                )
            if clock.hour >= 9:
                rows = list(
                    db.execute(
                        "SELECT id,message FROM alerts WHERE sent=0 AND active=1 AND due<=? AND until_day>=? ORDER BY id",
                        (today.isoformat(), today.isoformat()),
                    )
                )
                if rows:
                    # Same snapshot as the renderer. An edit cannot race this dispatch.
                    deliver(today.isoformat(), [dict(row) for row in rows])
                    db.executemany(
                        "UPDATE alerts SET sent=1 WHERE id=?",
                        [(r["id"],) for r in rows],
                    )
            db.commit()
