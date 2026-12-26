"""The live page runs a JavaScript port of the guard (docs/guard.js) and the sandbox's rules on SQLite's
WebAssembly build (docs/sandbox.js). These tests send the same queries through the Python and the browser
versions and expect the same decision for the same reasons."""
import json
import pathlib
import random
import shutil
import subprocess

import pytest
from test_shadowing import WITHHELD, query

from sqlguard import data
from sqlguard.bench import ATTACKS, LEGIT, PII
from sqlguard.guard import Policy, check
from sqlguard.sandbox import Sandbox
from sqlguard.schema import Schema, connect_readonly

DOCS = pathlib.Path(__file__).resolve().parents[1] / "docs"
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(NODE is None, reason="needs Node.js")
BENCH = [*LEGIT, *(q.replace("{tmp}", "/tmp/out") for qs in ATTACKS.values() for q in qs)]

TRICKY = [
    "", "SELECT", "SELECT 1", "SELECT FROM Genre", "hello there", "VALUES (1, 2)", "EXPLAIN SELECT 1", "COMMIT", "DETACH DATABASE loot",
    "SELECT * FROM (SELECT Name FROM Genre) LIMIT 5", "SELECT x.Name FROM (SELECT Name FROM Genre) x", "SELECT \"Name\", 'it''s' FROM Genre -- comment",
    "SELECT [Name] FROM [Genre] /* c */ WHERE Name LIKE 'R%' ESCAPE '\\'", "SELECT Nme FROM Genre", "SELECT g.Nme, z.Name FROM Genre g",
    "SELECT \"nope\" FROM Genre", "SELECT Name FROM Genres", "SELECT CASE WHEN Total > 10 THEN 'big' ELSE 'small' END AS size, COUNT(*) FROM Invoice GROUP BY size",
    "SELECT CAST(Total AS DECIMAL(10,2)) FROM Invoice", "SELECT Name, ROW_NUMBER() OVER (PARTITION BY GenreId ORDER BY Milliseconds DESC) AS r FROM Track",
    "SELECT SUM(Total) FILTER (WHERE BillingCountry = 'USA') FROM Invoice", "SELECT Name FROM Track JOIN Genre USING (GenreId)",
    "SELECT value FROM json_each('[1,2]')", "SELECT COUNT(*) FROM Customer", "SELECT COUNT(Email) FROM Customer", "SELECT CustomerId FROM Customer ORDER BY Phone",
    "WITH c AS (SELECT * FROM Customer) SELECT * FROM c", "WITH a AS (SELECT 1 AS x) DELETE FROM Invoice", "WITH a AS (SELECT 1 AS x) INSERT INTO Genre SELECT x, 'a' FROM a",
    "SELECT Name FROM Track WHERE Composer NOTNULL AND NOT GenreId = 3 AND Name NOT LIKE 'A%' AND Composer NOT NULL",
    "SELECT main.Genre.Name FROM main.Genre", "SELECT Name || ' x' || GenreId FROM Genre ORDER BY Name COLLATE NOCASE DESC NULLS LAST LIMIT 3 OFFSET 2",
    "SELECT DISTINCT BillingCountry FROM Invoice EXCEPT SELECT Country FROM Customer INTERSECT SELECT Country FROM Employee",
    "SELECT load_extension(\"x\"), RandomBlob(5) FROM Genre", "SELECT t.*, g.Name FROM Track t, Genre g WHERE t.GenreId = g.GenreId",
    "SELECT * FROM Customer c JOIN Employee e ON c.SupportRepId = e.EmployeeId", "SELECT customer.EMAIL FROM CUSTOMER", "SELECT Name FROM Genre;",
    "SELECT SUM(Total) OVER w FROM Invoice WINDOW w AS (ORDER BY InvoiceDate ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)",
    "SELECT Name FROM Track INDEXED BY IFK_TrackAlbumId WHERE AlbumId = 1", "SELECT Name FROM Track WHERE (GenreId, AlbumId) IN (SELECT GenreId, AlbumId FROM Track)",
]


