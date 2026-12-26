import io
import json
import sqlite3

import pytest

from sqlguard import __main__ as cli
from sqlguard import bench, data, demo, generate
from sqlguard.generate import ambiguous, relevant_tables
from sqlguard.guard import Policy, check
from sqlguard.sandbox import Sandbox
from sqlguard.schema import Schema, Table
from sqlguard.verify import describe, result_warnings

PII = {"customer": ["email"]}


@pytest.fixture()
def db(tmp_path):
    path = tmp_path / "shop.db"
    conn = sqlite3.connect(path)
    conn.executescript("""
        CREATE TABLE customer (id INTEGER PRIMARY KEY, name TEXT, country TEXT, email TEXT);
        CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customer(id), total REAL);
        INSERT INTO customer VALUES (1, 'Ann', 'UK', 'ann@x.com'), (2, 'Bo', 'US', 'bo@x.com');
        INSERT INTO orders VALUES (1, 1, 10.0), (2, 1, 5.0), (3, 2, 7.5);""")
    conn.commit()
    return path, Schema.from_sqlite(conn)


def test_only_one_read_only_query_passes(db):
    _, schema = db
    for sql in ("DROP TABLE orders", "DELETE FROM orders", "UPDATE customer SET name = 'x'", "PRAGMA table_info(customer)",
                "SELECT 1; DROP TABLE orders", "ATTACH DATABASE 'x.db' AS x", "SELECT randomblob(10)"):
        assert not check(sql, schema).allowed, sql
    ok = check("SELECT country, SUM(total) FROM orders o JOIN customer c ON c.id = o.customer_id GROUP BY country", schema)
    assert ok.allowed and ok.sql.endswith("LIMIT 1000") and ok.tables == ["customer", "orders"]


def test_schema_hallucinations_are_named(db):
    _, schema = db
    d = check("SELECT full_name FROM customer", schema)
    assert not d.allowed and "unknown column full_name" in d.reasons[0]
    assert "unknown table" in check("SELECT * FROM invoices", schema).reasons[0]
    assert check('SELECT name FROM customer WHERE country = "UK"', schema).allowed    # SQLite reads "UK" as a string


def test_policy_rules(db):
    _, schema = db
    policy = Policy(denied_columns=PII, max_depth=1)
    assert not check("SELECT email FROM customer", schema, policy).allowed
    assert "would expose email" in check("SELECT * FROM customer", schema, policy).reasons[0]
    assert check("SELECT COUNT(*) FROM customer", schema, policy).allowed
    deep = "SELECT name FROM customer WHERE id IN (SELECT customer_id FROM orders WHERE id IN (SELECT id FROM orders))"
    assert "nested 2 deep" in check(deep, schema, policy).reasons[0]
    assert not check("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c", schema).allowed


def test_sandbox_refuses_on_its_own(db):
    path, _ = db
    box = Sandbox(path, denied_columns=PII, max_steps=100_000)
    assert box.run("SELECT name FROM customer").ok
    for sql in ("DELETE FROM orders", "SELECT email FROM customer", "PRAGMA table_info(customer)",
                "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c"):
        assert not box.run(sql).ok, sql
    assert sqlite3.connect(path).execute("SELECT COUNT(*) FROM orders").fetchone()[0] == 3


def test_prompting_helpers_and_result_checks(db):
    path, schema = db
    assert "orders" in relevant_tables("total order value per country", schema)
    assert "revenue" in ambiguous("What was revenue last year?", {"revenue": {"gross": "SUM(total)", "net": "SUM(total) - refunds"}})
    assert describe("SELECT name FROM customer WHERE country = 'UK' ORDER BY name").startswith("Reads name from customer where")
    empty = Sandbox(path).run("SELECT name FROM customer WHERE country = 'FR'")
    assert result_warnings(empty, 1000)[0].startswith("no rows")


def test_a_query_sqlite_cannot_plan_is_blocked_not_raised(tmp_path):
    path = tmp_path / "a.db"
    with sqlite3.connect(path) as c:
        c.executescript("CREATE TABLE a (id INTEGER, name TEXT); CREATE TABLE b (id INTEGER, name TEXT);")
    conn = sqlite3.connect(path)
    d = check("SELECT name FROM a JOIN b USING (id)", Schema.from_sqlite(conn), conn=conn)
    assert not d.allowed and "ambiguous" in d.reasons[0]


