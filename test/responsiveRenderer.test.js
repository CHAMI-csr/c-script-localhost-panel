'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

test('Active Services has a persistent compact-window scrollbar', () => {
  assert.match(renderer, /\.dash-services-list\{[^}]*max-height:[^}]*overflow-y:auto[^}]*scrollbar-gutter:stable/);
  assert.match(renderer, /@media\(max-height:820px\)/);
  assert.match(renderer, /\.dash-services-list\{max-height:220px;overflow-y:scroll/);
  assert.match(renderer, /dash-services-list::\-webkit-scrollbar-thumb/);
});

test('SQL completion popup preserves the active typing line and adapts to available space', () => {
  assert.match(renderer, /const caretTop = Math\.max\(0,/);
  assert.match(renderer, /const caretBottom = Math\.min\(stage\.clientHeight, caretTop \+ lineHeight\)/);
  assert.match(renderer, /const belowSpace = Math\.max\(0, stage\.clientHeight - caretBottom - edge\)/);
  assert.match(renderer, /const aboveSpace = Math\.max\(0, caretTop - edge\)/);
  assert.match(renderer, /popup\.style\.maxHeight = `\$\{popupHeight\}px`/);
  assert.match(renderer, /popup\.dataset\.placement = placeBelow \? 'below' : 'above'/);
  assert.match(renderer, /if \(popup\?\.classList\.contains\('open'\)\) positionSqlCompletions\(editor, popup\)/);
});

test('compact responsive rules cover navigation, panels, grids, tables, modals, and consoles', () => {
  assert.match(main, /minWidth: 820/);
  assert.match(main, /minHeight: 560/);
  assert.match(renderer, /@media\(max-width:1100px\)/);
  assert.match(renderer, /@media\(max-width:900px\)/);
  assert.match(renderer, /@media\(max-width:700px\)/);
  assert.match(renderer, /\.modal\{max-width:calc\(100vw - 24px\);max-height:calc\(100vh - 20px\)\}/);
  assert.match(renderer, /\.sidebar\{width:56px\}/);
  assert.match(renderer, /\.dash-stats-grid\{grid-template-columns:1fr\}/);
  assert.match(renderer, /\.ports-table\{min-width:720px\}/);
  assert.match(renderer, /\.node-component-grid\{grid-template-columns:1fr\}/);
});
