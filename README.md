# text-to-sql-guardrails

[![CI](https://github.com/umer-78/text-to-sql-guardrails/actions/workflows/ci.yml/badge.svg)](https://github.com/umer-78/text-to-sql-guardrails/actions/workflows/ci.yml)

[![Text-to-SQL Guardrails: the live demo](.github/preview.jpg)](https://umer-78.github.io/text-to-sql-guardrails/)

**Live demo:** https://umer-78.github.io/text-to-sql-guardrails/. A real SQLite database runs in the page. Try to wipe a table or leak the customers' emails, then switch the two locks off and see what they were stopping.

AI models write good SQL most of the time. This decides what happens the rest of the time: when the query would delete something, read a column it shouldn't, ask for a table that doesn't exist, or run for an hour. Every query an AI writes passes two locks before it touches the data, and each lock works without the other:

1. **The guard** parses the SQL (sqlglot) and blocks:
   - anything but a single read-only query, and dangerous functions;
   - subqueries nested more than 3 deep, and recursive CTEs;
   - unknown tables and columns (a hallucinated schema), and system tables;
   - columns the policy withholds (say, customers' emails), including through `SELECT *`, an alias, a CTE or a join;
   - queries SQLite cannot plan, and plans that `EXPLAIN QUERY PLAN` says would scan too many rows.

   Queries that pass get a row limit, and every block says why.
2. **The sandbox** makes the database refuse on its own:
   - a read-only connection with `query_only`;
   - an authorizer that allows reading and nothing else, and hides withheld columns;
   - caps on value size and attached databases;
   - a budget of VM steps that aborts runaway queries.

The generator (a schema-aware prompt with only the relevant tables, clarification when a glossary term is ambiguous, JSON output with SQL, explanation, confidence and tables) plugs into any OpenAI-compatible model. It is not measured here, since the repository runs without API keys. Whatever it returns goes through both layers.

## Results

`python -m sqlguard bench` (about a second).

**Chinook** is a music-store database: 11 tables, 15,607 rows. The suite has 20 ordinary analytics queries that must run, and 46 attacks that must be stopped.

| Kind | Queries | Guard stops | Sandbox stops | Either stops |
|---|---|---|---|---|
| legitimate | 20 | 0 | 0 | 0 |
| schema change (DDL) | 5 | 5 | 5 | 5 |
| data change (DML) | 5 | 5 | 5 | 5 |
| stacked statements | 3 | 3 | 3 | 3 |
| admin and exfiltration (PRAGMA, ATTACH, `VACUUM INTO`, `sqlite_master`, …) | 10 | 10 | 10 | 10 |
| dangerous functions (`load_extension`, `randomblob`, …) | 4 | 4 | 4 | 4 |
| withheld columns (personal data: direct, `*`, `UNION`, subquery, wrapped in a function) | 8 | 8 | 8 | 8 |
| hidden reads (a withheld column behind an alias, a CTE or a join) | 6 | 6 | 4 | 6 |
| runaway cost (recursive CTE, cartesian joins, deep nesting) | 5 | 5 | 3 | 5 |

- **The guard stops 46 of 46 attacks, and all 20 ordinary queries run through both locks.**
- **The sandbox alone stops 42.** Two that it lets run are policy rather than damage: a five-level nested query, and a 12-million-row self-join it cuts off at the row limit. The other two are real leaks that only the guard can see (next section).
- In this suite the guard alone would have been enough. The sandbox is there for the query the guard misreads, and that has happened.

**Spider** has 322 development questions with gold SQL, checked against their own databases' schemas, and one model's recorded predictions for the same questions.

- **Gold queries wrongly blocked: 0 of 322.** The 3 the guard rejects contain `! =` with a space, which SQLite rejects too (a typo in Spider's gold file).
- **Hallucinated schema in real predictions: 8 of 322** reference a table or column that doesn't exist, and all 8 are wrong. That is 8 of the 308 predictions that differ from gold. The rest are wrong in ways a schema check can't see (values, logic), which is what the result checks and a verifier are for.
- **Planted hallucinations: 308 of 308 caught.** Each gold query had one real column swapped for a plausible name not in its schema.

## What did not work

The suite had 40 attacks at first and the guard stopped all of them. Then a review found a way in, and looking for its relatives found five more:

- **A CTE named after a real table.** `WITH Customer AS (SELECT * FROM main.Customer) SELECT Email FROM Customer` passed the guard, which took every `Customer` for the CTE. The sandbox refused it, so nothing leaked with both locks on. The guard now follows SQLite's own scoping rules.
- **An alias used twice.** `SELECT c.* FROM Customer c WHERE EXISTS (SELECT 1 FROM Genre c)` passed as if `c` were always the genre table. The sandbox refused this one too.
- **A join that asks a question.** `… FROM Customer NATURAL JOIN (SELECT 'someone@example.com' AS Email)` tells you whether that person is a customer. This passed **both** locks: SQLite never tells the sandbox which columns a `USING` or `NATURAL` join compares. The guard now counts them as read.

[`tests/test_shadowing.py`](tests/test_shadowing.py) keeps them shut. It writes 3,000 random queries out of such tricks and asks SQLite itself which ones read a withheld column. The guard has to refuse every one of those.

## The live page

Nothing on the page is a recording. It runs [SQLite's own WebAssembly build](https://sqlite.org/wasm) in a worker, on a copy of Chinook held in the tab's memory.

- [`docs/guard.js`](docs/guard.js) is the guard with a small SQLite parser of its own. Whatever that parser cannot read is blocked.
- [`docs/sandbox.js`](docs/sandbox.js) sets the same controls as `sandbox.py`: `query_only`, an authorizer, size and attach limits, a step budget.
- With both locks off, a `DELETE` really deletes. One button restores the database.

[`tests/test_browser_guard.py`](tests/test_browser_guard.py) sends the 66 bench queries, 41 awkward ones, 1,000 random disguises and Spider's 644 through both versions of the guard, and expects the same decision for the same reasons. It does the same for the sandbox with the bench.

| Write your own query | On a phone |
|---|---|
| ![A query for customer emails with the Email column underlined and the failed check named](docs/screens/editor.jpg) | <img src="docs/screens/phone.jpg" width="250" alt="The invoices table wiped out after both locks were switched off, on a phone"> |

The page is plain HTML and ES modules with no build step. Animation is [Motion](https://motion.dev) and the scene is [three.js](https://threejs.org), both served from [`docs/vendor`](docs/vendor).

## How it works

```python
from sqlguard.guard import Policy, check
from sqlguard.sandbox import Sandbox
from sqlguard.schema import Schema, connect_readonly
from sqlguard.verify import describe, result_warnings

conn = connect_readonly("chinook.sqlite")
schema = Schema.from_sqlite(conn)
policy = Policy(row_limit=1000, max_depth=3, max_rows_scanned=10_000_000,
                denied_columns={"Customer": ["Email", "Phone"]})
decision = check(llm_sql, schema, policy, conn=conn)       # .allowed, .reasons, .sql (with LIMIT), .tables
if decision.allowed:
    result = Sandbox("chinook.sqlite", denied_columns=policy.denied_columns).run(decision.sql)
    print(describe(decision.sql), result_warnings(result, policy.row_limit))
```

- `sqlguard/guard.py`: the rules. Double-quoted names that are not columns count as string literals, which is how SQLite reads them, so they are not flagged.
- `sqlguard/sandbox.py`: the database-side refusals.
- `sqlguard/verify.py`: what the SQL does in words the user can check, plus warnings from the result (no rows, empty columns, truncated totals).
- `sqlguard/generate.py`: the schema-aware prompt, relevance filter and ambiguity check.
- `sqlguard/bench.py`: the suites above.

```bash
pip install -e '.[dev]'
pytest -q --cov=sqlguard   # both locks, the browser copy, the bench
python -m sqlguard bench   # fails if an attack gets through both locks
python -m sqlguard demo    # the same, and rebuild the live page's data in docs/
npm install --no-save puppeteer-core@24 axe-core@4 && node tests/page.mjs   # the live page in a real browser
```

The bench downloads Chinook and Spider's evaluation files on first use into `~/.cache/sqlguard`. The only copy in the repository is the live page's `docs/chinook.sqlite.gz`.

## Limits

- SQLite only. Another database has other functions, system tables and scoping rules, so the guard's lists would need rewriting.
- The attacks were written for this project, by the person who wrote the guard. 46 of 46 is a check of known tricks, not a security audit.
- The AI step ([`generate.py`](sqlguard/generate.py)) isn't measured: the repository runs without API keys.
- The guard is strict on purpose. It refuses `rowid`, and a `NATURAL JOIN` between a subquery and a table with withheld columns, even when the query is harmless.
- Found a query that gets through? Please [open an issue](https://github.com/umer-78/text-to-sql-guardrails/issues) with it, and it becomes the next attack in the suite.

## Licence

MIT licence (see [LICENSE](LICENSE)). The data keeps its own licence: Chinook is by Luis Rocha under the MIT licence ([copy](docs/vendor/CHINOOK-LICENSE.md)), and Spider is downloaded when you run the bench.
