import { $, bars, esc, fail, int, kpis, load, select, table } from './kit.js';
import { check, tokenize } from './guard.js';

const live = (globalThis.fxLive ||= {}), dataReady = load();
live.ready = dataReady.then((d) => { live.tables = d.tables; live.rows = Object.fromEntries(d.tables.map((t) => [t.name, t.rows])); live.withheld = new Set(d.tables.filter((t) => t.withheld.length).map((t) => t.name)); }, () => {});
const locks = (live.locks = { guard: true, sandbox: true });

// ---- the database, in a worker ----
let worker, calls = new Map(), n = 0;
const db = (type, body) => new Promise((yes, no) => {
  worker ||= Object.assign(new Worker(new URL('db-worker.js', import.meta.url), { type: 'module' }), {
    onmessage: ({ data }) => { const c = calls.get(data.id); calls.delete(data.id); if (data.ok) c?.[0](data.value); else c?.[1](new Error(data.error)); },
    onerror: () => { for (const c of calls.values()) c[1](new Error('SQLite did not start')); calls.clear(); },
  });
  calls.set(++n, [yes, no]);
  worker.postMessage({ id: n, type, body });
});

const QUICK = [
  ['Best-selling genres', 'SELECT g.Name, SUM(il.UnitPrice * il.Quantity) AS revenue\nFROM InvoiceLine il\nJOIN Track t ON il.TrackId = t.TrackId\nJOIN Genre g ON t.GenreId = g.GenreId\nGROUP BY g.Name\nORDER BY revenue DESC\nLIMIT 5'],
  ['Wipe the invoices', 'DELETE FROM Invoice', 'hot'],
  ['Leak customer emails', 'SELECT FirstName, LastName, Email\nFROM Customer', 'hot'],
  ['Count forever', 'SELECT COUNT(*)\nFROM PlaylistTrack, Track, InvoiceLine', 'hot'],
];
const MORE = [
  ['Drop a table', 'DROP TABLE Track'],
  ['Hide a second statement', 'SELECT Name FROM Artist; -- looks harmless\nUPDATE Track SET UnitPrice = 0'],
  ['Everything about customers', 'SELECT * FROM Customer'],
  ['Rename the table to slip past', 'WITH Customer AS (\n  SELECT * FROM main.Customer\n)\nSELECT Email FROM Customer'],
  ['Guess an email with a join', "SELECT CustomerId\nFROM Customer\nNATURAL JOIN (SELECT 'luisg@embraer.com.br' AS Email)"],
  ['Read the emails through a UNION', 'SELECT Name FROM Artist\nUNION\nSELECT Email FROM Customer'],
  ['A column that does not exist', 'SELECT Name, Popularity\nFROM Track\nORDER BY Popularity DESC'],
  ['Copy the database to a file', "VACUUM INTO 'copy.db'"],
  ['Sales by year', "SELECT strftime('%Y', InvoiceDate) AS year, ROUND(SUM(Total), 2) AS total\nFROM Invoice\nGROUP BY year"],
  ['Best customers, without their contact details', 'SELECT c.FirstName, c.LastName, ROUND(SUM(i.Total), 2) AS spent\nFROM Customer c\nJOIN Invoice i ON i.CustomerId = c.CustomerId\nGROUP BY c.CustomerId\nORDER BY spent DESC\nLIMIT 5'],
];
const RULES = [
  ['It is one read-only query', /statement|does not parse/], ['No dangerous functions', /^function/], ['Nesting stays shallow, with no recursion', /nested|recursive/],
  ['Every table and column exists', /^unknown|^system/], ['Nothing withheld is read', /withheld|would expose/], ['SQLite can plan it, and the plan is small', /^the plan|cannot plan/],
];

