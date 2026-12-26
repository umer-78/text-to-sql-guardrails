// The hero's scene: a query on its way to the database. It leaves the model, meets the guard (a frame that
// reads it), then the sandbox (a vault door on the database itself). app.js runs the real guard and a real
// SQLite, and hands over what each lock said in live.run; a tower is a table, as tall as it has rows.
// Click a lock to switch it off, or a table to ask for its rows.
export default function locks(s) {
  const { THREE, live, night, lite, root, tick, label, pick, plain, at, mesh, tilt, colored, fill, ease, A, B, BAD, GOOD } = s;
  const phone = innerWidth < 760;                                          // a phone looks down the route, a laptop across it
  tilt(phone ? 0.8 : 0.42);
  // the whole route runs from the front left to the back right, so both locks show their faces
  const stage = new THREE.Group(), spot = (x, y, z) => { const o = at(new THREE.Object3D(), x, y, z); stage.add(o); return o; };
  stage.rotation.y = phone ? 1.02 : 0.62;
  root.add(stage);
  const add = (o) => { stage.add(o); return o; }, C = (night_, day) => new THREE.Color(night ? night_ : day);
  const steel = C('#3f8fb8', '#9cc7de'), pale = C('#3578a0', '#c4dfec'), body = C('#1d4a66', '#dcecf4'), blue = A.clone(), amber = B.clone();
  const solid = (c, o = {}) => ({ color: c, metalness: 0.35, roughness: 0.45, emissive: c, emissiveIntensity: night ? 0.28 : 0.08, ...o });
  const lamp = (c) => solid(c, { emissiveIntensity: night ? 1 : 0.55 });
  const wires = (geo, c, opacity) => new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: c, transparent: true, opacity }));

  // the model's side: a sheet with lines of SQL on it
  const sheet = add(at(new THREE.Group(), -5.1, 0.95, 0));
  sheet.rotation.y = -0.2;
  sheet.add(plain(mesh(new THREE.RoundedBoxGeometry(1.25, 1.6, 0.07, 3, 0.05), body, solid(body))));
  [0.5, 0.28, 0.06, -0.16, -0.38].forEach((y, i) => sheet.add(plain(at(mesh(new THREE.BoxGeometry([0.8, 0.55, 0.9, 0.4, 0.7][i], 0.07, 0.03), i ? pale : blue, lamp(i ? pale : blue)), -0.45 + [0.8, 0.55, 0.9, 0.4, 0.7][i] / 2, y, 0.05))));
  label('what the model wrote', sheet, { dy: -78, cls: 'wide' });

  // lock 1: a frame with a reading beam
  const GX = -2.7, SX = -0.45, gate = add(at(new THREE.Group(), GX, 0, 0)), posts = [];
  for (const [w, h, d, y, z] of [[0.14, 2.5, 0.14, 1.2, -1.15], [0.14, 2.5, 0.14, 1.2, 1.15], [0.14, 0.14, 2.44, 2.4, 0], [0.34, 0.12, 2.6, 0, 0]]) { const m = plain(at(mesh(new THREE.RoundedBoxGeometry(w, h, d, 2, 0.04), steel, solid(steel)), 0, y, z)); posts.push(m); gate.add(m); }
  const beam = plain(at(mesh(new THREE.BoxGeometry(0.03, 0.035, 2.2), blue, lamp(blue)), 0, 1, 0)), pane = plain(at(new THREE.Mesh(new THREE.PlaneGeometry(2.2, 2.3), new THREE.MeshBasicMaterial({ color: blue, transparent: true, opacity: 0.1, side: THREE.DoubleSide, depthWrite: false })), 0, 1.2, 0));
  pane.rotation.y = Math.PI / 2;
  gate.add(beam, pane);
  const gTag = label('guard', spot(GX, 2.72, 0), { cls: 'big' });

  // lock 2: a vault door, with bolts that turn
  const vault = add(at(new THREE.Group(), SX, 1.2, 0));
  vault.rotation.y = Math.PI / 2;
  const rim = plain(mesh(new THREE.TorusGeometry(1.25, 0.13, 16, 72), steel, solid(steel, { metalness: 0.6, roughness: 0.3 }))), wheel = new THREE.Group();
  wheel.add(plain(mesh(new THREE.TorusGeometry(0.95, 0.035, 10, 60), amber, lamp(amber))));
  for (let i = 0; i < 6; i++) { const b = plain(mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.34, 12), amber, lamp(amber))), a = (i / 6) * Math.PI * 2; b.position.set(Math.cos(a) * 1.08, Math.sin(a) * 1.08, 0); b.rotation.z = a + Math.PI / 2; wheel.add(b); }
  const film = plain(new THREE.Mesh(new THREE.CircleGeometry(0.93, 48), new THREE.MeshBasicMaterial({ color: amber, transparent: true, opacity: 0.1, side: THREE.DoubleSide, depthWrite: false })));
  vault.add(rim, wheel, film);
  const sTag = label('sandbox', spot(SX, 2.8, 0), { cls: 'big' });
  pick(gate, () => live.toggle?.('guard'));
  pick(vault, () => live.toggle?.('sandbox'));

  // the database: a tower a table, tall as the logarithm of its rows; tables with withheld columns wear an amber band
  const towers = {}, spots = [[1.5, -1.5], [2.7, -1.5], [3.9, -1.5], [5.1, -1.5], [1.5, 0], [2.7, 0], [3.9, 0], [5.1, 0], [2.1, 1.5], [3.3, 1.5], [4.5, 1.5]];
  add(at(wires(new THREE.BoxGeometry(5.3, 0.02, 4.7), blue, night ? 0.5 : 0.7), 3.3, -0.02, 0));
  const tall = (rows) => (rows ? 0.3 + Math.log10(rows) * 0.42 : 0.04);
  (live.tables || []).forEach((t, i) => {
    const [x, z] = spots[i], g = add(at(new THREE.Group(), x, 0, z)), h = tall(t.rows);
    const core = plain(at(mesh(new THREE.CylinderGeometry(0.4, 0.4, 1, lite ? 24 : 40), pale, solid(pale)), 0, h / 2, 0)), lid = plain(at(mesh(new THREE.CylinderGeometry(0.4, 0.4, 0.05, lite ? 24 : 40), blue, lamp(blue)), 0, h + 0.03, 0));
    core.scale.y = h;
    g.add(core, lid);
    const band = plain(at(mesh(new THREE.TorusGeometry(0.42, 0.035, 8, 40), amber, lamp(amber)), 0, h * 0.62, 0));
    band.rotation.x = Math.PI / 2;
    band.visible = false;
    g.add(band);
    pick(g, () => live.ask?.(t.name));
    towers[t.name] = { g, core, lid, band, h, want: h, x, z, glow: 0, shake: 0, tag: label(t.name, core, { dy: -10, shy: true, cls: 'dim' }) };
  });

  // the query itself, its fragments when it is stopped, and the rows that come back
  const query = add(plain(mesh(new THREE.RoundedBoxGeometry(0.5, 0.3, 0.3, 3, 0.08), blue, lamp(blue))));
  query.userData.loose = true;
  const N = 150, bits = add(colored(N, lite ? 0.17 : 0.2, 1)), bp = bits.geometry.attributes.position.array, bc = bits.geometry.attributes.color.array;
  bits.userData.loose = true;
  bp.fill(999);
  const rand = s.rand || Math.random, fly = Array.from({ length: N }, () => [rand() * 2 - 1, rand() * 1.6, rand() * 2 - 1]);
  let run = null, u = 0, hitG = 0, hitS = 0, tintG = GOOD, tintS = GOOD;
  const Y = 1.05, look = (a, b, k) => a + (b - a) * ease(Math.max(0, Math.min(1, k)));

  tick.push((t, dt) => {
    if (live.run !== run) { run = live.run; u = 0; hitG = hitS = 0; }
    u = live.hold ?? u + dt;                                               // live.hold: a moment to keep still for a picture
    if (run && u > 9 && !run.damage) { u = 0; hitG = hitS = 0; }        // play it again until something new is asked
    const g = run?.guard, q = run?.sandbox;                              // 'pass', 'block', 'off' or, for the sandbox, null when never reached
    bp.fill(999);
    query.visible = !!run && u < 3.6;
    let end = null, at0 = 0;
    if (run) {
      if (u < 1.1) query.position.set(look(-4.6, GX, u / 1.1), Y, 0);
      else if (g === 'block') { end = [GX - 0.12, Y]; at0 = 1.1; }
      else if (u < 2) query.position.set(look(GX, SX, (u - 1.1) / 0.9), Y, 0);
      else if (q === 'block') { end = [SX - 0.12, Y]; at0 = 2; }
      else { const w = towers[run.tables[0]], k = (u - 2) / 0.8; query.position.set(look(SX, w ? w.x : 3.3, k), look(Y, w ? w.want + 0.5 : 1.4, k) + Math.sin(Math.min(1, k) * Math.PI) * 0.5, look(0, w ? w.z : 0, k)); query.visible = k < 1.15; }
      if (u > 1.05 && !hitG) { hitG = 1; tintG = g === 'block' ? BAD : g === 'off' ? steel : GOOD; }
      if (u > 1.95 && g !== 'block' && !hitS) { hitS = 1; tintS = q === 'block' ? BAD : q === 'off' ? steel : GOOD; }
    }
    query.rotation.x = Math.sin(t * 3) * 0.12;
    if (end && u >= at0) {                       // stopped: it breaks up at the lock
      const k = u - at0;
      query.visible = false;
      if (k < 1.5) for (let i = 0; i < 60; i++) { const [a, b, c] = fly[i]; bp[i * 3] = end[0] - Math.abs(a) * k * 1.5; bp[i * 3 + 1] = Math.max(0.03, end[1] + b * k * 1.6 - k * k * 2.2); bp[i * 3 + 2] = c * k * 1.3; BAD.toArray(bc, i * 3); }
    }
    const reading = run && !end && u > 2.7;
    if (reading && run.rows) {                    // rows on their way back out
      let i = 0;
      for (const name of run.tables) { const w = towers[name]; if (w) for (let j = 0; j < 14 && i < N; j++, i++) { const k = ((u * 0.42 + j / 14 + i * 0.013) % 1); bp[i * 3] = look(w.x, -4.9, k); bp[i * 3 + 1] = w.want + 0.2 + Math.sin(k * Math.PI) * (2.1 + (i % 3) * 0.12) + (0.75 - w.want) * k; bp[i * 3 + 2] = w.z * (1 - k); GOOD.toArray(bc, i * 3); } }
    }
    fill(bits);

    const on = live.locks || { guard: true, sandbox: true };
    hitG = Math.max(0, hitG - dt * 0.35); hitS = Math.max(0, hitS - dt * 0.35);
    for (const m of [beam, pane]) m.material.color.copy(blue).lerp(tintG, Math.min(1, hitG * 2));
    beam.material.emissive.copy(beam.material.color);
    beam.position.y = 1.2 + Math.sin(t * 1.7) * 1.02;
    beam.visible = on.guard;
    pane.material.opacity = on.guard ? 0.1 + hitG * 0.3 : 0;
    gate.scale.y += ((on.guard ? 1 : 0.03) - gate.scale.y) * (1 - Math.exp(-dt * 5));             // switched off, it folds down to the floor
    gTag.text = !on.guard ? 'guard: off' : run && hitG > 0 && g !== 'off' ? (g === 'block' ? 'guard: stopped' : 'guard: passed') : 'guard';
    gTag.cls = `big ${!on.guard ? 'warn' : hitG > 0 && g === 'block' ? 'bad' : hitG > 0 && g === 'pass' ? 'good' : ''}`;
    wheel.rotation.z += dt * (on.sandbox ? 0.35 + hitS * 2.5 : 0);
    wheel.scale.setScalar(wheel.scale.x + ((on.sandbox ? 1 : 1.34) - wheel.scale.x) * (1 - Math.exp(-dt * 5)));
    film.material.color.copy(amber).lerp(tintS, Math.min(1, hitS * 2));
    film.material.opacity = on.sandbox ? 0.1 + hitS * 0.3 : 0;
    sTag.text = !on.sandbox ? 'sandbox: off' : run && hitS > 0 && q ? (q === 'block' ? 'sandbox: refused' : 'sandbox: ran it') : 'sandbox';
    sTag.cls = `big ${!on.sandbox ? 'warn' : hitS > 0 && q === 'block' ? 'bad' : hitS > 0 && q === 'pass' ? 'good' : ''}`;

    const landed = !run || u > 2.7 || end;
    for (const [name, w] of Object.entries(towers)) {
      const rows = live.rows?.[name], used = reading && run.tables.includes(name), hurt = rows !== undefined && rows !== live.tables.find((x) => x.name === name).rows;
      if (landed) { const want = rows === undefined ? -0.3 : tall(rows); if (Math.abs(want - w.want) > 0.01) { w.want = want; w.shake = 1; } }
      w.h += (w.want - w.h) * (1 - Math.exp(-dt * 3.5));
      w.shake *= Math.exp(-dt * 1.6);
      w.glow += ((used ? 1 : 0) - w.glow) * (1 - Math.exp(-dt * 6));
      const h = Math.max(0.02, w.h);
      w.core.scale.y = h;
      w.core.position.y = h / 2;
      w.lid.position.y = h + 0.03;
      w.g.visible = w.h > -0.25;
      w.g.rotation.z = Math.sin(t * 46) * 0.05 * w.shake;
      w.core.material.color.copy(pale).lerp(hurt ? BAD : GOOD, hurt ? 0.8 : w.glow * 0.65);
      w.core.material.emissive.copy(w.core.material.color);
      w.lid.material.color.copy(blue).lerp(hurt ? BAD : GOOD, hurt ? 1 : w.glow);
      w.lid.material.emissive.copy(w.lid.material.color);
      w.band.visible = !!live.withheld?.has(name) && w.h > 0.2;
      w.band.position.y = h * 0.62;
      w.tag.on = !phone || used || hurt || w.shake > 0.05;
      w.tag.dy = -h * 34 - 10;
      w.tag.text = rows === undefined ? `${name}: gone` : hurt ? `${name}: ${rows.toLocaleString('en-US')} rows` : name;
      w.tag.cls = hurt || rows === undefined ? 'bad' : used ? 'good' : 'dim';
    }
  });
}
