const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const handlebars = require('handlebars').create();

const fixtures = [
  ['welcome', { userName: '<sample>', appName: 'Fixture', loginUrl: 'https://example.test', year: 2026 }],
  ['notification', { title: 'Fixture', content: '<sample>' }],
  ['notification', { title: 'Fixture', message: '<sample>' }],
  ['reset-password', { resetUrl: 'https://example.test/<sample>', expiryMinutes: 60 }],
  ['magic-link-login', { loginUrl: 'https://example.test/<sample>', expiryMinutes: 10 }],
];

test('the shipped mail templates produce escaped HTML using Handlebars alone', () => {
  for (const [name, variables] of fixtures) {
    const file = resolve(__dirname, '../../apps/backend/src/options/templates', `${name}.hbs`);
    const render = handlebars.compile(readFileSync(file, 'utf8'), { strict: true, knownHelpersOnly: true });
    const html = render(variables);
    assert.match(html, /<html\b/i);
    assert.match(html, /&lt;sample&gt;/);
  }
});
