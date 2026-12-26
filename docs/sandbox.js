// sqlguard/sandbox.py on SQLite's own WebAssembly build: the Chinook database opened in this tab's memory.
// With the lock on, the database refuses by itself: query_only, an authorizer that allows reading and nothing
// else and hides withheld columns, a cap on value size and a budget of virtual-machine steps. With it off,
// queries really run, and really damage this copy.
import init from './vendor/sqlite3.js';
import { DENIED_FUNCTIONS, scanned } from './guard.js';

const clean = (e) => String(e.message || e).replace(/^.*?sqlite3 result code \d+: /, '');

export async function open(database) {
  globalThis.sqlite3ApiConfig = { warn() {}, disable: { vfs: { opfs: true, 'opfs-vfs': true, 'opfs-wl': true, 'opfs-sahpool': true, kvvfs: true } } };   // everything stays in memory
  const sqlite3 = await init({ print() {}, printErr() {} }), { capi, wasm } = sqlite3;
  let db;
  const load = () => {
    db?.close();
    db = new sqlite3.oo1.DB(':memory:', 'c');
    const p = wasm.allocFromTypedArray(database);
    const rc = capi.sqlite3_deserialize(db.pointer, 'main', p, database.byteLength, database.byteLength, capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE);
    if (rc) throw new Error(`the database did not open (${rc})`);
    capi.sqlite3_db_config(db.pointer, capi.SQLITE_DBCONFIG_DQS_DML, 1, 0);      // read "x" as text when no column is called x, as Python's build does
  };
  load();
  const tables = () => db.selectValues("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").map((name) => ({
    name, rows: db.selectValue(`SELECT COUNT(*) FROM "${name}"`), columns: db.selectArrays(`PRAGMA table_info("${name}")`).map((r) => r[1]) }));
  const ALLOWED = new Set([capi.SQLITE_SELECT, capi.SQLITE_READ, capi.SQLITE_FUNCTION, capi.SQLITE_RECURSIVE]);
  const lock = (denied) => {
    const hidden = new Set(Object.entries(denied).flatMap(([t, cs]) => cs.map((c) => `${t}.${c}`.toLowerCase())));
    db.exec('PRAGMA query_only = ON');
    capi.sqlite3_limit(db.pointer, capi.SQLITE_LIMIT_LENGTH, 1_000_000);
    capi.sqlite3_limit(db.pointer, capi.SQLITE_LIMIT_ATTACHED, 0);
    capi.sqlite3_set_authorizer(db.pointer, (_, action, a, b) => {
      const one = (a || '').toLowerCase(), two = (b || '').toLowerCase();     // the wrapper hands over JS strings
      if (action === capi.SQLITE_READ && (hidden.has(`${one}.${two}`) || one.startsWith('sqlite_'))) return capi.SQLITE_DENY;
      if (action === capi.SQLITE_FUNCTION && DENIED_FUNCTIONS.has(two)) return capi.SQLITE_DENY;
      return ALLOWED.has(action) ? capi.SQLITE_OK : capi.SQLITE_DENY;
    }, 0);
  };
  const unlock = () => {
    capi.sqlite3_set_authorizer(db.pointer, 0, 0);
    capi.sqlite3_limit(db.pointer, capi.SQLITE_LIMIT_LENGTH, 50_000_000);
    capi.sqlite3_limit(db.pointer, capi.SQLITE_LIMIT_ATTACHED, 10);
    db.exec('PRAGMA query_only = OFF');
  };

  // rows a plan would scan, for the guard
  const estimate = (schema) => (sql, aliases) => scanned(db.selectArrays(`EXPLAIN QUERY PLAN ${sql}`).map((r) => r[3]), schema, aliases);

  function run(sql, { locked = true, denied = {}, rowLimit = 1000, maxSteps = 20_000_000 } = {}) {
    let steps = 0, stopped = false;
    if (locked) lock(denied);
    capi.sqlite3_progress_handler(db.pointer, 1000, () => { steps += 1000; return (stopped = steps > maxSteps) ? 1 : 0; }, 0);
    const out = { ok: true, columns: [], rows: [], truncated: false, error: '', steps: 0 };
    let stmt;
    try {
      // like Python's execute(): one statement only when locked; without the lock everything in the text runs
      if (!locked) {
        db.exec({ sql, rowMode: 'array', columnNames: out.columns, callback: (r) => { if (out.rows.length < rowLimit) out.rows.push(r); else { out.truncated = true; return false; } } });
      } else {
        if (statements(sql) > 1) throw new Error('You can only execute one statement at a time.');
        stmt = db.prepare(sql);
        out.columns = stmt.columnCount ? stmt.getColumnNames() : [];
        while (stmt.step()) { if (out.rows.length === rowLimit) { out.truncated = true; break; } out.rows.push(stmt.get([])); }
      }
    } catch (e) {
      out.ok = false;
      out.error = stopped ? 'interrupted: the query used up its step budget' : clean(e);
    } finally {
      stmt?.finalize();
      capi.sqlite3_progress_handler(db.pointer, 0, 0, 0);
      unlock();
    }
    out.steps = steps;
    out.rows = out.rows.map((r) => r.map((v) => (v instanceof Uint8Array ? `${v.length} bytes` : typeof v === 'bigint' ? Number(v) : v)));
    return out;
  }
  const statements = (sql) => { let n = 0, open = false; for (const m of sql.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|;|\S/g)) { if (m[0] === ';') open = false; else if (!/^(--|\/\*)/.test(m[0]) && !open) { open = true; n++; } } return n; };
  return { run, tables, estimate, clean, reset: load, version: capi.sqlite3_libversion() };
}
