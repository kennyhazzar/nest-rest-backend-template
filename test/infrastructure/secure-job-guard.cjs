// Preloaded only by the disposable runner into its one-shot migration / seed processes.
// A successful control connection alone cannot prove the identity of this job connection.
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { Client } = createRequire('/app/package.json')('pg');
const proof = JSON.parse(readFileSync('/fixture/proof.json', 'utf8'));
const connect = Client.prototype.connect;
Client.prototype.connect = async function () {
  if (
    arguments.length ||
    this.host !== 'postgres' ||
    this.port !== 5432 ||
    this.user !== proof.actor ||
    this.database !== proof.database ||
    this.ssl?.rejectUnauthorized !== true
  )
    throw new Error('UNOWNED_JOB');
  try {
    await connect.call(this);
  } catch (error) {
    if (
      ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(
        String(Reflect.get(Object(error), 'code')),
      )
    )
      process.stdout.write('FIXTURE_TLS_REJECTED\n');
    throw error;
  }
  const { rows } = await this.query(
    'SELECT current_database() AS database, current_user AS actor, session_user = current_user AS direct, ssl, s.system_identifier::text AS cluster, o.* FROM pg_control_system() s CROSS JOIN codex_test_provenance.owner o CROSS JOIN pg_catalog.pg_stat_ssl WHERE pid=pg_backend_pid()',
  );
  const r = rows[0];
  if (
    rows.length !== 1 ||
    !r.ssl ||
    !r.direct ||
    r.database !== proof.database ||
    r.actor !== proof.actor ||
    r.cluster !== proof.systemIdentifier ||
    r.system_identifier !== proof.systemIdentifier ||
    r.nonce !== proof.nonce ||
    r.run_id !== proof.runId ||
    r.container_id !== proof.containerId
  ) {
    process.stdout.write('FIXTURE_OWNER_MISMATCH\n');
    throw new Error('UNOWNED_JOB');
  }
  process.stdout.write('FIXTURE_OWNER_CONFIRMED\n');
};
