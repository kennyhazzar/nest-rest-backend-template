import { performance } from 'node:perf_hooks';
import { S3Client } from '@aws-sdk/client-s3';
import { readProfile } from '@libs/common/runtime-profile.cjs';
import { isolatedConfig } from '@libs/common/configuration';
import { withInspection, type InspectionAction } from '@libs/database/inspection';
import { S3ModuleFuncOptions } from '@/options/s3.module.options';
import { collectSnapshot, publishCases } from './snapshot';
import { verifyRestore } from './verify-restore';
import { RestoreMismatch, withManifest, type RestoreTarget } from './restore-manifest';

async function run(action: InspectionAction, signal: AbortSignal) {
  const profile = readProfile('inspect', action);
  if (action === 'snapshot') {
    const { report, privateSample } = await withInspection(profile.database, action, signal, (read) =>
      read(collectSnapshot),
    );
    await publishCases(privateSample, signal);
    return report;
  }
  const config = isolatedConfig(profile);
  const target: RestoreTarget = {
    host: config.getOrThrow('database.host'),
    port: config.getOrThrow('database.port'),
    database: config.getOrThrow('database.db'),
    endpoint: config.getOrThrow('s3.endpoint'),
    bucket: config.getOrThrow('s3.bucket'),
    region: config.getOrThrow('s3.region'),
    forcePathStyle: config.getOrThrow('s3.forcePathStyle'),
  };
  return withManifest(config.getOrThrow('inspection.manifestFile'), target, signal, async (header, inventory) => {
    const client = new S3Client({
      ...S3ModuleFuncOptions(config).config,
      maxAttempts: 1,
      followRegionRedirects: false,
    });
    try {
      const counters = await withInspection(profile.database, action, signal, (read) =>
        verifyRestore(read, client, header, inventory, signal),
      );
      return { counters };
    } finally {
      client.destroy();
    }
  });
}

export async function inspect(args: string[]) {
  const start = performance.now();
  const action = args.length === 1 && (args[0] === 'verify-restore' || args[0] === 'snapshot') ? args[0] : 'invalid';
  const elapsed = () => Math.ceil(performance.now() - start);
  const limit = action === 'verify-restore' ? 300_000 : 5000;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const deadline = setTimeout(abort, limit);
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    if (action === 'invalid') throw new Error('INSPECTION_ACTION_INVALID');
    const data = await run(action, controller.signal);
    controller.signal.throwIfAborted();
    if (elapsed() >= limit) throw new Error('INSPECTION_TIMEOUT');
    return { exit: 0, report: { v: 1, action, code: 'OK', durationMs: elapsed(), ...data } };
  } catch (error) {
    const failure = !controller.signal.aborted && elapsed() < limit && error instanceof RestoreMismatch;
    return {
      exit: failure ? 2 : 1,
      report: { v: 1, action, code: failure ? error.code : 'INSPECTION_UNAVAILABLE', durationMs: elapsed() },
    };
  } finally {
    clearTimeout(deadline);
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

if (require.main === module) {
  void inspect(process.argv.slice(2)).then(({ exit, report }) => {
    process.exitCode = exit;
    process.stdout.write(JSON.stringify(report) + '\n');
  });
}
