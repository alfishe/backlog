#!/usr/bin/env node
/**
 * bundle.js — Flatten an HTML app and all its local deps into a single
 * self-contained .html artifact, ready to open offline.
 *
 * What it does:
 *   - Inlines every local <script src>, <link rel="stylesheet" href> and PNG icon.
 *   - Pre-compiles JSX (type="text/babel") to plain JS using @babel/core,
 *     then removes the Babel CDN <script> tag — it's no longer needed.
 *   - Replaces React/ReactDOM dev CDN builds with the production builds from
 *     node_modules, so the build needs no network and versions are locked.
 *   - Stops with an error if any part is missing.
 *   - Skips anything inside HTML comments — commented-out blocks stay inert.
 *   - Leaves other remote URLs (fonts, etc.) untouched.
 *
 * Usage:
 *   node bundle.js [--desktop] <input.html> [output.html]
 *
 *   --desktop  Leave out web fonts: the desktop app loads nothing from the network.
 *
 * Example:
 *   node bundle.js index.html ../webapp/index-style-v2.html
 *
 * Requirements:
 *   Node 18+. Run `npm ci` once.
 */

const fs   = require('fs');
const path = require('path');

const babel            = require('@babel/core');
const babelPresetReact = require('@babel/preset-react');

// ---- CDN substitution table -------------------------------------------------
// key: substring present in the CDN src URL
// value: file in node_modules to inline, or null to remove the tag entirely
const CDN_SWAP = [
  { match: 'unpkg.com/react-dom@',       prod: 'react-dom/umd/react-dom.production.min.js' },
  { match: 'unpkg.com/react@',           prod: 'react/umd/react.production.min.js' },
  { match: 'unpkg.com/@babel/standalone', prod: null },  // removed — we pre-compile
];
// react-dom must come before react in the list so substring matching works correctly
// (react-dom URL also contains "react@")

// ---- Helpers -----------------------------------------------------------------
const desktop    = process.argv.includes('--desktop');
const args       = process.argv.slice(2).filter(a => !a.startsWith('--'));

if (args.length < 1) {
  console.error('Usage: node bundle.js <input.html> [output.html]');
  process.exit(1);
}

const inputPath  = args[0];
const inputDir   = path.dirname(path.resolve(inputPath));
const inputBase  = path.basename(inputPath, '.html');
const outputPath = args[1] || path.join(inputDir, `${inputBase} (single file).html`);

function isRemote(url) { return /^(https?:)?\/\//i.test(url) || url.startsWith('data:'); }

// Git can check out files with CRLF on Windows.
function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function readLocal(ref) {
  return readText(path.resolve(inputDir, ref));
}

// Returns [start, end] pairs for every <!-- ... --> span in html.
function commentSpans(html) {
  const spans = [];
  const re = /<!--[\s\S]*?-->/g;
  let m;
  while ((m = re.exec(html)) !== null) spans.push([m.index, m.index + m[0].length]);
  return spans;
}

function insideComment(pos, spans) {
  return spans.some(([s, e]) => pos >= s && pos < e);
}

// Escape </script inside a <script> block so the browser doesn't close it early.
function escForScript(src) { return src.replace(/<\/script/gi, '<\\/script'); }
function escForStyle(src)  { return src.replace(/<\/style/gi,  '<\\/style');  }

// Pre-compile JSX → JS.
function compileJSX(src, filename) {
  return babel.transformSync(src, {
    presets: [babelPresetReact],
    filename,
    sourceMaps: false,
    compact: false,
  }).code;
}

// ---- Inline local stylesheets -----------------------------------------------
function inlineStylesheets(html) {
  const comments = commentSpans(html);
  const re = /<link\b([^>]*?)\brel\s*=\s*["']stylesheet["']([^>]*?)>/gi;
  const matches = [...html.matchAll(re)];
  let out = '', cursor = 0;
  for (const m of matches) {
    if (insideComment(m.index, comments)) {
      out += html.slice(cursor, m.index + m[0].length);
      cursor = m.index + m[0].length;
      continue;
    }
    out += html.slice(cursor, m.index);
    const hrefM = (m[1] + ' ' + m[2]).match(/\bhref\s*=\s*["']([^"']+)["']/i);
    const href  = hrefM?.[1];
    const body  = href && !isRemote(href) ? readLocal(href) : null;
    if (body) { console.log(`  ✓ stylesheet ${href}`); out += `<style>\n${escForStyle(body)}\n</style>`; }
    else        out += m[0];
    cursor = m.index + m[0].length;
  }
  return out + html.slice(cursor);
}

// ---- Inline the page icon ----------------------------------------------------
function inlineIcon(html) {
  return html.replace(/(<link\b[^>]*\brel="icon"[^>]*\bhref=")([^":]+\.png)"/i, (_, start, href) => {
    console.log(`  ✓ icon ${href}`);
    return `${start}data:image/png;base64,${fs.readFileSync(path.resolve(inputDir, href), 'base64')}"`;
  });
}

