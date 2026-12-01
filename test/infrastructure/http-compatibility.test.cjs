// @ts-check
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const fastify = require('fastify');
const staticFiles = require('@fastify/static');

/** @param {import('node:test').TestContext} t */
async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'backend-static-compat-'));
  const root = path.join(directory, 'public');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public.txt'), 'public fixture');
  fs.writeFileSync(path.join(root, '.git', 'private-name.txt'), 'hidden fixture');
  fs.writeFileSync(path.join(directory, 'private.txt'), 'outside-root fixture');
  const app = fastify();
  t.after(async () => {
    await app.close();
    assert.equal(path.dirname(directory), fs.realpathSync(os.tmpdir()));
    assert(path.basename(directory).startsWith('backend-static-compat-'));
    assert(fs.lstatSync(directory).isDirectory() && !fs.lstatSync(directory).isSymbolicLink());
    fs.rmSync(directory, { recursive: true });
  });
  await app.register(staticFiles, { root, prefix: '/assets/', dotfiles: 'deny', list: true });
  return app;
}

test('static serving preserves public files and refuses traversal outside its root', async (t) => {
  const app = await fixture(t);
  const publicFile = await app.inject({ method: 'GET', url: '/assets/public.txt' });
  assert.equal(publicFile.statusCode, 200);
  assert.equal(publicFile.body, 'public fixture');
  for (const url of [
    '/assets/../private.txt',
    '/assets/%2e%2e/private.txt',
    '/assets/%252e%252e%2fprivate.txt',
    '/assets/folder/%2e%2e/%2e%2e/private.txt',
  ]) {
    const response = await app.inject({ method: 'GET', url });
    assert([400, 403, 404].includes(response.statusCode), 'Unexpected traversal response: ' + response.statusCode);
    assert(!response.body.includes('outside-root fixture'));
  }
});

test('denied dot-directories do not disclose names when directory listing is enabled', async (t) => {
  const app = await fixture(t);
  for (const url of ['/assets/.git/', '/assets/%2egit/']) {
    const response = await app.inject({ method: 'GET', url });
    assert([403, 404].includes(response.statusCode), 'Unexpected dot-directory response: ' + response.statusCode);
    assert(!response.body.includes('private-name.txt'));
  }
});
