const { test } = require('node:test');
const assert = require('node:assert/strict');

test(
  'the independent MJML graph renders and minifies HTML with its real CSS/SVG tooling',
  { timeout: 60000 },
  async () => {
    const render = require('mjml');
    const source = `
    <mjml>
      <mj-head><mj-style>.compatibility { color: #ff0000; }</mj-style></mj-head>
      <mj-body><mj-section><mj-column>
        <mj-text css-class="compatibility">Controlled template fixture</mj-text>
        <mj-raw><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" /></svg></mj-raw>
      </mj-column></mj-section></mj-body>
    </mjml>`;
    const result = await render(source, { minify: true });
    assert.deepEqual(result.errors, []);
    assert.match(result.html, /Controlled template fixture/);
    assert.match(result.html, /compatibility/);
    assert.match(result.html, /<svg\b/);
    assert.match(result.html, /<html\b/);
  },
);
