// Load the browser sources into a sandbox, in the order used by index.html.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const babel = require('@babel/core');
const preset = require('@babel/preset-react');

const web = path.join(__dirname, '..');

function loadApp(globals = {}) {
  const noTimer = () => 0; // polling is driven by the tests
  const ctx = {
    console, crypto, structuredClone, URL, TextEncoder, AbortController, setTimeout, clearTimeout,
    setInterval: noTimer, clearInterval: noTimer,
    React: { createContext: () => ({}) }, location: { protocol: 'file:' }, navigator: {},
    ...globals,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const file of ['helpers.jsx', 'storage.jsx', 'agent.jsx']) {
    const src = fs.readFileSync(path.join(web, file), 'utf8');
    vm.runInContext(babel.transformSync(src, { presets: [preset], filename: file }).code, ctx);
  }
  return ctx;
}

const item = (title, props = {}) => ({
  title, status: 'open', priority: 'P1', due: null, reason: null, tags: [],
  progress: 0, body: null, children: [], ...props,
});

// Sandbox objects have their own prototypes, so compare plain copies.
const plain = v => JSON.parse(JSON.stringify(v));

// Small seeded generator, so that a failing random test can be repeated.
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

module.exports = { loadApp, item, plain, random, web };
