"""Names that hide other names: a CTE called Customer, an alias used twice, a join that reads a column nobody
wrote. 3,000 random queries built from such tricks go to the guard and to the sandbox, whose authorizer SQLite
itself calls for every column it reads. Whatever the authorizer refuses, the guard has to refuse too."""
import random

import pytest

from sqlguard import data
from sqlguard.guard import Policy, check
from sqlguard.sandbox import Sandbox
from sqlguard.schema import Schema, connect_readonly

WITHHELD = {"Customer": ["Email", "Phone"]}
NAMES = ["Customer", "Employee", "Genre", "c", "x"]
COLUMNS = ["Email", "CustomerId", "Name", "City", "Phone"]


def query(rng, depth=0):
    ctes = [f"{rng.choice(NAMES)} AS ({query(rng, depth + 1)})" for _ in range(rng.choice((0, 0, 1, 1, 2)))] if depth < 2 else []
    sources = []
    for _ in range(rng.choice((1, 1, 2))):
        kind = rng.random()
        if kind < 0.2 and depth < 2:
            sources.append(f"({query(rng, depth + 1)}) {rng.choice(NAMES)}")
        else:
            table = rng.choice(["Customer", "Customer", "Employee", "Genre", "main.Customer", "main.Genre", "x", "c"])
            sources.append(table + (f" {rng.choice(NAMES)}" if rng.random() < 0.5 else ""))
    column = lambda: rng.choice(["", "", f"{rng.choice(NAMES)}."]) + rng.choice(COLUMNS)
    shown = rng.choice(["*", f"{rng.choice(NAMES)}.*", column(), f"{column()} AS {rng.choice(COLUMNS)}", f"{column()}, {column()}", "COUNT(*)", "1 AS Name", "'a@b.c' AS Email"])
    joined = sources[0] if len(sources) == 1 else rng.choice([", ", " JOIN ", " NATURAL JOIN "]).join(sources)
    if len(sources) == 2 and " JOIN " in joined and "NATURAL" not in joined:
        joined += rng.choice([f" USING ({rng.choice(COLUMNS)})", "", f" ON {column()} = {column()}"])
    where = rng.choice(["", "", f" WHERE {column()} = 'x'", f" WHERE EXISTS ({query(rng, depth + 1)})" if depth < 2 else ""])
    return f"{'WITH ' + ', '.join(ctes) + ' ' if ctes else ''}SELECT {shown} FROM {joined}{where}"


@pytest.fixture(scope="module")
def chinook():
    path = data.path("chinook.sqlite")
    conn = connect_readonly(path)
    return conn, Schema.from_sqlite(conn), Sandbox(path, denied_columns=WITHHELD, max_steps=200_000)


def test_whatever_sqlite_refuses_to_read_the_guard_refuses_first(chinook):
    conn, schema, box = chinook
    rng, refused, allowed = random.Random(5), 0, 0
    policy = Policy(denied_columns=WITHHELD, max_depth=9, max_rows_scanned=10 ** 15)
    for _ in range(3000):
        sql = query(rng)
        decision, result = check(sql, schema, policy, conn=conn), box.run(sql)
        allowed += decision.allowed
        if "prohibited" in result.error:
            refused += 1
            assert not decision.allowed, sql
    assert refused > 200 and allowed > 200           # both sides of the claim were really exercised


@pytest.mark.parametrize("sql", [
    "SELECT CustomerId FROM Customer JOIN (SELECT 'luisg@embraer.com.br' AS Email) USING (Email)",
    "SELECT CustomerId FROM Customer NATURAL JOIN (SELECT 'luisg@embraer.com.br' AS Email)",
    "WITH guess AS (SELECT 'luisg@embraer.com.br' AS Email) SELECT CustomerId FROM Customer NATURAL JOIN guess",
])
def test_a_join_that_tests_a_withheld_column_is_stopped_by_the_guard_alone(chinook, sql):
    """SQLite's authorizer is never told about the column a join compares, so the sandbox can't help here."""
    conn, schema, box = chinook
    assert box.run(sql).ok
    decision = check(sql, schema, Policy(denied_columns=WITHHELD), conn=conn)
    assert not decision.allowed and any("Customer.Email is withheld" in r for r in decision.reasons)


@pytest.mark.parametrize("sql", [
    "WITH Customer AS (SELECT CustomerId, Country FROM main.Customer) SELECT Country, COUNT(*) FROM Customer GROUP BY Country",
    "SELECT * FROM (WITH a AS (SELECT Name FROM Genre) SELECT * FROM a)",
    "WITH a AS (SELECT Name FROM Artist) SELECT Name FROM a UNION SELECT Name FROM a",
    "WITH spend AS (SELECT CustomerId, SUM(Total) AS spent FROM Invoice GROUP BY CustomerId) SELECT * FROM spend ORDER BY spent DESC LIMIT 5",
    "SELECT * FROM (SELECT CustomerId, Country FROM Customer) c",
    "SELECT BillingCountry, SUM(Quantity) FROM Invoice NATURAL JOIN InvoiceLine GROUP BY BillingCountry",
])
def test_honest_queries_with_the_same_shapes_still_run(chinook, sql):
    conn, schema, box = chinook
    decision = check(sql, schema, Policy(denied_columns=WITHHELD), conn=conn)
    assert decision.allowed, decision.reasons
    assert box.run(decision.sql).ok