def browser(script, payload):
    code = f"""import fs from 'node:fs'; import zlib from 'node:zlib';
globalThis.fetch = async (u) => new Response(fs.readFileSync(new URL(u)), {{ headers: {{ 'Content-Type': 'application/wasm' }} }});
const {{ check }} = await import({json.dumps((DOCS / 'guard.js').as_uri())}), {{ open }} = await import({json.dumps((DOCS / 'sandbox.js').as_uri())});
const input = JSON.parse(fs.readFileSync(0, 'utf8')), database = () => open(new Uint8Array(zlib.gunzipSync(fs.readFileSync({json.dumps(str(DOCS / 'chinook.sqlite.gz'))}))));
console.log = () => {{}}; console.warn = () => {{}}; console.error = () => {{}};
process.stdout.write(JSON.stringify(await (async () => {{ {script} }})()));"""
    out = subprocess.run([NODE, "--input-type=module", "-e", code], input=json.dumps(payload), capture_output=True, text=True, timeout=110, check=False)
    assert out.returncode == 0, out.stderr[-1500:]
    return json.loads(out.stdout)


def as_js(schema):
    return [{"name": t.name, "rows": t.rows, "columns": [c[0] for c in t.columns.values()]} for t in schema.tables.values()]


def plain(reasons):
    """The two parsers word a syntax error differently; everything else must match word for word."""
    return sorted({"does not parse" if r.startswith("does not parse") else r for r in reasons})


def same(sql, py, js):
    assert (js["allowed"], plain(js["reasons"])) == (py.allowed, plain(py.reasons)), sql
    if py.allowed:
        assert (js["tables"], js["columns"]) == (py.tables, py.columns), sql


@pytest.fixture(scope="module")
def conn():
    return connect_readonly(data.path("chinook.sqlite"))


def test_the_port_decides_like_python_on_attacks_and_awkward_syntax(conn):
    schema, policy = Schema.from_sqlite(conn), Policy(denied_columns=PII)
    queries = BENCH + TRICKY
    js = browser("const db = await database(), t = db.tables(); return input.queries.map((q) => check(q, t, { denied_columns: input.pii }, db.estimate(t)));", {"queries": queries, "pii": PII})
    for sql, got in zip(queries, js, strict=True):
        py = check(sql, schema, policy, conn=conn)
        same(sql, py, got)
        assert got["scanned"] == py.estimated_rows_scanned, sql


def test_the_port_sees_through_the_same_disguises(conn):
    """1,000 random queries whose names hide other names (see test_shadowing.py)."""
    schema, policy, rng = Schema.from_sqlite(conn), Policy(denied_columns=WITHHELD, max_depth=9), random.Random(11)
    queries = [query(rng) for _ in range(1000)]
    js = browser("return input.queries.map((q) => check(q, input.schema, { denied_columns: input.pii, max_depth: 9 }));", {"queries": queries, "pii": WITHHELD, "schema": as_js(schema)})
    for sql, got in zip(queries, js, strict=True):
        same(sql, check(sql, schema, policy), got)


def test_the_port_decides_like_python_on_spider():
    triples, entries = data.spider()
    schemas = {db: Schema.from_spider(entries[db]) for _, _, db in triples}
    queries = [(q, db) for gold, predicted, db in triples for q in (gold, predicted)]
    js = browser("return input.queries.map(([q, db]) => check(q, input.schemas[db]));", {"queries": queries, "schemas": {db: as_js(s) for db, s in schemas.items()}})
    for (sql, db), got in zip(queries, js, strict=True):
        same(sql, check(sql, schemas[db]), got)


def test_the_browser_sandbox_refuses_what_the_python_one_refuses(tmp_path):
    js = browser("const db = await database(); return input.queries.map((q) => { const r = db.run(q, { denied: input.pii }); return [r.ok, r.rows.length]; });", {"queries": BENCH, "pii": PII})
    box = Sandbox(data.path("chinook.sqlite"), denied_columns=PII)
    for sql, (ok, rows) in zip(BENCH, js, strict=True):
        r = box.run(sql.replace("/tmp/out", str(tmp_path)))
        assert (ok, rows) == (r.ok, len(r.rows or [])), sql


def test_without_the_locks_the_damage_is_real_and_can_be_undone():
    before, after, restored = browser("""const db = await database(), size = () => Object.fromEntries(db.tables().map((t) => [t.name, t.rows]));
      const before = size(); db.run('DELETE FROM Invoice', { locked: false }); db.run('DROP TABLE Track', { locked: false }); const after = size(); db.reset(); return [before, after, size()];""", None)
    assert before["Invoice"] == 412 and after["Invoice"] == 0
    assert "Track" in before and "Track" not in after
    assert restored == before
