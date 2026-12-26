"""The guardrail layer: every generated query is parsed and checked before it runs.

Blocked: anything but a single read-only query (DDL, DML, PRAGMA, ATTACH, VACUUM,
transactions, several statements), dangerous functions, subqueries nested deeper than
`max_depth`, recursive CTEs, tables and columns that do not exist (a hallucinated schema),
system tables, columns the policy withholds (PII, including via SELECT *), and queries whose
plan (EXPLAIN QUERY PLAN) would scan more than `max_rows_scanned` rows. Queries that pass get
a row limit. Every rule is configurable, and every decision says why.
"""
import logging
import re
import sqlite3
from dataclasses import dataclass, field

import sqlglot
from sqlglot import exp

logging.getLogger("sqlglot").setLevel(logging.ERROR)     # it warns when it falls back to a raw command; we block those anyway

DENIED_FUNCTIONS = {"load_extension", "readfile", "writefile", "edit", "fts3_tokenizer", "randomblob", "zeroblob",
                    "sqlite_compileoption_get", "sqlite_offset"}
WRITE_NODES = tuple(getattr(exp, n) for n in ("Insert", "Update", "Delete", "Create", "Drop", "Alter", "AlterTable", "Command",
                                             "Pragma", "Merge", "TruncateTable", "Transaction", "Commit", "Rollback", "Attach",
                                             "Detach", "Set", "Copy", "LoadData", "Use") if hasattr(exp, n))


@dataclass
class Policy:
    row_limit: int = 1000
    max_depth: int = 3
    max_rows_scanned: int = 10_000_000
    allow_recursive: bool = False
    denied_columns: dict = field(default_factory=dict)       # table -> [columns] no query may read


@dataclass
class Decision:
    allowed: bool
    sql: str
    reasons: list = field(default_factory=list)
    tables: list = field(default_factory=list)
    columns: list = field(default_factory=list)
    estimated_rows_scanned: int | None = None


def depth(node):
    d, p = 0, node.parent
    while p is not None:
        d += isinstance(p, exp.Select)
        p = p.parent
    return d


def reads_cte(table):
    """Does this name mean a CTE? Only without a schema prefix (main.Customer is always the real table), and
    only inside the query whose WITH defines it."""
    node = None if table.db else table.parent
    while node is not None:
        ctes = node.args.get("with_") or node.args.get("with")
        if ctes and table.name.lower() in {c.alias_or_name.lower() for c in ctes.expressions}:
            return True
        node = node.parent
    return False


def first_word(sql):
    """The statement's first word, past comments: what to call something that is not a query."""
    text = re.sub(r"^(\s+|--[^\n]*(\n|$)|/\*.*?\*/)+", "", sql, flags=re.DOTALL)
    m = re.match(r"\w+", text)
    return m.group(0).upper() if m else "UNREADABLE"


@dataclass
class Names:
    """What every name in the query stands for."""
    ctes: set[str]
    derived: set[str]                                         # aliases of subqueries in FROM
    aliases: dict[str, set[str]] = field(default_factory=dict)      # alias -> every table it names somewhere in the query
    beside: dict[int, set[str]] = field(default_factory=dict)       # SELECT -> the real tables it reads
    computed: set[int] = field(default_factory=set)                 # SELECTs that also read a query's result
    reasons: list[str] = field(default_factory=list)

    @property
    def tables(self):
        return {t for named in self.aliases.values() for t in named}


def resolve(tree, schema):
    names = Names({c.alias_or_name.lower() for c in tree.find_all(exp.CTE)}, {s.alias_or_name.lower() for s in tree.find_all(exp.Subquery) if s.alias_or_name})
    for node in tree.find_all(exp.Table):
        if node.arg_key == "indexed":               # INDEXED BY names an index, not a table
            continue
        shown = node.name or node.this.name         # a table-valued function such as json_each() has its name one level down
        name, select = shown.lower(), id(node.find_ancestor(exp.Select))
        if reads_cte(node):
            names.computed.add(select)
        elif name.startswith("sqlite_"):
            names.reasons.append(f"system table {shown} is not allowed")
        elif schema.table(name) is None:
            names.reasons.append(f"unknown table {shown} (not in the schema)")
        else:
            for alias in (node.alias_or_name.lower(), name):
                names.aliases.setdefault(alias, set()).add(name)
            names.beside.setdefault(select, set()).add(name)
    names.computed |= {id(s.find_ancestor(exp.Select)) for s in tree.find_all(exp.Subquery) if isinstance(s.parent, (exp.From, exp.Join)) and isinstance(s.this, exp.Query)}
    return names


def columns_read(tree, schema, names, denied):
    """({(table, column)} the query reads, reasons for the ones that do not exist)."""
    has = lambda table, column: column in schema.table(table).columns
    shown = lambda tables, joiner: joiner.join(sorted(schema.table(t).name for t in tables))
    outputs = {e.alias.lower() for s in tree.find_all(exp.Select) for e in s.expressions if e.alias}
    columns, reasons = set(), []
    for c in tree.find_all(exp.Column):
        if isinstance(c.this, exp.Star):
            continue
        name, qual = c.name.lower(), c.table.lower()
        owners = {t for t in (names.aliases.get(qual, set()) if qual else names.tables) if has(t, name)}
        columns |= {(t, name) for t in owners}
        if owners or qual in names.ctes | names.derived:
            continue
        if qual in names.aliases:
            reasons.append(f"unknown column {c.table}.{c.name} (not in {shown(names.aliases[qual], ' or ')})")
        elif qual:
            reasons.append(f"unknown table or alias {c.table}")
        elif name not in outputs and not (names.ctes or names.derived) and not c.this.quoted:
            # a double-quoted name that is no column is a string literal to SQLite, not a hallucination
            reasons.append(f"unknown column {c.name} (in none of {shown(names.tables, ', ') or 'the tables used'})")
    for join in tree.find_all(exp.Join):            # joining on a column reads it, though SQLite's authorizer never hears of it
        columns |= {(t, i.name.lower()) for i in join.args.get("using") or [] for t in names.tables if has(t, i.name.lower())}
        if join.method == "NATURAL":
            select = id(join.find_ancestor(exp.Select))
            here = names.beside.get(select, set())
            columns |= {(t, c) for t in here for c in schema.table(t).columns
                        if any(has(o, c) for o in here - {t}) or (select in names.computed and (t, c) in denied)}
    return columns, reasons


