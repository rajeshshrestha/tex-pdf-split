'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const manifest = require('../package.json');

function luminance(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  const linear = hex.slice(1).match(/../g).map(channel => {
    const value = parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function checkContrast(foreground, background, minimum, label) {
  const a = luminance(foreground), b = luminance(background);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  assert.ok(ratio >= minimum, label + ' contrast is ' + ratio.toFixed(2));
}

for (const [kind, variant] of [['hc-light', 'Light'], ['hc-black', 'Dark']]) {
  test('TeXLeaf High Contrast ' + variant + ' keeps syntax and focus visible', () => {
    const entry = manifest.contributes.themes.find(t => t.uiTheme === kind && t.label === 'TeXLeaf High Contrast ' + variant);
    assert.ok(entry);
    const theme = require('../' + entry.path);
    const c = theme.colors;
    assert.equal(theme.name, entry.label);
    const text = [c['editor.foreground'], ...theme.tokenColors.map(t => t.settings.foreground),
      c['editorError.foreground'], c['editorWarning.foreground'], c['editorInfo.foreground']];
    for (const bg of ['editor.background', 'editor.lineHighlightBackground', 'editor.inactiveSelectionBackground']) {
      for (const fg of text) checkContrast(fg, c[bg], 7, bg);
    }
    for (const [fg, bg] of [
      ['editor.selectionForeground', 'editor.selectionBackground'], ['list.activeSelectionForeground', 'list.activeSelectionBackground'],
      ['sideBar.foreground', 'sideBar.background'], ['button.foreground', 'button.background'], ['button.foreground', 'button.hoverBackground']
    ]) checkContrast(c[fg], c[bg], 7, fg);
    for (const key of ['focusBorder', 'contrastBorder', 'editor.lineHighlightBorder', 'editor.findMatchBorder', 'editorCursor.foreground']) {
      checkContrast(c[key], c['editor.background'], 3, key);
    }
    assert.ok(theme.tokenColors.some(r => r.scope.includes('entity.name.section.latex') && r.settings.fontStyle === 'bold'));
    assert.ok(theme.tokenColors.some(r => r.scope.includes('constant.other.reference') && r.settings.fontStyle === 'underline'));
  });
}
