// Generates large backlogs. The same options always give the same data.
const { item, random } = require('./load');

const WORDS = `fix review plan write call paint order test clean ship report budget garden server invoice
  отчёт купить проверить встреча ремонт письмо 見積 確認 café naïve urgent weekly draft final`.split(/\s+/);
const STATUS = ['open', 'open', 'open', 'in-progress', 'blocked', 'postponed', 'done', 'done', 'cancelled'];

// shape: 'nested' (3 levels), 'flat' (one level), 'text' (nested, with long details)
function generate({ items: total, shape = 'nested', seed = 1, history = total }) {
  const next = random(seed);
  const pick = list => list[Math.floor(next() * list.length)];
  const words = n => Array.from({ length: n }, () => pick(WORDS)).join(' ');
  let made = 0;
  const make = () => {
    const status = pick(STATUS);
    return item(`Task ${++made} ${words(2 + Math.floor(next() * 5))}`, {
      status, priority: pick(['P0', 'P1', 'P1', 'P2', 'P2', 'P3']),
      progress: status === 'done' ? 100 : pick([0, 0, 25, 50]),
      reason: status === 'blocked' ? words(3) : null,
      due: next() < 0.2 ? new Date(Date.UTC(2026, 0, 1 + Math.floor(next() * 700))).toISOString().slice(0, 10) : null,
      tags: next() < 0.4 ? [...new Set([`tag${Math.floor(next() * 60)}`, pick(WORDS)])] : [],
      body: shape === 'text' ? Array.from({ length: 12 }, () => words(14)).join('\n') : next() < 0.3 ? words(20) : null,
    });
  };
  const entries = [];
  while (made < total) {
    const top = make();
    entries.push(top);
    if (shape === 'flat') continue;
    for (let i = Math.floor(next() * 12); i > 0 && made < total; i--) {
      const child = make();
      top.children.push(child);
      for (let k = Math.floor(next() * 12); k > 0 && made < total; k--) child.children.push(make());
    }
  }
  const rows = Array.from({ length: history }, (_, i) => ({
    timestamp: new Date(Date.UTC(2026, 11, 1) - i * 600000).toISOString(),
    itemId: `i-${i % total}`, action: 'status_changed', details: 'open → done',
  }));
  return { entries, history: rows };
}

module.exports = { generate };