// ---- Inline / swap / remove <script src="..."> tags -------------------------
function inlineScripts(html) {
  const comments = commentSpans(html);
  const re = /<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi;
  const matches = [...html.matchAll(re)];
  let out = '', cursor = 0;

  for (const m of matches) {
    // Keep everything inside HTML comments verbatim.
    if (insideComment(m.index, comments)) {
      out += html.slice(cursor, m.index + m[0].length);
      cursor = m.index + m[0].length;
      continue;
    }

    out += html.slice(cursor, m.index);
    const [full, attrsBefore, src, attrsAfter] = m;
    const allAttrs = (attrsBefore + ' ' + attrsAfter).trim();
    const isBabel  = /type\s*=\s*["']text\/babel["']/i.test(allAttrs);

    if (isRemote(src)) {
      // Look for a CDN substitution rule.
      const rule = CDN_SWAP.find(r => src.includes(r.match));
      if (rule === undefined) {
        out += full; // unknown CDN — keep as-is
      } else if (rule.prod === null) {
        console.log(`  ✗ removed ${src}`);
        // tag dropped
      } else {
        const body = fs.readFileSync(path.join(__dirname, 'node_modules', rule.prod), 'utf8');
        console.log(`  ✓ inlined ${rule.prod}`);
        out += `<script>\n${escForScript(body)}\n</script>`;
      }
    } else {
      // Local file.
      let body = readLocal(src);
      if (isBabel) body = compileJSX(body, src);
      console.log(`  ✓ script ${src}${isBabel ? ' (JSX→JS)' : ''}`);
      // Strip type="text/babel", integrity, crossorigin — content has changed.
      const attrs = allAttrs
        .replace(/\btype\s*=\s*["']text\/babel["']/gi, '')
        .replace(/\bintegrity\s*=\s*["'][^"']*["']/gi, '')
        .replace(/\bcrossorigin\s*=\s*["'][^"']*["']/gi, '')
        .replace(/\s+/g, ' ').trim();
      out += `<script${attrs ? ' ' + attrs : ''}>\n${escForScript(body)}\n</script>`;
    }
    cursor = m.index + full.length;
  }
  return out + html.slice(cursor);
}

// ---- Compile remaining inline <script type="text/babel">…</script> blocks ---
function compileInlineBabel(html) {
  const comments = commentSpans(html);
  const re = /(<script\b[^>]*\btype\s*=\s*["']text\/babel["'][^>]*>)([\s\S]*?)(<\/script>)/gi;
  return html.replace(re, (full, open, body, close, offset) => {
    if (insideComment(offset, comments)) return full;
    const code = compileJSX(body, 'inline.jsx');
    const attrs = open
      .replace(/^<script\b/i, '')
      .replace(/>$/, '')
      .replace(/\btype\s*=\s*["']text\/babel["']/gi, '')
      .replace(/\s+/g, ' ').trim();
    console.log('  ✓ inline babel block compiled');
    return `<script${attrs ? ' ' + attrs : ''}>\n${escForScript(code)}\n${close}`;
  });
}

// ---- Main -------------------------------------------------------------------
console.log(`Reading ${inputPath}…`);
let html = readText(inputPath);

if (desktop) html = html.replace(/^.*<link\b[^>]*https:\/\/fonts\.[^>]*>.*\n/gm, '');

console.log('\nStylesheets:');
html = inlineStylesheets(html);
html = inlineIcon(html);

console.log('\nScripts:');
html = inlineScripts(html);

console.log('\nInline Babel blocks:');
html = compileInlineBabel(html);

if (desktop && /<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)\s*=\s*["'](?:https?:)?\/\//i.test(
      html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, m => m.slice(0, m.indexOf('>') + 1)))) {
  throw new Error('The desktop page must not load anything from the network');
}

fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
fs.writeFileSync(outputPath, html);
const kb = (fs.statSync(outputPath).size / 1024).toFixed(0);
console.log(`\n✔ wrote ${outputPath} (${kb} KB)`);
