// @ts-check
const assert = require('node:assert/strict');
const { randomUUID, randomBytes, createHash, createHmac } = require('node:crypto');
const { execFile, spawnSync } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const { rpcClient } = require('./rpc-fixture.cjs');
const { runDockerSmoke } = require('./docker-smoke.cjs');
const { withPostgres } = require('./readiness.cjs');
const { assertOwnedDatabase } = require('./ownership.cjs');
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
  const additionalSecrets = [
    randomBytes(32).toString('base64url'),
    'Bearer ' + randomBytes(48).toString('base64url'),
    '$argon2id$' + randomBytes(32).toString('hex'),
  ];
  const deliberateFailure = new Error('Controlled runtime-secret regression failure ' + additionalSecrets.join(' '));
  let token = '';
  let runId = '';
  let guardVerified = false;
  let tokenAbsentFromDatabase = false;
  let expectedFailure = false;
  let runtimeLogsSafe = false;
  let runtimeInsertObserved = false;
  try {
    await runDockerSmoke({
      authArguments: async (context) => {
        // Instrument only this owned fixture process; no production hook, environment branch
        // or source change is needed. The oracle uses the real issuer's recovery generator.
        await withPostgres(context.dsn, context.signal, async (connection) => {
          await assertOwnedDatabase(connection, context.dsn, context.proofPath);
        });
        token = createHmac('sha256', context.nonce).update('m0-runtime-reset-oracle').digest('hex');
        const preload = path.join(context.tempDir, 'runtime-reset-oracle.cjs');
        fs.writeFileSync(
          preload,
          [
            "'use strict';",
            "const {createHmac}=require('node:crypto');",
            'const seed=process.env.M0_RUNTIME_ORACLE_SEED;',
            "if(!seed || !/^[a-f0-9]{64}$/.test(seed))throw new Error('ORACLE_SEED_REQUIRED');",
            'delete process.env.M0_RUNTIME_ORACLE_SEED;',
            "const {TokenIssuerService}=require('/app/dist/apps/auth-service/apps/auth-service/src/modules/auth/infrastructure/services/token-issuer.service.js');",
            "if(typeof TokenIssuerService.prototype.generateRecoveryToken!=='function')throw new Error('ORACLE_ISSUER_REQUIRED');",
            "TokenIssuerService.prototype.generateRecoveryToken=function(){return createHmac('sha256',seed).update('m0-runtime-reset-oracle').digest('hex')};",
          ].join('\n'),
          { flag: 'wx', mode: 0o644 },
        );
        return [
          '--mount',
          'type=bind,source=' + preload + ',target=/app/runtime-reset-oracle.cjs,readonly',
          '--env',
          'NODE_OPTIONS=--require=/app/runtime-reset-oracle.cjs',
          '--env',
          'M0_RUNTIME_ORACLE_SEED=' + context.nonce,
        ];
      },
      beforeRestart: async (context) => {
        runId = context.runId;
        await withPostgres(context.dsn, context.signal, async (client) => {
          // On this SAME connection: Docker labels/proof/config and PostgreSQL nonce marker.
          await assertOwnedDatabase(client, context.dsn, context.proofPath);
          guardVerified = true;
          const expectedDigest = createHash('sha256').update(token).digest('hex');
          assert(/^[a-f0-9]{64}$/.test(expectedDigest));
          // Sequence state is intentionally not transactional: it proves the exact known
          // secret reached a real INSERT, even though the CHECK rolls the INSERT back.
          await client.query('CREATE SEQUENCE m0_runtime_secret_probe_calls START 1 INCREMENT 1 NO CYCLE CACHE 1');
          const initial = await client.query('SELECT is_called FROM m0_runtime_secret_probe_calls');
          assert.equal(initial.rows[0].is_called, false, 'The fixture observation marker must be fresh');
          await client.query(
            `CREATE FUNCTION m0_runtime_secret_probe_observe() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
              IF NEW."tokenDigest" = '${expectedDigest}' THEN
                PERFORM nextval('m0_runtime_secret_probe_calls');
              END IF;
              RETURN NEW;
            END $$`,
          );
          await client.query(
            'CREATE TRIGGER m0_runtime_secret_probe_observe BEFORE INSERT ON password_reset_token ' +
              'FOR EACH ROW EXECUTE FUNCTION m0_runtime_secret_probe_observe()',
          );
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
        const client = rpcClient(context.tempDir, auth.ports['50051']);
        for (const leaf of ['caller', 'auth', 'client-ca', 'server-ca']) {
          const pem = fs.readFileSync(path.join(context.tempDir, leaf + '.key'), 'utf8');
          additionalSecrets.push(
            ...pem
              .trim()
              .split(/\r?\n/)
              .filter((line) => line.length >= 40 && !line.includes('PRIVATE KEY')),
          );
        }
        additionalSecrets.push(context.config.grpc.authService.sharedSecret, context.config.database.password);
        const metadata = new grpc.Metadata();
        metadata.set('x-auth-service-key', context.config.grpc.authService.sharedSecret);
        let rpcFailed = false;
        let rpcCode;
        try {
          await new Promise((resolve, reject) =>
            client.makeUnaryRequest(
              method.path,
              method.requestSerialize,
              method.responseDeserialize,
              { email: context.config.admin.email },
              metadata,
              { deadline: new Date(Date.now() + 5000) },
              (error, value) => (error ? reject(error) : resolve(value)),
            ),
          );
        } catch (error) {
          rpcFailed = true;
          rpcCode = /** @type {import('@grpc/grpc-js').ServiceError} */ (error).code;
        } finally {
          client.close();
        }
        assert(rpcFailed, 'The guarded disposable INSERT must fail');
        assert.equal(rpcCode, grpc.status.INTERNAL, 'Caller authentication must not mask the controlled DB failure');

        // Test oracle only, in memory. Raw application logs and the token are never written or printed.
        const logs = await execute('docker', ['logs', '--tail', '120', auth.id], {
          timeout: 10000,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        });
        const raw = logs.stdout + '\n' + logs.stderr;
        runtimeLogsSafe =
          ![token, ...additionalSecrets].some((value) => raw.includes(value)) &&
          !/(?:Failed query:|\bparams:|"(?:params|parameters|query)"\s*:)/i.test(raw);
        assert(runtimeLogsSafe, 'The application must normalize the controlled auth persistence failure');
        assert(raw.includes('AUTH_PERSISTENCE_FAILURE'), 'The expected safe persistence failure code must be retained');
        await withPostgres(context.dsn, context.signal, async (connection) => {
          await assertOwnedDatabase(connection, context.dsn, context.proofPath);
          const marker = await connection.query('SELECT is_called, last_value FROM m0_runtime_secret_probe_calls');
          runtimeInsertObserved = marker.rows[0].is_called === true && String(marker.rows[0].last_value) === '1';
          assert(runtimeInsertObserved, 'The known synthetic secret must reach exactly one guarded runtime INSERT');
          const result = await connection.query(
            'SELECT count(*)::int AS count FROM password_reset_token WHERE "tokenDigest" = $1',
            [createHash('sha256').update(token).digest('hex')],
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
  assert(
    expectedFailure &&
      guardVerified &&
      runtimeInsertObserved &&
      tokenAbsentFromDatabase &&
      runtimeLogsSafe &&
      token.length === 64,
  );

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

  const search = new Set(
    [token, ...additionalSecrets].flatMap((value) => [
      value,
      encodeURIComponent(value),
      Buffer.from(value).toString('base64'),
      Buffer.from(value).toString('base64url'),
    ]),
  );
  const inspected = [
    ...fs.readdirSync(CI_DIRECTORY).map((name) => ({ kind: 'source', file: path.join(CI_DIRECTORY, name) })),
    ...fs.readdirSync(directory).map((name) => ({ kind: 'upload', file: path.join(directory, name) })),
  ].map(({ kind, file }) => {
    const text = fs.readFileSync(file, 'utf8');
    validateRecord(JSON.parse(text));
    const matches = [...search].reduce(
      (count, secret) => count + text.split(secret).length - 1 + (path.basename(file).includes(secret) ? 1 : 0),
      0,
    );
    assert.equal(matches, 0, 'Runtime secret must not occur in any CI-targeted file');
    return { kind, file, sha256: createHash('sha256').update(text).digest('hex'), matches };
  });
  const result = {
    status: 'PASS',
    runId,
    tokenSHA256: createHash('sha256').update(token).digest('hex'),
    tokenPersisted: false,
    runtimeLogsSafe,
    runtimeInsertObserved,
    oracle: 'owned-process-issuer-instrumentation',
    additionalSecretFingerprints: additionalSecrets.map((secret) => createHash('sha256').update(secret).digest('hex')),
    matches: 0,
    searchedForms: search.size,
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
