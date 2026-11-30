// @ts-check
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
/** @typedef {{tempDir:string,runId:string,docker:(args:string[],timeout?:number)=>Promise<string>}} Context */

/**
 * Exercise Docker's actual ignore processing using a scratch COPY/local export.
 * No image tag or runtime container is created.
 * @param {Context} context
 */
async function verifyBuildContext(context) {
  assert(/^m0-[a-f0-9]{20}$/.test(context.runId), 'Expected a disposable runner ID');
  const temporary = path.resolve(context.tempDir);
  assert.equal(path.dirname(temporary), path.resolve(os.tmpdir()), 'Probe output must belong to the OS temp directory');
  assert(path.basename(temporary).startsWith(context.runId + '-'), 'Probe output must belong to this run');
  assert(lstatSync(temporary).isDirectory() && !lstatSync(temporary).isSymbolicLink());

  const nonce = randomBytes(24).toString('hex');
  const marker = context.runId + ':' + nonce;
  const privateName = 'm0-private-' + context.runId + '-' + nonce.slice(0, 12);
  const privateFolder = path.join(ROOT, privateName);
  const probes = [
    { name: '.env.m0-' + context.runId, body: 'M0_CONTEXT_SECRET=' + marker + '\n' },
    { name: 'config.m0-' + context.runId + '.yaml', body: 'private: ' + marker + '\n' },
  ];
  /** @type {Array<{file:string,body:string}>} */
  const createdFiles = [];
  let privateCreated = false;
  const privateFiles = { 'ownership.txt': marker, 'personal.json': JSON.stringify({ private: marker }) };

  try {
    for (const probe of probes) {
      const file = path.resolve(ROOT, probe.name);
      assert.equal(path.dirname(file), ROOT);
      writeFileSync(file, probe.body, { flag: 'wx', mode: 0o600 });
      createdFiles.push({ file, body: probe.body });
    }
    mkdirSync(privateFolder, { mode: 0o700 });
    privateCreated = true;
    for (const [name, body] of Object.entries(privateFiles)) {
      writeFileSync(path.join(privateFolder, name), body, { flag: 'wx', mode: 0o600 });
    }
    const dockerfile = path.join(temporary, 'context-probe-' + nonce + '.Dockerfile');
    const output = path.join(temporary, 'context-export-' + nonce);
    writeFileSync(dockerfile, 'FROM scratch\nCOPY . /\n', { flag: 'wx', mode: 0o600 });
    mkdirSync(output, { mode: 0o700 });
    await context.docker(['build', '--file', dockerfile, '--output', 'type=local,dest=' + output, ROOT], 120_000);

    for (const forbidden of [
      ...probes.map((probe) => probe.name),
      privateName,
      '.git',
      'node_modules',
      'dist',
      'coverage',
      'test',
      'scripts',
      'README.md',
      'AGENTS.md',
      'apps/backend/src/bootstrap.spec.ts',
    ]) {
      assert(!existsSync(path.join(output, forbidden)), 'Forbidden Docker context input: ' + forbidden);
    }
    for (const required of [
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.json',
      'nest-cli.json',
      'apps/backend/tsconfig.app.json',
      'apps/auth-service/tsconfig.app.json',
      'apps/backend/src/main.ts',
      'apps/auth-service/src/main.ts',
      'apps/backend/scripts/migrate.cjs',
      'apps/backend/src/i18n/en/validation.json',
      'apps/backend/src/options/templates/welcome.hbs',
      'apps/backend/src/utils/pino-gelf.mts',
      'apps/backend/src/utils/pino-pretty.cts',
      'libs/contracts/auth/auth.proto',
      'libs/database/users.schema.ts',
      'drizzle/migrations/0000_initial.sql',
      'drizzle/migrations/meta/_journal.json',
      'docker/backend.Dockerfile',
      'docker/auth-service.Dockerfile',
      'docker/.env.example',
      'config.yaml.example',
      'config.production.yaml.example',
      'config.test.yaml.example',
    ]) {
      assert(lstatSync(path.join(output, required)).isFile(), 'Required Docker context input missing: ' + required);
    }
    console.log('Docker context probe PASS: private sentinels excluded; required build inputs and examples preserved.');
  } finally {
    // Exact parent, name, regular-file and nonce checks precede every deletion.
    if (privateCreated) {
      assert.equal(path.dirname(path.resolve(privateFolder)), ROOT);
      assert.equal(path.basename(privateFolder), privateName);
      assert(lstatSync(privateFolder).isDirectory() && !lstatSync(privateFolder).isSymbolicLink());
      assert.deepEqual(readdirSync(privateFolder).sort(), Object.keys(privateFiles).sort());
      for (const [name, body] of Object.entries(privateFiles)) {
        const file = path.join(privateFolder, name);
        assert(lstatSync(file).isFile() && !lstatSync(file).isSymbolicLink());
        assert.equal(readFileSync(file, 'utf8'), body, 'Refusing to remove a modified context sentinel');
      }
      for (const name of Object.keys(privateFiles)) unlinkSync(path.join(privateFolder, name));
      rmdirSync(privateFolder);
    }
    for (const probe of createdFiles) {
      assert.equal(path.dirname(path.resolve(probe.file)), ROOT);
      assert(probes.some((expected) => path.basename(probe.file) === expected.name && probe.body === expected.body));
      assert(lstatSync(probe.file).isFile() && !lstatSync(probe.file).isSymbolicLink());
      assert.equal(readFileSync(probe.file, 'utf8'), probe.body, 'Refusing to remove a modified context sentinel');
      unlinkSync(probe.file);
    }
  }
}

module.exports = { verifyBuildContext };
