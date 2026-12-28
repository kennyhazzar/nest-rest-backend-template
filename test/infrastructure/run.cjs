// @ts-check
const { spawn } = require('node:child_process');
const path = require('node:path');
const { withEnvironment, runNode, waitFor, tcpReady, ROOT } = require('./environment.cjs');
const { runOwnedMigrations } = require('./migrations.cjs');
const { verifyAuthMigrationUpgrade } = require('./auth-migration.cjs');
const { verifyRecoveryRestore } = require('./restore.cjs');
const { withRequiredChild } = require('./processes.cjs');
const { writeFailure } = require('./diagnostics.cjs');

async function main() {
  const tier = process.argv[2];
  if (tier !== 'integration' && tier !== 'e2e')
    throw new Error('Usage: node test/infrastructure/run.cjs integration|e2e');
  /** @type {Awaited<ReturnType<typeof import('./environment.cjs').createEnvironment>> | undefined} */
  let diagnosticContext;
  /** @type {import('./diagnostics.cjs').Operation} */
  let operation = 'startup';
  try {
    if (tier === 'integration') {
      await verifyAuthMigrationUpgrade();
      await verifyRecoveryRestore();
    }
    await withEnvironment(tier, async (context) => {
      diagnosticContext = context;
      operation = 'migrations';
      await runOwnedMigrations(context.signal);
      /** @param {AbortSignal} signal */
      const tests = (signal) =>
        runNode(
          [
            '--experimental-vm-modules',
            path.join(ROOT, 'node_modules/jest/bin/jest.js'),
            '--config',
            tier === 'integration' ? 'test/jest-integration.cjs' : 'test/e2e/jest/jest-e2e.cjs',
            '--runInBand',
          ],
          context.env,
          600_000,
          context.children,
          signal,
        );
      if (tier === 'e2e') {
        operation = 'auth-startup';
        context.signal.throwIfAborted();
        const auth = spawn(
          process.execPath,
          [path.join(ROOT, 'dist/apps/auth-service/apps/auth-service/src/main.js')],
          {
            cwd: ROOT,
            env: context.env,
            stdio: 'inherit',
            windowsHide: true,
          },
        );
        context.children.push(auth);
        await withRequiredChild(auth, 'compiled auth-service', context.signal, async (signal) => {
          operation = 'auth-readiness';
          await waitFor(
            (probeSignal) => tcpReady(context.config.grpc.authService.port, probeSignal),
            'compiled auth-service',
            60000,
            signal,
          );
          operation = 'tests';
          await tests(signal);
        });
        await require('./secure-rpc.cjs').runRpcRegression(context, context.signal);
      } else {
        operation = 'tests';
        await tests(context.signal);
      }
    });
  } catch (error) {
    try {
      console.error(
        'Safe infrastructure diagnostics: ' + writeFailure(tier, error, diagnosticContext, undefined, operation),
      );
    } catch {
      console.error('Could not write safe infrastructure diagnostics; original failure retained.');
    }
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode ||= 1;
});
