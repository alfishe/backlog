const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { loadApp, web } = require('./load');

test('every dialog button has a type', () => {
  // Without one it is a submit button, and Enter in a text field presses the first of
  // those. That used to be the close button, so the new item was lost.
  const source = fs.readFileSync(path.join(web, 'dialogs.jsx'), 'utf8');
  const buttons = source.split('<button').slice(1).map(b => b.slice(0, 200));
  assert.ok(buttons.length > 5);
  assert.deepEqual(buttons.filter(b => !/^[^>]*?\stype="(button|submit)"/.test(b)), []);
});

test('E7: text from an item cannot add attributes to a link or an image', () => {
  const { MarkdownUtils } = loadApp();
  const html = MarkdownUtils.toHtml('[x](a" onclick="y) ![p" onerror="y](z" onerror="y) say "hi"');
  assert.deepEqual([...html.matchAll(/<(\w+)([^>]*)>/g)].map(([, tag, rest]) =>
    [tag, ...[...rest.matchAll(/\s([\w-]+)="[^"]*"/g)].map(a => a[1])].join(' ')).filter(x => /^(a|img) /.test(x)),
    ['a href target rel', 'img src alt class']);
});

test('E5: only web and mail links are followed', () => {
  const { externalUrl } = loadApp();
  assert.equal(externalUrl(' example.com '), 'https://example.com/');
  assert.equal(externalUrl('localhost:8080/a?b#c'), 'https://localhost:8080/a?b#c');
  assert.equal(externalUrl('http://a.b/x_(y)'), 'http://a.b/x_%28y%29');
  assert.equal(externalUrl('mailto:a@b.c'), 'mailto:a@b.c');
  for (const bad of ['', null, 'javascript:alert(1)', 'JAVASCRIPT:x', 'file:///etc/passwd', 'data:text/html,x', '//host/x', '\\\\host\\x', 'http://']) {
    assert.equal(externalUrl(bad), null, String(bad));
  }
});
