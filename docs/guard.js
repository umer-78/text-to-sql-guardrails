// sqlguard/guard.py in the browser: the same rules on a small SQLite parser of its own. Anything the parser
// can't read is blocked. tests/test_browser_guard.py sends the bench's queries, Spider's and others through
// this file and through the Python guard, and expects the same decision for the same reasons.
export const DENIED_FUNCTIONS = new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer', 'randomblob', 'zeroblob', 'sqlite_compileoption_get', 'sqlite_offset']);
export const POLICY = { row_limit: 1000, max_depth: 3, max_rows_scanned: 10_000_000, allow_recursive: false, denied_columns: {} };

// ---- words ----
const OPS = ['->>', '||', '<<', '>>', '<=', '>=', '==', '<>', '!=', '->', ...'()+-*/%&|~<>=,.;'];
export function tokenize(sql) {
  const out = [];
  for (let i = 0; i < sql.length;) {
    const c = sql[i], start = i;
    if (/\s/.test(c)) { i++; continue; }
    if (sql.startsWith('--', i)) { const n = sql.indexOf('\n', i); i = n < 0 ? sql.length : n + 1; continue; }
    if (sql.startsWith('/*', i)) { const n = sql.indexOf('*/', i + 2); if (n < 0) throw new Error('a comment is never closed'); i = n + 2; continue; }
    const close = { "'": "'", '"': '"', '`': '`', '[': ']' }[c], blob = /[xX]/.test(c) && sql[i + 1] === "'";
    if (close || blob) {
      const q = blob ? "'" : close;
      let text = '', j = i + (blob ? 2 : 1);
      for (;; j++) {
        if (j >= sql.length) throw new Error(`a ${c === "'" || blob ? 'string' : 'name'} is never closed`);
        if (sql[j] === q) { if (q !== ']' && sql[j + 1] === q) { text += q; j++; continue; } break; }
        text += sql[j];
      }
      i = j + 1;
      out.push({ k: c === "'" || blob ? 'str' : 'id', v: text, quoted: true, start, end: i });
      continue;
    }
    let m = /^(?:0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(sql.slice(i, i + 80));
    if (m) { i += m[0].length; out.push({ k: 'num', v: m[0], start, end: i }); continue; }
    m = /^[\p{L}_][\p{L}\p{N}_$]*/u.exec(sql.slice(i, i + 200));
    if (m) { i += m[0].length; out.push({ k: 'id', v: m[0], w: m[0].toUpperCase(), start, end: i }); continue; }
    m = /^(?:\?\d*|[:@$][\p{L}\p{N}_]+)/u.exec(sql.slice(i, i + 80));
    if (m) { i += m[0].length; out.push({ k: 'param', v: m[0], start, end: i }); continue; }
    const op = OPS.find((o) => sql.startsWith(o, i));
    if (!op) throw new Error(`unexpected ${JSON.stringify(c)}`);
    i += op.length;
    out.push({ k: 'op', v: op, start, end: i });
  }
  return out;
}

// ---- grammar: one read-only query ----
// words that end an expression or a table reference, so they are never read as a bare alias or a column
const STOP = new Set('SELECT FROM WHERE GROUP HAVING ORDER LIMIT OFFSET UNION INTERSECT EXCEPT JOIN INNER LEFT RIGHT FULL OUTER CROSS NATURAL ON USING AS AND OR NOT IN IS LIKE GLOB MATCH REGEXP BETWEEN CASE WHEN THEN ELSE END EXISTS NULL COLLATE ISNULL NOTNULL ESCAPE WINDOW FILTER OVER WITH VALUES SET DISTINCT ALL BY ASC DESC INDEXED'.split(' '));
const COMPARE = { OR: 1, AND: 2, '=': 4, '==': 4, '!=': 4, '<>': 4, IS: 4, IN: 4, LIKE: 4, GLOB: 4, MATCH: 4, REGEXP: 4, BETWEEN: 4, ISNULL: 4, NOTNULL: 4, NOT: 4, '<': 5, '<=': 5, '>': 5, '>=': 5, '&': 6, '|': 6, '<<': 6, '>>': 6, '+': 7, '-': 7, '*': 8, '/': 8, '%': 8, '||': 9, '->': 9, '->>': 9, COLLATE: 10 };

class Parser {
  constructor(tokens) { this.t = tokens; this.i = 0; }
  peek(n = 0) { return this.t[this.i + n]; }
  is(word, n = 0) { const t = this.peek(n); return !!t && !t.quoted && (t.w === word || (t.k === 'op' && t.v === word)); }
  take(word) { if (this.is(word)) { this.i++; return true; } return false; }
  need(word) { if (!this.take(word)) throw new Error(`expected ${word}${this.peek() ? ` before ${JSON.stringify(this.peek().v)}` : ' at the end'}`); }
  name() { const t = this.peek(); if (!t || !(t.k === 'id' || t.k === 'str') || (!t.quoted && STOP.has(t.w))) throw new Error(t ? `expected a name, found ${JSON.stringify(t.v)}` : 'the query ends too early'); this.i++; return t; }
  alias() { if (this.take('AS')) return this.name().v; const t = this.peek(); return t && (t.k === 'id' || t.k === 'str') && (t.quoted || !STOP.has(t.w)) ? this.name().v : ''; }
  list(one) { const all = [one()]; while (this.take(',')) all.push(one()); return all; }

  query() {
    const kids = [], names = new Set();
    let recursive = false;
    if (this.take('WITH')) {
      recursive = this.take('RECURSIVE');
      kids.push(...this.list(() => {
        const name = this.name().v;
        names.add(name.toLowerCase());
        if (this.take('(')) { this.list(() => this.name()); this.need(')'); }
        this.need('AS');
        if (this.take('NOT')) this.need('MATERIALIZED'); else this.take('MATERIALIZED');
        this.need('(');
        const q = this.query();
        this.need(')');
        return { t: 'CTE', alias: name, kids: [q] };
      }));
    }
    let left = this.core();
    while (this.is('UNION') || this.is('INTERSECT') || this.is('EXCEPT')) { this.i++; this.take('ALL') || this.take('DISTINCT'); left = { t: 'SetOperation', kids: [left, this.core()] }; }
    kids.unshift(left);
    if (this.is('ORDER')) kids.push(...this.order());
    let limit = null;
    if (this.take('LIMIT')) {
      limit = this.expr();
      kids.push(limit);
      if (this.take(',')) { limit = this.expr(); kids.push(limit); } else if (this.take('OFFSET')) kids.push(this.expr());
    }
    return { t: 'Query', kids, recursive, limit, top: left, names };
  }
  order() { this.need('ORDER'); this.need('BY'); return this.list(() => { const e = this.expr(); this.take('ASC') || this.take('DESC'); if (this.take('NULLS')) this.take('FIRST') || this.need('LAST'); return e; }); }
  core() {
    if (this.is('(')) { this.i++; const q = this.query(); this.need(')'); return { t: 'Subquery', alias: '', kids: [q] }; }
    if (this.is('VALUES')) { this.i++; return { t: 'Values', kids: this.list(() => this.row()) }; }
    this.need('SELECT');
    this.take('DISTINCT') || this.take('ALL');
    const outputs = this.list(() => {
      if (this.take('*')) return { t: 'Star', kids: [] };
      const e = this.expr(), alias = this.alias();
      return alias ? { t: 'Alias', alias, kids: [e] } : e;
    });
    const kids = [...outputs];
    if (this.take('FROM')) kids.push(...this.from());
    if (this.take('WHERE')) kids.push(this.expr());
    if (this.take('GROUP')) { this.need('BY'); kids.push(...this.list(() => this.expr())); }
    if (this.take('HAVING')) kids.push(this.expr());
    if (this.take('WINDOW')) this.list(() => { this.name(); this.need('AS'); kids.push(...this.window()); });
    return { t: 'Select', kids, outputs };
  }
  from() {
    const kids = [this.source()];
    for (;;) {
      if (this.take(',')) { kids.push(this.source()); continue; }
      const at = this.i;
      if (this.take('NATURAL')) kids.push({ t: 'Natural', kids: [] });
      if (this.take('LEFT') || this.take('RIGHT') || this.take('FULL')) this.take('OUTER'); else this.take('INNER') || this.take('CROSS');
      if (!this.take('JOIN')) { if (this.i !== at) throw new Error('expected JOIN'); return kids; }
      kids.push(this.source());
      if (this.take('ON')) kids.push(this.expr());
      else if (this.take('USING')) { this.need('('); kids.push(...this.list(() => { const n = this.name(); return { t: 'Using', name: n.v, kids: [] }; })); this.need(')'); }
    }
  }
  source() {
    if (this.take('(')) {
      const inner = this.is('SELECT') || this.is('WITH') || this.is('VALUES') || this.is('(') ? [this.query()] : this.from();
      this.need(')');
      return { t: 'Subquery', source: true, alias: this.alias(), kids: inner };
    }
    let name = this.name().v;
    const prefixed = this.take('.');
    if (prefixed) name = this.name().v;
    const kids = [];
    if (this.take('(')) { if (!this.is(')')) kids.push(...this.list(() => this.expr())); this.need(')'); }
    const alias = this.alias();
    if (this.take('INDEXED')) { this.need('BY'); this.name(); } else if (this.is('NOT') && this.is('INDEXED', 1)) this.i += 2;
    return { t: 'Table', name, prefixed, alias, kids };
  }
  row() { this.need('('); const kids = this.list(() => this.expr()); this.need(')'); return { t: 'Tuple', kids }; }
  window() {
    this.need('(');
    const kids = [];
    if (this.peek()?.k === 'id' && !['PARTITION', 'ORDER', 'ROWS', 'RANGE', 'GROUPS'].includes(this.peek().w)) this.name();
    if (this.take('PARTITION')) { this.need('BY'); kids.push(...this.list(() => this.expr())); }
    if (this.is('ORDER')) kids.push(...this.order());
    if (this.take('ROWS') || this.take('RANGE') || this.take('GROUPS')) while (!this.is(')')) { if (!this.peek()) throw new Error('the query ends too early'); this.i++; }
    this.need(')');
    return kids;
  }
  expr(min = 0) {
    let left = this.unary();
    for (;;) {
      const t = this.peek(), op = t && !t.quoted ? (t.k === 'op' ? t.v : t.w) : null, power = COMPARE[op];
      if (!power || power < min) return left;
      if (op === 'NOT' && !['IN', 'LIKE', 'GLOB', 'MATCH', 'REGEXP', 'BETWEEN', 'NULL'].some((w) => this.is(w, 1))) return left;
      this.i++;
      if (op === 'NOT' && this.take('NULL')) continue;
      const kind = op === 'NOT' ? this.t[this.i++].w : op;
      if (kind === 'ISNULL' || kind === 'NOTNULL') continue;
      if (kind === 'COLLATE') { this.name(); continue; }
      if (kind === 'BETWEEN') { const a = this.expr(5); this.need('AND'); left = { t: 'Op', kids: [left, a, this.expr(5)] }; continue; }
      if (kind === 'IN') {
        if (this.take('(')) { const kids = this.is(')') ? [] : this.is('SELECT') || this.is('WITH') || this.is('VALUES') ? [this.query()] : this.list(() => this.expr()); this.need(')'); left = { t: 'Op', kids: [left, ...kids] }; } else left = { t: 'Op', kids: [left, this.source()] };
        continue;
      }
      if (kind === 'IS') { this.take('NOT'); if (this.take('DISTINCT')) this.need('FROM'); }
      left = { t: 'Op', kids: [left, this.expr(power + 1)] };
      if (['LIKE', 'GLOB', 'MATCH', 'REGEXP'].includes(kind) && this.take('ESCAPE')) left.kids.push(this.expr(power + 1));
    }
  }
  unary() {
    if (this.take('NOT')) return { t: 'Op', kids: [this.expr(3)] };
    if (this.take('-') || this.take('+') || this.take('~')) return { t: 'Op', kids: [this.expr(10)] };
    return this.primary();
  }
  primary() {
    const t = this.peek();
    if (!t) throw new Error('the query ends too early');
    if (t.k === 'num') { this.i++; return { t: 'Literal', value: t.v, kids: [] }; }
    if (t.k === 'str') { this.i++; return { t: 'Literal', kids: [] }; }
    if (t.k === 'param') { this.i++; return { t: 'Param', kids: [] }; }
    if (this.take('(')) {
      const kids = this.is('SELECT') || this.is('WITH') || this.is('VALUES') ? [this.query()] : this.list(() => this.expr());
      this.need(')');
      return { t: kids[0].t === 'Query' ? 'Subquery' : 'Paren', alias: '', kids };
    }
    if (t.k !== 'id') throw new Error(`unexpected ${JSON.stringify(t.v)}`);
    if (!t.quoted) {
      if (this.take('CASE')) {
        const kids = this.is('WHEN') ? [] : [this.expr()];
        while (this.take('WHEN')) { kids.push(this.expr()); this.need('THEN'); kids.push(this.expr()); }
        if (this.take('ELSE')) kids.push(this.expr());
        this.need('END');
        return { t: 'Case', kids };
      }
      if (this.take('EXISTS')) { this.need('('); const q = this.query(); this.need(')'); return { t: 'Exists', kids: [q] }; }
      if (t.w === 'CAST' && this.is('(', 1)) { this.i += 2; const e = this.expr(); this.need('AS'); this.name(); while (this.peek()?.k === 'id' && !this.is(')')) this.i++; if (this.take('(')) { this.list(() => this.expr()); this.need(')'); } this.need(')'); return { t: 'Cast', kids: [e] }; }
      if (['NULL', 'TRUE', 'FALSE', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP'].includes(t.w) && !this.is('(', 1) && !this.is('.', 1)) { this.i++; return { t: 'Literal', kids: [] }; }
      if (this.is('(', 1)) return this.call();
      if (STOP.has(t.w) && !this.is('.', 1)) throw new Error(`unexpected ${t.v}`);
    }
    this.i++;
    const parts = [t];
    while (this.take('.')) {
      if (this.take('*')) return { t: 'Column', star: true, table: parts.at(-1).v, name: '*', kids: [] };
      const n = this.peek();
      if (!n || (n.k !== 'id' && n.k !== 'str')) throw new Error('expected a column after "."');
      this.i++;
      parts.push(n);
    }
    return { t: 'Column', table: parts.length > 1 ? parts.at(-2).v : '', name: parts.at(-1).v, quoted: !!parts.at(-1).quoted, kids: [] };
  }
  call() {
    const name = this.peek().v;
    this.i += 2;
    const kids = [];
    let star = false;
    this.take('DISTINCT');
    if (this.take('*')) star = true; else if (!this.is(')')) kids.push(...this.list(() => this.expr()));
    if (this.is('ORDER')) kids.push(...this.order());
    this.need(')');
    if (this.take('FILTER')) { this.need('('); this.need('WHERE'); kids.push(this.expr()); this.need(')'); }
    if (this.take('OVER')) { if (this.is('(')) kids.push(...this.window()); else this.name(); }
    return { t: 'Func', name, star, kids };
  }
}

// every node, with the SELECTs around it and the CTE names it can see
const walk = function* (node, up = [], ctes = []) {
  yield [node, up, ctes];
  const next = node.t === 'Select' ? [...up, node] : up, seen = node.t === 'Query' ? [...ctes, node.names] : ctes;
  for (const k of node.kids) yield* walk(k, next, seen);
};
const split = (tokens) => { const out = [[]]; for (const t of tokens) if (t.k === 'op' && t.v === ';') out.push([]); else out.at(-1).push(t); return out.filter((s) => s.length); };

// schema: [{ name, rows, columns: [names] }]
export function check(sql, schema, policy = {}, estimate = null) {
  const p = { ...POLICY, ...policy }, no = (...reasons) => ({ allowed: false, sql, reasons, tables: [], columns: [], scanned: null });
  let statements, tree;
  try { statements = split(tokenize(sql)); } catch (e) { return no(`does not parse: ${e.message}`); }
  const words = statements[0], first = words?.[0].k === 'id' && !words[0].quoted ? words[0].w : 'UNREADABLE';
  if (words && first !== 'SELECT' && first !== 'WITH') return no(`${first} statements are not allowed; only read-only queries run`);
  if (statements.length !== 1) return no(`${statements.length} statements; exactly one query is allowed`);
  try {
    const parser = new Parser(words);
    tree = parser.query();
    if (parser.peek()) {
      const w = parser.peek().w;
      if (first === 'WITH' && ['INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(w)) return no(`${w} statements are not allowed; only read-only queries run`);
      throw new Error(`unexpected ${JSON.stringify(parser.peek().v)}`);
    }
  } catch (e) {
    const w = first === 'WITH' && words.find((t) => !t.quoted && ['INSERT', 'UPDATE', 'DELETE'].includes(t.w));
    return no(w ? `${w.w} statements are not allowed; only read-only queries run` : `does not parse: ${e.message}`);
  }
  if (tree.top.t === 'Values') return no('VALUES statements are not allowed; only read-only queries run');
  const nodes = [...walk(tree)], of = (type) => nodes.filter(([n]) => n.t === type).map(([n]) => n), low = (s) => s.toLowerCase(), reasons = [];
  const tableOf = new Map(schema.map((t) => [low(t.name), { ...t, cols: new Map(t.columns.map((c) => [low(c), c])) }]));

  for (const f of of('Func')) if (DENIED_FUNCTIONS.has(low(f.name))) reasons.push(`function ${low(f.name)}() is not allowed`);
  const deepest = Math.max(0, ...nodes.filter(([n]) => n.t === 'Select').map(([, up]) => up.length));
  if (deepest > p.max_depth) reasons.push(`subqueries nested ${deepest} deep; the limit is ${p.max_depth}`);
  if (of('Query').some((q) => q.recursive) && !p.allow_recursive) reasons.push('recursive CTEs are not allowed');

  const ctes = new Set(of('CTE').map((c) => low(c.alias))), derived = new Set(of('Subquery').filter((s) => s.alias).map((s) => low(s.alias))), aliases = new Map(), tables = [];
  const beside = new Map(), computed = new Set(nodes.filter(([n]) => n.source && n.kids[0].t === 'Query').map(([, up]) => up.at(-1))); // SELECT -> the real tables it reads; SELECTs that also read a query
  const put = (map, key, value) => map.set(key, (map.get(key) || new Set()).add(value));
  for (const [t, up, seen] of nodes.filter(([n]) => n.t === 'Table')) {
    const name = low(t.name);
    if (!t.prefixed && seen.some((names) => names.has(name))) { computed.add(up.at(-1)); continue; } // a CTE, only where its WITH reaches; main.Customer is always the real table
    if (name.startsWith('sqlite_')) { reasons.push(`system table ${t.name} is not allowed`); continue; }
    if (!tableOf.has(name)) { reasons.push(`unknown table ${t.name} (not in the schema)`); continue; }
    tables.push(tableOf.get(name).name);
    put(aliases, low(t.alias || t.name), name);
    put(aliases, name, name);
    put(beside, up.at(-1), name);
  }
  const outputs = new Set(of('Select').flatMap((s) => s.outputs).filter((e) => e.alias).map((e) => low(e.alias))), columns = new Map(), used = [...new Set([...aliases.values()].flatMap((s) => [...s]))];
  const add = (t, c) => columns.set(`${t}.${c}`, [t, c]);
  for (const c of of('Column')) {
    if (c.star) continue;
    const name = low(c.name), qual = low(c.table);
    if (qual) {
      if (aliases.has(qual)) {
        const owners = [...aliases.get(qual)].filter((t) => tableOf.get(t).cols.has(name));
        owners.forEach((t) => add(t, name));
        if (!owners.length && !ctes.has(qual) && !derived.has(qual)) reasons.push(`unknown column ${c.table}.${c.name} (not in ${[...aliases.get(qual)].map((t) => tableOf.get(t).name).sort().join(' or ')})`);
      } else if (!ctes.has(qual) && !derived.has(qual)) reasons.push(`unknown table or alias ${c.table}`);
      continue;
    }
    const owners = used.filter((t) => tableOf.get(t).cols.has(name));
    if (owners.length) owners.forEach((t) => add(t, name));
    else if (!outputs.has(name) && !ctes.size && !derived.size && !c.quoted) reasons.push(`unknown column ${c.name} (in none of ${[...new Set(tables)].sort().join(', ') || 'the tables used'})`);
  }
  const denied = new Set(Object.entries(p.denied_columns).flatMap(([t, cs]) => cs.map((c) => `${low(t)}.${low(c)}`)));
  // joining on a column reads it, though SQLite's authorizer never hears of it
  for (const u of of('Using')) for (const t of used) if (tableOf.get(t).cols.has(low(u.name))) add(t, low(u.name));
  for (const [n, up] of nodes) {
    if (n.t !== 'Natural') continue;
    const here = [...(beside.get(up.at(-1)) || [])];
    for (const t of here) for (const c of tableOf.get(t).cols.keys()) if (here.some((o) => o !== t && tableOf.get(o).cols.has(c)) || (computed.has(up.at(-1)) && denied.has(`${t}.${c}`))) add(t, c);
  }
  for (const [key, [t, c]] of [...columns].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (denied.has(key)) reasons.push(`column ${tableOf.get(t).name}.${tableOf.get(t).cols.get(c)} is withheld by policy`);
  for (const [n, up] of nodes) {
    const qual = n.t === 'Column' && n.star ? low(n.table) : n.t === 'Star' ? '' : null;
    if (qual === null) continue;
    for (const t of [...((qual ? aliases.get(qual) : beside.get(up.at(-1))) || [])].sort()) {
      const hidden = [...tableOf.get(t).cols].filter(([c]) => denied.has(`${t}.${c}`)).map(([, c]) => c);
      if (hidden.length) reasons.push(`SELECT * on ${tableOf.get(t).name} would expose ${hidden.join(', ')}`);
    }
  }
  const out = { allowed: !reasons.length, sql, reasons: [...new Set(reasons)], tables: [...new Set(tables)].sort(), columns: [...columns.values()].map(([t, c]) => `${tableOf.get(t).name}.${c}`).sort(), scanned: null, aliases: Object.fromEntries([...aliases].map(([k, v]) => [k, [...v]])) };
  if (reasons.length) return out;
  const text = sql.slice(words[0].start, words.at(-1).end), small = tree.limit?.t === 'Literal' && /^\d+$/.test(tree.limit.value || '') && Number(tree.limit.value) <= p.row_limit;
  out.sql = small ? text : `SELECT * FROM (${text}${/--/.test(text) ? '\n' : ''}) LIMIT ${p.row_limit}`;
  if (estimate) {
    try { out.scanned = estimate(out.sql, out.aliases); } catch (e) { return { ...out, allowed: false, reasons: [`SQLite cannot plan it: ${String(e.message || e).replace(/^.*?sqlite3 result code \d+: /, '')}`] }; }
    if (out.scanned > p.max_rows_scanned) { out.allowed = false; out.reasons.push(`the plan scans about ${out.scanned.toLocaleString('en-US')} rows; the limit is ${p.max_rows_scanned.toLocaleString('en-US')}`); }
  }
  return out;
}

// rows read by the plan's full scans, multiplied as nested loops multiply them (lines: EXPLAIN QUERY PLAN's details)
export function scanned(lines, schema, aliases) {
  const rows = new Map(schema.map((t) => [t.name.toLowerCase(), t.rows]));
  let total = 1;
  for (const l of lines) { const m = /^SCAN (\w+)/.exec(l); if (m) total *= Math.max(1, ...(aliases[m[1].toLowerCase()] || [m[1].toLowerCase()]).map((t) => rows.get(t) || 1)); }
  return total > 1 ? Math.min(total, 1e18) : 0;
}