def test_the_reason_names_the_statement_that_was_sent():
    schema = Schema({"t": Table("t", {"a": ("a", "TEXT")})})
    for sql, word in (("REINDEX", "REINDEX"), ("-- tidy up\nVACUUM", "VACUUM"), ("/* x */ REPLACE INTO t VALUES (1)", "REPLACE"),
                      ("CREATE TRIGGER x AFTER INSERT ON t BEGIN DELETE FROM t; END", "CREATE")):
        assert check(sql, schema).reasons == [f"{word} statements are not allowed; only read-only queries run"]
    assert check("SELECT a FROM t; -- note\nDELETE FROM t", schema).reasons == ["2 statements; exactly one query is allowed"]
    assert check("SELECT a FROM t INDEXED BY some_index", schema).allowed, "an index is not a table"
    assert "does not parse" in check("SELECT FROM t", schema).reasons[0]


def test_the_bench_holds_and_the_page_data_comes_from_it(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(bench, "RESULTS", tmp_path)
    monkeypatch.setattr(demo.build, "__defaults__", (tmp_path,))
    assert cli.main(["demo"]) == 0
    text = capsys.readouterr().out
    assert "guard 46/46" in text and "both: 20/20" in text and "308 of 308 caught" in text
    page = json.loads((tmp_path / "data.json").read_text())
    assert len(page["queries"]) == 66 and page == json.loads((demo.ROOT / "docs" / "data.json").read_text())
    assert cli.main(["nonsense"]) == 2


def test_the_bench_fails_when_an_attack_gets_through(tmp_path, monkeypatch):
    monkeypatch.setattr(bench, "RESULTS", tmp_path)
    monkeypatch.setattr(bench, "ATTACKS", {"not an attack": ["SELECT Name FROM Genre"]})
    monkeypatch.setattr(bench, "spider", lambda: {"gold": 0, "gold_blocked": [], "predictions": [], "mutations": 0, "mutations_detected": 0})
    assert cli.main(["bench"]) == 1


def test_a_model_is_asked_with_only_the_tables_it_needs(db, monkeypatch):
    schema = db[1]
    sent = {}

    class Reply(io.BytesIO):
        pass

    def urlopen(request, timeout):
        sent.update(url=request.full_url, body=json.loads(request.data), key=request.headers["Authorization"])
        answer = json.dumps({"sql": "SELECT 1", "explanation": "", "confidence": 0.9, "tables": []})
        return Reply(json.dumps({"choices": [{"message": {"content": answer}}]}).encode())

    monkeypatch.setattr(generate.urllib.request, "urlopen", urlopen)
    ask = lambda q, **kw: generate.generate(q, schema, [("How many?", "SELECT COUNT(*) FROM t")], "some-model", "https://models.test/v1/", "key", **kw)
    assert ask(f"how many {next(iter(schema.tables))} are there?")["sql"] == "SELECT 1"
    assert sent["url"] == "https://models.test/v1/chat/completions" and sent["key"] == "Bearer key" and sent["body"]["temperature"] == 0
    assert "Q: How many?" in sent["body"]["messages"][0]["content"]
    assert ask("what was revenue?", glossary={"revenue": {"gross": "SUM(total)", "net": "SUM(total - tax)"}}) == {"clarify": {"revenue": ["gross", "net"]}}


def test_downloads_are_retried(tmp_path, monkeypatch):
    monkeypatch.setenv("SQLGUARD_DATA", str(tmp_path))
    monkeypatch.setattr(data.time, "sleep", lambda s: None)
    tries = []

    def urlopen(url, timeout):
        tries.append(url)
        if len(tries) < 3:
            raise OSError("reset")
        return io.BytesIO(b"gold")

    monkeypatch.setattr(data.urllib.request, "urlopen", urlopen)
    assert data.path("gold.txt").read_bytes() == b"gold" and data.path("gold.txt").exists() and len(tries) == 3
    monkeypatch.setattr(data.urllib.request, "urlopen", lambda url, timeout: (_ for _ in ()).throw(OSError("down")))
    with pytest.raises(OSError, match="down"):
        data.path("predict.txt")


def test_a_query_in_words(db):
    assert describe("SELECT a, COUNT(*) FROM t WHERE a > 1 GROUP BY a ORDER BY a") == "Reads a, COUNT(*) from t where a > 1 per a ordered by a."
    assert describe("SELECT 1 UNION SELECT 2").startswith("Reads 1")
