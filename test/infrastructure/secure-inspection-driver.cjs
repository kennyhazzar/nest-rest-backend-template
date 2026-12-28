// @ts-check
// Mounted into a single disposable container. Only aggregate values may leave it.
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { readFileSync, lstatSync, unlinkSync, existsSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const https = require('node:https');

if (require.main !== module) {
  // Observe the actual HTTP method before any request can reach the fixture. The
  // separate MinIO reader policy is enforced even if this observer is removed.
  let reads = 0,
    writes = 0,
    injections = 0;
  const original = https.request;
  https.request = new Proxy(original, {
    apply(target, self, args) {
      const method = args.find((a) => a && typeof a === 'object' && a.method)?.method || 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        writes++;
        throw new Error('INSPECTION_MUTATION');
      }
      reads++;
      return Reflect.apply(target, self, args);
    },
  });
  // Faults replace exactly one *returned* fixture response. Never suspend the
  // source bucket or mutate rows in the recovered database to test refusal.
  const fault = process.env.INSPECTION_FIXTURE_FAULT;
  if (fault) {
    const app = createRequire(join(process.cwd(), 'package.json'));
    if (fault === 'low') {
      const { Client } = app('pg');
      Client.prototype.query = new Proxy(Client.prototype.query, {
        apply(target, self, args) {
          const result = Reflect.apply(target, self, args);
          if (injections || typeof args[0] !== 'string' || !args[0].includes('GROUP BY a."configId",a.difficulty'))
            return result;
          return Promise.resolve(result).then((query) => {
            assert(query.rows.length);
            query.rows[0].size = 0;
            injections++;
            return query;
          });
        },
      });
    } else {
      const { S3Client, GetBucketVersioningCommand, ListObjectVersionsCommand, GetObjectCommand } =
        app('@aws-sdk/client-s3');
      S3Client.prototype.send = new Proxy(S3Client.prototype.send, {
        async apply(target, self, args) {
          const result = await Reflect.apply(target, self, args);
          if (injections) return result;
          const command = args[0];
          if (fault === 'suspended' && command instanceof GetBucketVersioningCommand) {
            injections++;
            return { ...result, Status: 'Suspended' };
          }
          if (command instanceof ListObjectVersionsCommand) {
            const versions = result.Versions;
            assert(!result.IsTruncated && versions.length > 1 && versions[0].Key.endsWith('/owner-v2'));
            if (fault === 'missing-marker') {
              injections++;
              return { ...result, Versions: versions.slice(1) };
            }
            if (fault === 'delete-marker') {
              injections++;
              return { ...result, DeleteMarkers: [{ ...versions[1] }] };
            }
            if (fault === 'source-only') {
              injections++;
              return {
                ...result,
                Versions: [...versions, { ...versions[1], Key: command.input.Prefix + 'v2/zz-unexpected.svg' }],
              };
            }
          }
          if (fault === 'historical' && command instanceof GetObjectCommand && command.input.VersionId) {
            injections++;
            result.Body.destroy();
            throw Object.assign(new Error('NoSuchVersion'), { $metadata: { httpStatusCode: 404 } });
          }
          return result;
        },
      });
    }
  }
  process.once('beforeExit', () => process.send?.({ reads, writes, injections }));
}

/** @param {string} action @param {string} expected @param {string} [fault] */
async function run(action, expected, fault) {
  const child = fork('dist/apps/backend/apps/backend/src/operations/inspect-cli.js', [action], {
    execArgv: ['--require', __filename],
    env: { ...process.env, INSPECTION_FIXTURE_FAULT: fault },
    silent: true,
    timeout: 60000,
  });
  let message = '',
    stderr = false,
    reads = -1,
    writes = -1,
    injections = -1;
  child.stdout?.on('data', (chunk) => {
    message += String(chunk).slice(0, 8192);
  });
  child.stderr?.on('data', () => {
    stderr = true;
  });
  child.on('message', (value) => {
    if (value && typeof value === 'object' && 'reads' in value && 'writes' in value && 'injections' in value) {
      reads = Number(value.reads);
      writes = Number(value.writes);
      injections = Number(value.injections);
    }
  });
  const exit = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.once('close', (code) => resolve(code));
  });
  assert(!stderr && message.length <= 8192 && message.split('\n').length === 2 && writes === 0 && reads >= 0);
  assert(injections === (fault ? 1 : 0));
  if (fault) assert(reads > 0);
  const report = JSON.parse(message);
  assert(report.v === 1 && report.action === action && Number.isSafeInteger(report.durationMs));
  if (report.code !== expected) {
    if (
      [
        'INSPECTION_UNAVAILABLE',
        'TARGET_MISMATCH',
        'HISTORY_MISMATCH',
        'SEED_MISMATCH',
        'KEY_SET_INCOMPLETE',
        'WRITE_KEY_REUSED',
        'PEPPER_MISMATCH',
        'CONFIGURATION_MISMATCH',
        'STOCK_LOW',
        'INVENTORY_MISMATCH',
        'INVENTORY_CHANGED',
        'INCOMPLETE_GENERATION',
        'STORAGE_OWNER_MISMATCH',
        'STORAGE_VERSIONING_DISABLED',
        'STORAGE_VERSION_MISMATCH',
        'STORAGE_SIZE_MISMATCH',
        'STORAGE_DIGEST_MISMATCH',
        'STORAGE_EXTRA_VERSION',
        'STORAGE_DELETE_MARKER',
        'OK',
      ].includes(report.code)
    )
      process.stdout.write(report.code);
    throw new Error('UNEXPECTED_RESULT');
  }
  assert(exit === (expected === 'OK' ? 0 : expected === 'INSPECTION_UNAVAILABLE' ? 1 : 2));
  if (expected === 'TARGET_MISMATCH' || action === 'snapshot') assert(reads === 0);
  if (expected === 'OK') {
    assert(Object.values(report.counters).every((n) => Number.isSafeInteger(n) && n >= 0));
    if (action === 'snapshot') {
      const path = '/run/inspection/cases.json';
      const stat = lstatSync(path);
      assert(stat.isFile() && stat.uid === 1000 && (stat.mode & 0o7777) === 0o600);
      const data = JSON.parse(readFileSync(path, 'utf8'));
      assert(data.v === 1 && data.sampleId === report.sampleId && data.cases.length === report.counters.caseCount);
      for (const row of data.cases) {
        assert(Object.keys(row).sort().join(',') === 'attempt_id,finished_at,kind,resolved');
        assert(['smtp_partial', 'outcome_unknown'].includes(row.kind) && typeof row.resolved === 'boolean');
        assert(!message.includes(row.attempt_id));
      }
      unlinkSync(path);
    } else assert(reads > 0 && report.counters.checkedObjects > 0);
  } else {
    assert(!existsSync('/run/inspection/cases.json') && !report.counters);
  }
  process.stdout.write('INSPECTION_CONFIRMED');
}

if (require.main === module) {
  void run(process.argv[2], process.argv[3], process.argv[4]).catch(() => {
    process.exitCode = 1;
  });
}
