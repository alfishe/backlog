const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { web } = require('./load');

test('every dialog button has a type', () => {
  // Without one it is a submit button, and Enter in a text field presses the first of
  // those. That used to be the close button, so the new item was lost.
  const source = fs.readFileSync(path.join(web, 'dialogs.jsx'), 'utf8');
  const buttons = source.split('<button').slice(1).map(b => b.slice(0, 200));
  assert.ok(buttons.length > 5);
  assert.deepEqual(buttons.filter(b => !/^[^>]*?\stype="(button|submit)"/.test(b)), []);
});
