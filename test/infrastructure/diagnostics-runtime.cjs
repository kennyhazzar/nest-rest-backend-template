// @ts-check
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const { runDockerSmoke } = require('./docker-smoke.cjs');
const { withPostgres } = require('./readiness.cjs');
const { assertOwnedDatabase, nonceHash } = require('./ownership.cjs');
const { CI_DIRECTORY, validateRecord, verifyArtifactDirectory, safeErrorCode } = require('./diagnostics.cjs');
const ROOT = path.resolve(__dirname, '../..');
const execute = promisify(execFile);
const started = Date.now();

function evidenceDirectory() {
  const parent = fs.realpathSync(process.env.M0_DIAGNOSTICS_EVIDENCE_ROOT ?? os.tmpdir());
  const relative = path.relative(ROOT, parent);
  if (!relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)))
    throw new Error('Evidence must be outside the repository');
  const directory = path.join(
    parent,
    'backend-m0v-fix-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID(),
  );
  // mkdir without recursive/exist-ok refuses a collision; previous evidence is never reused.
  fs.mkdirSync(directory, { mode: 0o700 });
  return directory;
}

/** @type {string | undefined} */
let evidence;

async function main() {
  evidence = evidenceDirectory();
  const deliberateFailure = new Error('Controlled runtime-secret regression failure');
  let token = '';
  let runId = '';
  let guardVerified = false;
  let tokenAbsentFromDatabase = false;
  let expectedFailure = false;
  try {
    await runDockerSmoke({
      beforeRestart: async (context) => {
        runId = context.runId;
        await withPostgres(context.dsn, context.signal, async (client) => {
          // On this SAME connection: Docker labels/proof/config and PostgreSQL nonce marker.
          await assertOwnedDatabase(client, context.dsn, context.proofPath);
          guardVerified = true;
          await client.query('ALTER TABLE password_reset_token ADD CONSTRAINT m0_runtime_secret_probe CHECK (false)');
        });
        const definition = protoLoader.loadSync(path.join(ROOT, 'libs/contracts/auth/auth.proto'), {
          keepCase: false,
          longs: String,
          enums: String,
          defaults: true,
          oneofs: true,
        });
        const service = definition['auth.AuthService'];
        assert(service && 'ForgotPassword' in service, 'ForgotPassword contract is required');
        const method = /** @type {import('@grpc/grpc-js').MethodDefinition<{email:string},unknown>} */ (
          service.ForgotPassword
        );
        const auth = context.containers['auth-service'];
        const client = new grpc.Client('127.0.0.1:' + auth.ports['50051'], grpc.credentials.createInsecure());
        let rpcFailed = false;
        try {
          await new Promise((resolve, reject) =>
            client.makeUnaryRequest(
              method.path,
              method.requestSerialize,
              method.responseDeserialize,
              { email: context.config.admin.email },
              { deadline: new Date(Date.now() + 5000) },
              (error, value) => (error ? reject(error) : resolve(value)),
            ),
          );
        } catch {
          rpcFailed = true;
        } finally {
          client.close();
        }
        assert(rpcFailed, 'The guarded disposable INSERT must fail');

        // Test oracle only, in memory. Raw application logs and the token are never written or printed.
        const logs = await execute('docker', ['logs', '--tail', '120', auth.id], {
          timeout: 10000,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        });
        const raw = logs.stdout + '\n' + logs.stderr;
        const known = new Set([context.nonce, nonceHash(context.nonce)]);
        /** @param {unknown} value */
        function collect(value) {
          if (typeof value === 'string') known.add(value);
          else if (value && typeof value === 'object') Object.values(value).forEach(collect);
        }
        collect(context.config);
        const candidates = [...new Set(raw.match(/\b[a-f0-9]{64}\b/g) ?? [])].filter((value) => !known.has(value));
        assert(
          raw.includes('password_reset_token') && raw.includes('params:'),
          'Real Drizzle INSERT error must reach container logs',
        );
        assert.equal(candidates.length, 1, 'Exactly one disposable runtime reset-token oracle is required');
        token = candidates[0];
        await withPostgres(context.dsn, context.signal, async (connection) => {
          await assertOwnedDatabase(connection, context.dsn, context.proofPath);
          const result = await connection.query(
            'SELECT count(*)::int AS count FROM password_reset_token WHERE token = $1',
            [token],
          );
          tokenAbsentFromDatabase = result.rows[0].count === 0;
        });
        assert(tokenAbsentFromDatabase, 'The failed INSERT must not persist the token');
        // The normal harness catch now captures its actual diagnostics, then runs normal cleanup.
        throw deliberateFailure;
      },
    });
  } catch (error) {
    if (error !== deliberateFailure) throw error;
    expectedFailure = true;
  }
  assert(expectedFailure && guardVerified && tokenAbsentFromDatabase && token.length === 64);

  const output = path.join(evidence, 'github-output.txt');
  fs.writeFileSync(output, '', { flag: 'wx', mode: 0o600 });
  // Execute the exact preparer used by the workflow, not a mock or a handpicked JSON list.
  const prepare = spawnSync(process.execPath, [path.join(__dirname, 'diagnostics.cjs'), 'prepare'], {
    env: { ...process.env, GITHUB_OUTPUT: output, RUNNER_TEMP: evidence },
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
  });
  assert.equal(prepare.status, 0, 'Actual CI artifact preparation must succeed');
  const outputs = fs.readFileSync(output, 'utf8');
  assert(/^ready=true$/m.test(outputs), 'A validated artifact directory must be prepared');
  const directory = /^directory=(.+)$/m.exec(outputs)?.[1];
  assert(directory, 'Actual upload directory is required');
  const records = verifyArtifactDirectory(directory);
  assert(
    records.some(
      (record) =>
        record.runId === runId &&
        record.service === 'runner' &&
        record.operation === 'restart' &&
        record.code === 'OPERATION_FAILED',
    ),
  );
  for (const service of ['auth-service', 'postgres'])
    assert(
      records.some(
        (record) =>
          record.runId === runId &&
          record.service === service &&
          record.containerStatus === 'running' &&
          record.exitCode === 0,
      ),
    );

  const inspected = [
    ...fs.readdirSync(CI_DIRECTORY).map((name) => ({ kind: 'source', file: path.join(CI_DIRECTORY, name) })),
    ...fs.readdirSync(directory).map((name) => ({ kind: 'upload', file: path.join(directory, name) })),
  ].map(({ kind, file }) => {
    const text = fs.readFileSync(file, 'utf8');
    validateRecord(JSON.parse(text));
    const matches = text.split(token).length - 1 + (path.basename(file).includes(token) ? 1 : 0);
    assert.equal(matches, 0, 'Runtime secret must not occur in any CI-targeted file');
    return { kind, file, sha256: createHash('sha256').update(text).digest('hex'), matches };
  });
  const result = {
    status: 'PASS',
    runId,
    tokenSHA256: createHash('sha256').update(token).digest('hex'),
    tokenPersisted: false,
    matches: 0,
    guardVerified,
    expectedHarnessFailure: true,
    safeTechnicalStatePreserved: true,
    milliseconds: Date.now() - started,
    artifactDirectory: directory,
    files: inspected,
  };
  fs.writeFileSync(path.join(evidence, 'runtime-secret-result.json'), JSON.stringify(result, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(
    'Runtime-secret artifact regression PASS; matches=0; token SHA256=' + result.tokenSHA256 + '; evidence=' + evidence,
  );
}

main().catch((error) => {
  const result = { status: 'FAIL', code: safeErrorCode(error), milliseconds: Date.now() - started };
  if (evidence)
    fs.writeFileSync(path.join(evidence, 'runtime-secret-failure.json'), JSON.stringify(result, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  console.error(
    'Runtime-secret artifact regression FAILED; safe category=' +
      result.code +
      '; evidence=' +
      (evidence ?? 'unavailable'),
  );
  process.exitCode ||= 1;
});
