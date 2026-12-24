const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadApp, item, plain, random, web } = require('./load');

const { Parser } = loadApp();
const save = (entries, history = []) => Parser.serialize({ entries, history });
const FIELDS = ['title', 'status', 'priority', 'due', 'reason', 'tags', 'progress', 'body', 'notes', 'archived', 'restorePath'];
const pick = items => items.map(it => ({
  ...Object.fromEntries(FIELDS.map(f => [f, it[f] ?? null])), notes: it.notes || [], children: pick(it.children),
}));

test('J1: random trees survive save and load', async () => {
  const words = ['fix', 'Б, в', '日本語', '🚀', 'a|b', '<b>', '[x]', '- [ ]', '"q"', 'C:\\dir', '#tag', '&amp;', '100%'];
  for (let seed = 1; seed <= 200; seed++) {
    const rnd = random(seed);
    const one = list => list[Math.floor(rnd() * list.length)];
    const text = () => Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => one(words)).join(' ');
    const tree = depth => Array.from({ length: Math.floor(rnd() * 4) + (depth ? 0 : 1) }, () => {
      const status = one(['open', 'in-progress', 'blocked', 'postponed', 'done', 'cancelled']);
      return item(text(), {
        status, priority: one(['P0', 'P1', 'P2', 'P3']),
        due: rnd() < 0.3 ? '2026-12-31' : null,
        reason: rnd() < 0.3 ? text() : null,
        tags: rnd() < 0.3 ? ['a', 'б'] : [],
        progress: status === 'done' ? 100 : Math.floor(rnd() * 5) * 25,
        body: rnd() < 0.4 ? one([text(), `\n${text()}`, `${text()}\n\n> ${text()}\n`, '  indented\n- [ ] not an item']) : null,
        notes: rnd() < 0.3 ? [1, 2, 3].slice(Math.floor(rnd() * 3)).map(n => ({ at: `2026-12-2${n}T10:00:00Z`, text: one([text(), '', `${text()}\n\n> ${text()}\n>> x\n`, '**2026-12-24T10:00:00Z**', '\\**2026-12-24T10:00:00Z**\n- [ ] not an item', '  indented']) })) : [],
        children: depth < 3 ? tree(depth + 1) : [],
      });
    });
    const entries = tree(0);
    const parsed = await Parser.parse(await save(entries));
    assert.deepEqual(plain(pick(parsed.entries)), plain(pick(entries)), `seed ${seed}`);
    assert.equal(parsed.checksumOk, true, `checksum, seed ${seed}`);
  }
});

test('J1: commas in the reason are kept, and old files still load', async () => {
  const md = await save([item('T', { status: 'blocked', reason: 'a, b, tags: c' })]);
  const [it] = (await Parser.parse(md)).entries;
  assert.equal(it.reason, 'a, b, tags: c');
  assert.deepEqual(plain(it.tags), []);
  const [old] = (await Parser.parse('- [!] [P1] T *(reason: waiting, tags: x y)*')).entries;
  assert.equal(old.reason, 'waiting');
  assert.deepEqual(plain(old.tags), ['x', 'y']);
});

test('J2: line endings and a byte order mark do not matter', async () => {
  const lf = await save([item('A', { body: 'one\ntwo', children: [item('B')] })]);
  const want = await Parser.parse(lf);
  const variants = {
    CRLF: lf.replace(/\n/g, '\r\n'), CR: lf.replace(/\n/g, '\r'), BOM: '\uFEFF' + lf,
    mixed: lf.split('\n').map((l, i) => l + (i % 2 ? '\r\n' : '\n')).join(''),
  };
  for (const [name, text] of Object.entries(variants)) {
    const got = await Parser.parse(text);
    assert.deepEqual(plain(got.entries), plain(want.entries), name);
    if (name !== 'mixed') assert.equal(got.checksumOk, true, name);
  }
});

test('the sample backlog keeps its content', async () => {
  const text = fs.readFileSync(path.join(web, '../testdata/backlog.md'), 'utf8');
  const first = await Parser.parse(text);
  assert.ok(first.entries.length > 0);
  const again = await Parser.parse(await save(first.entries, first.history));
  assert.deepEqual(plain(again.entries), plain(first.entries));
  assert.deepEqual(plain(again.history), plain(first.history));
});

test('F2: notes look as designed, and only a time starts them', async () => {
  const md = await save([item('T', { body: 'Details', notes: [{ at: '2026-12-24T17:50:03Z', text: 'one\n\ntwo' }] })]);
  assert.ok(md.includes('  > Details\n  >> **2026-12-24T17:50:03Z**\n  >> one\n  >> \n  >> two\n'));
  const parse = async text => (await Parser.parse(text)).entries[0];
  const old = await parse('- [ ] T\n  > a\n  >> b\n  >c');
  assert.deepEqual([old.body, plain(old.notes)], ['a\n> b\nc', []], 'files without notes read as before');
  const trimmed = await parse('- [ ] T\n  >> **2026-12-24T17:50:03Z**\n  >>\n  >> x');
  assert.deepEqual(plain(trimmed.notes), [{ at: '2026-12-24T17:50:03Z', text: '\nx' }], 'an editor removed the space');
  const bad = await save([item('T', { notes: [{ at: 'x\n- [ ] evil', text: 'x' }, null, { at: '2026-12-24T17:50:03Z' }] }), item('U', { notes: 5 })]);
  assert.deepEqual(plain((await Parser.parse(bad)).entries.map(e => [e.title, e.notes])), [['T', []], ['U', []]]);
});

test('F2: a note gets a time of its own, and search finds it', () => {
  const { withNote, searchText } = loadApp();
  const now = Date.parse('2026-12-24T10:00:00.700Z');
  const notes = withNote(withNote(withNote(null, ' a\r\nb ', now), '  ', now), 'c', now);
  assert.deepEqual(plain(notes), [{ at: '2026-12-24T10:00:00Z', text: 'a\nb' }, { at: '2026-12-24T10:00:01Z', text: 'c' }]);
  assert.ok(searchText(item('T', { notes: [{ at: notes[0].at, text: 'Найдено' }] })).includes('найдено'));
});
