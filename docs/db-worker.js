// The database lives off the page's thread, so a runaway query never freezes the page.
import { open } from './sandbox.js';
import { check } from './guard.js';

const quiet = console.warn;
console.warn = (...a) => { if (!/opfs/i.test(String(a[0]))) quiet(...a); };       // SQLite's note that this tab keeps nothing on disk
const db = (async () => {
  const r = await fetch(new URL('chinook.sqlite.gz', import.meta.url));
  if (!r.ok) throw new Error(`the database did not load (${r.status})`);
  return open(new Uint8Array(await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()));
})();

let schema;
const work = {
  async open() { const d = await db; schema ||= d.tables(); return { schema, version: d.version }; },
  // one query through the locks that are on. The sandbox's own opinion is also asked when the guard stops it first.
  async run({ sql, guard, sandbox, policy }) {
    const d = await db, denied = policy.denied_columns, verdict = check(sql, schema, policy, d.estimate(schema)), limits = { denied, rowLimit: policy.row_limit };
    const reached = !guard || verdict.allowed;
    const result = reached ? d.run(guard ? verdict.sql : sql, { ...limits, locked: sandbox }) : null;
    return { verdict, result, alone: sandbox && !reached ? d.run(sql, { ...limits, locked: true }) : null, tables: d.tables() };
  },
  async reset() { const d = await db; d.reset(); return { tables: d.tables() }; },
};
onmessage = async ({ data: { id, type, body } }) => {
  try { await work.open(); postMessage({ id, ok: true, value: await work[type](body) }); } catch (e) { postMessage({ id, ok: false, error: String(e.message || e) }); }
};