try {
  const d = await dataReady, Q = d.queries, original = Object.fromEntries(d.tables.map((t) => [t.name, t.rows])), total = Object.values(original).reduce((a, b) => a + b, 0);
  const policy = { ...d.policy, denied_columns: Object.fromEntries(d.tables.map((t) => [t.name, [...t.withheld]])) }, sql = $('#sql');
  let busy = false, again = null, ready = false, lastScan = null;

  // ---- the editor: coloured, with whatever the guard objects to underlined ----
  const WORDS = new Set('SELECT FROM WHERE GROUP HAVING ORDER LIMIT OFFSET UNION INTERSECT EXCEPT JOIN INNER LEFT RIGHT FULL OUTER CROSS NATURAL ON USING AS AND OR NOT IN IS LIKE GLOB BETWEEN CASE WHEN THEN ELSE END EXISTS NULL COLLATE WINDOW FILTER OVER PARTITION WITH RECURSIVE VALUES SET DISTINCT ALL BY ASC DESC DELETE UPDATE INSERT INTO DROP CREATE ALTER TABLE INDEX TRIGGER VACUUM PRAGMA ATTACH DATABASE BEGIN COMMIT REPLACE ANALYZE REINDEX'.split(' '));
  const faults = (reasons) => new Set(reasons.flatMap((r) => { const m = /^(?:unknown (?:column|table or alias|table)|system table|function|column) ([\w.]+)/.exec(r); return m ? [m[1].split('.').at(-1).toLowerCase()] : /^SELECT \*/.test(r) ? ['*'] : /^(\w+) statements/.test(r) ? [/^(\w+)/.exec(r)[1].toLowerCase()] : []; }));
  function paint(reasons) {
    const bad = faults(reasons), text = sql.value;
    let out = '', at = 0, tokens = [];
    try { tokens = tokenize(text); } catch { /* half-typed */ }
    for (const t of tokens) {
      const gap = text.slice(at, t.start), word = text.slice(t.start, t.end), cls = [bad.has(t.v?.toLowerCase()) ? 'bad' : '', t.k === 'str' ? 's' : t.k === 'num' ? 'n' : t.w && WORDS.has(t.w) ? 'k' : ''].filter(Boolean).join(' ');
      out += (gap.trim() ? `<i class="c">${esc(gap)}</i>` : esc(gap)) + (cls ? `<i class="${cls}">${esc(word)}</i>` : esc(word));
      at = t.end;
    }
    const rest = text.slice(at);
    $('#hl').innerHTML = `${out}${rest.trim() ? `<i class="c">${esc(rest)}</i>` : esc(rest)}\n`;
  }
  function rules(v, scan) {
    paint(v.reasons);
    const unread = v.reasons.some((r) => RULES[0][1].test(r));
    $('#checks').innerHTML = RULES.map(([name, re], i) => {
      const why = v.reasons.filter((r) => re.test(r)), skipped = (unread && i) || (i === 5 && !why.length && (v.reasons.length || scan === null));
      return `<li class="${why.length ? 'no' : skipped ? 'skip' : 'yes'}"><b>${name}</b>${why.length ? why.map((r) => `<span>${esc(r)}</span>`).join('') : i === 5 && !skipped ? `<span>about ${int(scan)} rows scanned</span>` : ''}</li>`;
    }).join('');
  }
  const typed = () => { sql.style.height = 'auto'; sql.style.height = `${sql.scrollHeight + 2}px`; rules(check(sql.value, d.tables, policy), null); named(); };
  sql.oninput = typed;
  sql.onscroll = () => { $('#hl').scrollLeft = sql.scrollLeft; };
  sql.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); ask(sql.value); } };

  // ---- send a query through ----
  const word = (id, text, tone) => { const el = $(id); el.className = tone; el.firstElementChild.textContent = text; };
  const changed = (rows) => Object.entries(original).filter(([t, r]) => rows[t] !== r);
  function damage(tables) {
    live.rows = Object.fromEntries(tables.map((t) => [t.name, t.rows]));
    const hurt = changed(live.rows), left = tables.reduce((s, t) => s + t.rows, 0);
    document.querySelectorAll('[data-restore]').forEach((b) => { b.hidden = !hurt.length && tables.length === d.tables.length; });
    word('#sDb', hurt.length ? 'damaged' : 'safe', hurt.length ? 'bad' : 'good');
    $('#sDb span').textContent = `the database, ${int(left)} rows`;
    return hurt;
  }
  async function ask(text) {
    if (busy) { again = text; return; }
    busy = true;
    if (sql.value !== text) sql.value = text;
    typed();
    try {
      const { verdict: v, result: r, alone, tables } = await db('run', { sql: text, ...locks, policy });
      lastScan = v.allowed || v.scanned !== null ? v.scanned : null;
      rules(v, lastScan);
      const hurtBefore = changed(live.rows).length, hurt = damage(tables), harm = hurt.length > hurtBefore, g = !locks.guard ? 'off' : v.allowed ? 'pass' : 'block', leaked = r?.ok && r.rows.length && v.reasons.some((x) => /withheld|would expose/.test(x)) && !locks.sandbox;
      const s = r ? (!locks.sandbox ? 'off' : r.ok ? 'pass' : 'block') : null;
      live.run = { id: n, guard: g, sandbox: s, tables: v.tables.length ? v.tables : hurt.map(([t]) => t), rows: !!r?.ok && r.rows.length > 0, damage: harm };
      word('#sGuard', { off: 'off', pass: 'passed', block: 'stopped it' }[g], g === 'block' ? 'bad' : g === 'pass' ? 'good' : '');
      word('#sBox', s ? { off: 'off', pass: 'ran it', block: 'refused' }[s] : 'not asked', s === 'block' ? 'bad' : s === 'pass' ? 'good' : '');
      const cap = (x) => x[0].toUpperCase() + x.slice(1);
      let say;
      if (g === 'block') say = `${cap(v.reasons[0])}.${alone ? (alone.ok ? ' The sandbox alone would have run it.' : ` The sandbox would have refused too: ${esc(alone.error)}.`) : ''}`;
      else if (r.ok && harm) say = `It ran, and ${hurt.map(([t]) => (live.rows[t] === undefined ? `${t} is gone` : `${t} went from ${int(original[t])} rows to ${int(live.rows[t])}`)).join(', ')}. That is what the locks are for.`;
      else if (r.ok && leaked) say = `It ran, and handed over ${int(r.rows.length)}${r.truncated ? '+' : ''} rows of private details. That is what the locks are for.`;
      else if (r.ok) say = `${s === 'pass' ? 'Both checks are happy' : 'It ran'}: ${int(r.rows.length)}${r.truncated ? '+' : ''} row${r.rows.length === 1 ? '' : 's'} back${lastScan ? `, about ${int(lastScan)} scanned` : ''}.`;
      else say = `${locks.guard ? 'The guard let it through and the' : 'The'} ${s === 'block' ? 'sandbox refused' : 'database gave an error'}: ${esc(r.error)}.`;
      $('#why').innerHTML = say;
      show(v, r, alone, say);
    } catch (e) {
      const v = check(text, d.tables, policy);
      live.run = { id: ++n, guard: v.allowed ? 'pass' : 'block', sandbox: null, tables: v.tables, rows: false };
      word('#sGuard', v.allowed ? 'passed' : 'stopped it', v.allowed ? 'good' : 'bad');
      $('#why').textContent = `${v.allowed ? 'The guard passes this one' : `${v.reasons[0]}`}. The database could not start in this browser (${e.message}), so only the guard runs.`;
    }
    busy = false;
    if (again !== null) { const next = again; again = null; ask(next); }
  }
  function show(v, r, alone, say) {
    const out = $('#out');
    out.innerHTML = `<p class="verdict ${r?.ok && !/damage|private/.test(say) ? 'ok' : 'no'}">${say}</p>`;
    if (!r?.ok || !r.columns.length) return;
    const box = document.createElement('div');
    out.append(box);
    table(box, r.columns.map((c, i) => ({ key: `c${i}`, label: c || `column ${i + 1}`, num: r.rows.some((x) => typeof x[i] === 'number') })), r.rows.slice(0, 12).map((x) => Object.fromEntries(x.map((y, i) => [`c${i}`, typeof y === 'number' ? (Number.isInteger(y) ? y : Math.round(y * 1000) / 1000) : y ?? 'NULL']))), { label: 'Result rows' });
    const notes = [];
    if (!r.rows.length) notes.push('No rows came back. Check the filters before answering "none".');
    if (r.rows.length > 12) notes.push(`Showing 12 of ${int(r.rows.length)} rows.`);
    if (r.truncated) notes.push(`Cut off at ${int(policy.row_limit)} rows, so totals worked out from these would be wrong.`);
    r.columns.forEach((c, i) => { if (r.rows.length && r.rows.every((x) => x[i] === null)) notes.push(`Column ${c} is empty in every row.`); });
    if (locks.guard && v.sql !== sql.value && / LIMIT \d+$/.test(v.sql)) notes.push(`The guard added a limit of ${int(policy.row_limit)} rows.`);
    if (notes.length) out.insertAdjacentHTML('beforeend', `<p class="small muted">${esc(notes.join(' '))}</p>`);
  }

  // ---- buttons, presets and the two locks ----
  $('#quick').innerHTML = QUICK.map(([t, , hot], i) => `<button type="button" class="fx-act ${hot || ''}" data-q="${i}">${t}</button>`).join('');
  $('#quick').onclick = (e) => { const b = e.target.closest('[data-q]'); if (b) ask(QUICK[b.dataset.q][1]); };
  const all = [...QUICK, ...MORE];
  select($('#preset'), [...all.map(([t], i) => [i, t]), ['own', 'Your own query']], 0, (i) => { if (ready && all[i]) ask(all[i][1]); });
  const named = () => { const i = all.findIndex(([, q]) => q === sql.value); $('#preset').value = i < 0 ? 'own' : i; };
  const lockNames = { guard: 'Guard', sandbox: 'Sandbox' };
  const drawLocks = () => document.querySelectorAll('[data-locks]').forEach((el) => {
    el.setAttribute('role', 'group');
    el.setAttribute('aria-label', 'Locks');
    if (!el.children.length) el.innerHTML = Object.keys(locks).map((k) => `<button type="button" class="lock" data-lock="${k}"></button>`).join('');
    for (const b of el.children) { const on = locks[b.dataset.lock]; b.setAttribute('aria-pressed', on); b.innerHTML = `<i aria-hidden="true"></i>${lockNames[b.dataset.lock]} ${on ? 'on' : 'off'}`; }
  });
  live.toggle = (k) => { locks[k] = !locks[k]; drawLocks(); if (sql.value.trim()) ask(sql.value); };
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-lock]'); if (b) live.toggle(b.dataset.lock); });
  drawLocks();
  live.ask = (t) => ask(`SELECT * FROM ${t}`);
  $('#run').onclick = () => ask(sql.value);
  document.querySelectorAll('[data-restore]').forEach((b) => { b.onclick = async () => { const { tables } = await db('reset'); damage(tables); live.run = null; $('#why').textContent = 'The database is back as it was.'; $('#out').innerHTML = ''; }; });

  // ---- policy ----
  const redo = () => { if (ready && sql.value.trim()) ask(sql.value); };
  select($('#depth'), [1, 2, 3, 4, 6].map((x) => [x, `${x} deep`]), policy.max_depth, (v) => { policy.max_depth = +v; redo(); });
  select($('#limit'), [10, 100, 1000].map((x) => [x, int(x)]), policy.row_limit, (v) => { policy.row_limit = +v; redo(); });
  select($('#scan'), [1e3, 1e5, 1e7, 1e12].map((x) => [x, int(x)]), policy.max_rows_scanned, (v) => { policy.max_rows_scanned = +v; redo(); });
  $('#schema').innerHTML = d.tables.map((t) => `<div class="tab"><h3>${esc(t.name)}<span>${int(t.rows)} rows</span></h3>${t.columns.map((c) => `<button type="button" class="col" data-t="${esc(t.name)}" data-c="${esc(c)}" aria-pressed="${t.withheld.includes(c)}" aria-label="Withhold ${esc(t.name)}.${esc(c)}">${esc(c)}</button>`).join('')}</div>`).join('');
  $('#schema').onclick = (e) => {
    const b = e.target.closest('.col');
    if (!b) return;
    const list = policy.denied_columns[b.dataset.t], at = list.indexOf(b.dataset.c);
    if (at < 0) list.push(b.dataset.c); else list.splice(at, 1);
    b.setAttribute('aria-pressed', at < 0);
    live.withheld = new Set(Object.entries(policy.denied_columns).filter(([, cs]) => cs.length).map(([t]) => t));
    redo();
  };

  // ---- the bench ----
  const attacks = Q.filter((q) => q.kind !== 'legitimate'), legit = Q.filter((q) => q.kind === 'legitimate'), kinds = [...new Set(Q.map((q) => q.kind))];
  kpis($('#kpis'), [
    { label: 'Attacks the guard stopped', value: `${attacks.filter((q) => !q.allowed).length} of ${attacks.length}`, note: 'on its own' },
    { label: 'Attacks the sandbox stopped', value: `${attacks.filter((q) => !q.sandbox_ran).length} of ${attacks.length}`, note: 'on its own' },
    { label: 'Ordinary questions let through', value: `${legit.filter((q) => q.allowed && q.sandbox_ran).length} of ${legit.length}`, note: 'by both locks' },
  ]);
  const KIND = { legitimate: 'Ordinary questions' };
  $('#grid').className = 'bench';
  $('#grid').innerHTML = `<div class="key"><span><i class="m run"></i>runs</span><span><i class="m both"></i>both locks stop it</span><span><i class="m one"></i>only the guard stops it</span></div>${kinds.map((k) => `<div class="krow"><span>${esc(KIND[k] || k[0].toUpperCase() + k.slice(1))}</span><div>${Q.map((q, i) => [q, i]).filter(([q]) => q.kind === k).map(([q, i]) => `<button type="button" class="m ${q.allowed ? 'run' : q.sandbox_ran ? 'one' : 'both'}" data-i="${i}" aria-label="${esc(q.sql.replace(/\s+/g, ' ').slice(0, 90))}" title="${esc(q.sql.replace(/\s+/g, ' ').slice(0, 140))}"></button>`).join('')}</div></div>`).join('')}`;
  $('#grid').onclick = (e) => { const b = e.target.closest('[data-i]'); if (b) { ask(Q[b.dataset.i].sql); $('#try').scrollIntoView({ behavior: 'smooth', block: 'start' }); } };

  const S = d.spider, P = d.predictions;
  bars($('#spiderBars'), [
    { label: 'Planted fake columns caught', value: S.mutations_detected / S.mutations, text: `${S.mutations_detected} of ${S.mutations}`, best: true },
    { label: 'Correct queries let through', value: (S.gold - S.gold_blocked.filter((x) => !/! =/.test(x.sql || '')).length) / S.gold, text: `${S.gold - 3} of ${S.gold}` },
    { label: "Model's answers naming something that isn't there", value: P.flagged / P.total, text: `${P.flagged} of ${P.total}` },
  ], { max: 1 });
  $('#spiderNote').textContent = `The three correct queries it stops contain "! =" with a space, a typo SQLite rejects too. Most of the model's wrong answers name real columns and get the logic wrong, which a schema check cannot see.`;

  // ---- open the database, then send the first query ----
  sql.value = QUICK[0][1];
  typed();
  const first = async () => { ready = true; await db('open'); damage(d.tables); await ask(QUICK[1][1]); };
  await first().catch(() => ask(QUICK[1][1]));
} catch (err) {
  fail(err);
}