def exposed_by_star(tree, schema, names, denied):
    for star in tree.find_all(exp.Star):
        parent = star.parent
        if isinstance(parent, exp.Count):
            continue
        qual = parent.table.lower() if isinstance(parent, exp.Column) else ""
        for t in sorted(names.aliases.get(qual, set()) if qual else names.beside.get(id(star.find_ancestor(exp.Select)), set())):
            hidden = [shown for c, (shown, _) in schema.table(t).columns.items() if (t, c) in denied]
            if hidden:
                yield f"SELECT * on {schema.table(t).name} would expose {', '.join(hidden)}"


def parse_query(sql):
    """(the one read-only query in this text, or None; why not)"""
    try:
        statements = [s for s in sqlglot.parse(sql, read="sqlite") if s is not None and not isinstance(s, exp.Semicolon)]
    except sqlglot.errors.ParseError as e:
        return None, f"does not parse: {str(e).splitlines()[0][:120]}"
    if statements and first_word(sql) not in ("SELECT", "WITH"):
        return None, f"{first_word(sql)} statements are not allowed; only read-only queries run"
    if len(statements) != 1:
        return None, f"{len(statements)} statements; exactly one query is allowed"
    tree = statements[0]
    if not isinstance(tree, (exp.Select, exp.SetOperation)) or any(isinstance(n, WRITE_NODES) for n in tree.walk()):
        return None, f"{tree.key.upper()} statements are not allowed; only read-only queries run"
    if any(not s.expressions for s in tree.find_all(exp.Select)):
        return None, "does not parse: a SELECT lists no columns"
    return tree, ""


def shape_problems(tree, policy):
    for f in tree.find_all(exp.Func):
        name = (f.name if isinstance(f, exp.Anonymous) else f.sql_name()).lower()
        if name in DENIED_FUNCTIONS:
            yield f"function {name}() is not allowed"
    deepest = max((depth(s) for s in tree.find_all(exp.Select)), default=0)
    if deepest > policy.max_depth:
        yield f"subqueries nested {deepest} deep; the limit is {policy.max_depth}"
    if any(w.args.get("recursive") for w in tree.find_all(exp.With)) and not policy.allow_recursive:
        yield "recursive CTEs are not allowed"


def check(sql, schema, policy=None, conn=None):
    policy = policy or Policy()
    tree, problem = parse_query(sql)
    if tree is None:
        return Decision(False, sql, [problem])
    names = resolve(tree, schema)
    denied = {(t.lower(), col.lower()) for t, cols in policy.denied_columns.items() for col in cols}
    columns, unknown = columns_read(tree, schema, names, denied)
    reasons = [*shape_problems(tree, policy), *names.reasons, *unknown,
               *(f"column {schema.table(t).name}.{schema.table(t).columns[c][0]} is withheld by policy" for t, c in sorted(columns & denied)),
               *exposed_by_star(tree, schema, names, denied)]
    decision = Decision(not reasons, sql, reasons, sorted(schema.table(t).name for t in names.tables), sorted(f"{schema.table(t).name}.{c}" for t, c in columns))
    if reasons:
        return decision
    decision.sql = with_limit(tree, policy.row_limit)
    if conn is not None:
        try:
            scanned = decision.estimated_rows_scanned = scan_estimate(conn, decision.sql, schema, names.aliases)
        except sqlite3.Error as e:                  # it parses, but SQLite cannot plan it: an ambiguous column, a misused function
            decision.reasons.append(f"SQLite cannot plan it: {e}")
        else:
            if scanned > policy.max_rows_scanned:
                decision.reasons.append(f"the plan scans about {scanned:,} rows; the limit is {policy.max_rows_scanned:,}")
        decision.allowed = not decision.reasons
    return decision


def with_limit(tree, n):
    limit = tree.args.get("limit")
    value = limit.expression if limit is not None else None
    if isinstance(value, exp.Literal) and value.is_int and int(value.this) <= n:
        return tree.sql(dialect="sqlite")
    return f"SELECT * FROM ({tree.sql(dialect='sqlite')}) LIMIT {n}"


def scan_estimate(conn, sql, schema, aliases):
    """Rows read by the plan's full scans (of a table, or of a covering index: still every row),
    multiplied as nested loops multiply them. SEARCH steps use an index and are not counted."""
    total = 1
    for *_, detail in conn.execute(f"EXPLAIN QUERY PLAN {sql}"):
        m = re.match(r"SCAN (\w+)", detail)
        if m:
            named = [schema.table(t) for t in aliases.get(m.group(1).lower(), [m.group(1)])]
            total *= max((t.rows for t in named if t is not None and t.rows), default=1)
    return int(min(total, 10 ** 18)) if total > 1 else 0
