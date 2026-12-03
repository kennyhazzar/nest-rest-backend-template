const { readFileSync, openSync, writeSync, fsyncSync, closeSync } = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const path = require('node:path');
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const BATCH = 100;
const quote = (s) => '"' + s.replaceAll('"', '""') + '"';

// UUIDv5, with the original config UUID as namespace. The mapping remains verifiable after a restart.
function draftId(sourceId) {
  const namespace = Buffer.from(sourceId.replaceAll('-', ''), 'hex');
  const bytes = createHash('sha1').update(namespace).update('m3-upgrade-draft').digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x50;
  bytes[8] = (bytes[8] & 63) | 0x80;
  return bytes.toString('hex');
}

/** @typedef {{pepperId?:string,activeByTemplate:Record<string,string|null>,permissionIdsLocal:boolean,permissionReport?:string}} UpgradeMap */
/** @param {string} filename @returns {UpgradeMap} */
function loadMapping(filename) {
  const data = JSON.parse(readFileSync(filename, 'utf8'));
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Object.keys(data).some(
      (k) => !['pepperId', 'activeByTemplate', 'permissionIdsLocal', 'permissionReport'].includes(k),
    ) ||
    (data.pepperId !== undefined &&
      (typeof data.pepperId !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(data.pepperId))) ||
    (data.permissionIdsLocal !== undefined && typeof data.permissionIdsLocal !== 'boolean') ||
    (data.permissionReport !== undefined &&
      (typeof data.permissionReport !== 'string' || !path.isAbsolute(data.permissionReport)))
  ) {
    throw new Error('M3_UPGRADE_MAP_INVALID');
  }
  const activeByTemplate = data.activeByTemplate === undefined ? {} : data.activeByTemplate;
  if (
    !activeByTemplate ||
    typeof activeByTemplate !== 'object' ||
    Array.isArray(activeByTemplate) ||
    Object.entries(activeByTemplate).some(
      ([t, c]) => !UUID.test(t) || (c !== null && (typeof c !== 'string' || !UUID.test(c))),
    )
  ) {
    throw new Error('M3_UPGRADE_MAP_INVALID');
  }
  return {
    pepperId: data.pepperId,
    activeByTemplate,
    permissionIdsLocal: data.permissionIdsLocal === true,
    permissionReport: data.permissionReport,
  };
}

/** Batches run under the runner's dedicated session lock with retired legacy writers. */
async function updateBatches(client, tx, signal, table, set) {
  for (;;) {
    signal.throwIfAborted();
    let count = 0;
    await tx(client, async () => {
      const q = await client.query(
        'WITH batch AS (SELECT id FROM ' +
          table +
          ' WHERE state IS NULL ORDER BY id LIMIT $1 FOR UPDATE) ' +
          'UPDATE ' +
          table +
          ' AS target SET ' +
          set +
          ' FROM batch, drizzle.__m3_upgrade cutover ' +
          'WHERE cutover.id AND target.id=batch.id AND target.state IS NULL',
        [BATCH],
      );
      count = q.rowCount;
    });
    if (!count) return;
  }
}

async function convertPermissions(client, tx, signal, map) {
  const group = ' GROUP BY "roleType", action, subject HAVING count(*)>1';
  const conflicting = await client.query(
    'SELECT 1 FROM role_permission' +
      group +
      ' AND count(DISTINCT ROW(description,"isActive","deletedAt","systemKey"))>1 LIMIT 1',
  );
  if (conflicting.rowCount) throw new Error('M3_UPGRADE_GRANT_CONFLICT');
  if (!(await client.query('SELECT 1 FROM role_permission' + group + ' LIMIT 1')).rowCount) return;
  if (!map?.permissionIdsLocal || !map.permissionReport) throw new Error('M3_UPGRADE_GRANT_OWNERSHIP_REQUIRED');
  // Report contains only surrogate identifiers. Never overwrite an earlier conversion report.
  const fd = openSync(map.permissionReport + '-' + randomUUID() + '.jsonl', 'wx', 0o600);
  try {
    const refs = await client.query(
      'SELECT n.nspname ns,r.relname tbl, array_agg(a.attname::text ORDER BY u.ord) child, array_agg(b.attname::text ORDER BY u.ord) parent ' +
        'FROM pg_constraint k JOIN pg_class r ON r.oid=k.conrelid JOIN pg_namespace n ON n.oid=r.relnamespace ' +
        'CROSS JOIN LATERAL unnest(k.conkey,k.confkey) WITH ORDINALITY AS u(child,parent,ord) JOIN pg_attribute a ON a.attrelid=r.oid AND a.attnum=u.child ' +
        'JOIN pg_attribute b ON b.attrelid=k.confrelid AND b.attnum=u.parent ' +
        "WHERE k.contype='f' AND k.confrelid='public.role_permission'::regclass GROUP BY k.oid,n.nspname,r.relname",
    );
    for (;;) {
      signal.throwIfAborted();
      let complete = false;
      await tx(client, async () => {
        const duplicate = await client.query(
          'SELECT "roleType",action,subject FROM role_permission' + group + ' ORDER BY 1,2,3 LIMIT 1',
        );
        if (!duplicate.rowCount) {
          complete = true;
          return;
        }
        const { roleType, action, subject } = duplicate.rows[0];
        const members = await client.query(
          'SELECT id FROM role_permission WHERE "roleType"=$1 AND action=$2 AND subject=$3 ORDER BY "createdAt",id LIMIT $4 FOR UPDATE',
          [roleType, action, subject, BATCH + 1],
        );
        const [survivor, ...others] = members.rows.map((r) => r.id);
        for (const ref of refs.rows) {
          const join = ref.child.map((c, i) => 'x.' + quote(c) + '=p.' + quote(ref.parent[i])).join(' AND ');
          const referenced = await client.query(
            'SELECT 1 FROM ' +
              quote(ref.ns) +
              '.' +
              quote(ref.tbl) +
              ' x JOIN role_permission p ON ' +
              join +
              ' WHERE p.id=ANY($1::uuid[]) LIMIT 1',
            [others],
          );
          if (referenced.rowCount) throw new Error('M3_UPGRADE_GRANT_REFERENCED');
        }
        // Persist the intended mapping before removing IDs. On interruption the same mapping may appear in two run reports.
        writeSync(fd, JSON.stringify({ survivor, duplicates: others }) + '\n');
        fsyncSync(fd);
        await client.query('DELETE FROM role_permission WHERE id=ANY($1::uuid[])', [others]);
      });
      if (complete) return;
    }
  } finally {
    closeSync(fd);
  }
}

async function convertCaptcha(client, tx, signal, map) {
  const unconverted = await client.query(
    "SELECT EXISTS(SELECT FROM captcha_config WHERE state IS NULL) OR EXISTS(SELECT FROM captcha_asset WHERE state IS NULL) OR EXISTS(SELECT FROM captcha_template WHERE status='active') AS present",
  );
  if (!unconverted.rows[0].present) return;
  if (!map?.pepperId) throw new Error('M3_UPGRADE_CAPTCHA_MAP_REQUIRED');
  const pending = await client.query(
    'SELECT EXISTS(SELECT FROM captcha_challenge WHERE status=\'pending\' AND "expiresAt">now()) OR ' +
      'EXISTS(SELECT FROM captcha_proof WHERE "consumedAt" IS NULL AND "expiresAt">now()) AS live',
  );
  if (pending.rows[0].live) throw new Error('M3_UPGRADE_CAPTCHA_DRAIN_REQUIRED');
  // Legacy status is retained, so selection is repeatable across interrupted batches.
  const { rows: templates } = await client.query('SELECT id,status FROM captcha_template ORDER BY id');
  if (Object.keys(map.activeByTemplate).some((id) => !templates.some((t) => t.id === id)))
    throw new Error('M3_UPGRADE_CAPTCHA_MAP_INVALID');
  for (const template of templates) {
    signal.throwIfAborted();
    const specified = Object.hasOwn(map.activeByTemplate, template.id);
    if (template.status !== 'active') {
      if (specified && map.activeByTemplate[template.id] !== null)
        throw new Error('M3_UPGRADE_CAPTCHA_SELECTION_CHANGED');
      continue;
    }
    const { rows: active } = await client.query(
      'SELECT id FROM captcha_config WHERE "templateId"=$1 AND status=\'active\' ORDER BY id',
      [template.id],
    );
    if (!specified && active.length !== 1) throw new Error('M3_UPGRADE_CAPTCHA_SELECTION_REQUIRED');
    const chosen = specified ? map.activeByTemplate[template.id] : active[0].id;
    if (chosen === null) {
      // Explicitly dormant: this template does not serve issuance after the upgrade.
      await tx(client, async () => {
        const alreadyPrepared = await client.query(
          'SELECT FROM captcha_config WHERE "templateId"=$1 AND state=\'draft\' LIMIT 1',
          [template.id],
        );
        if (alreadyPrepared.rowCount) throw new Error('M3_UPGRADE_CAPTCHA_SELECTION_CHANGED');
        await client.query("UPDATE captcha_template SET status='draft' WHERE id=$1", [template.id]);
      });
      continue;
    }
    await tx(client, async () => {
      const selected = await client.query(
        'SELECT id,state FROM captcha_config WHERE "templateId"=$1 AND id=$2 FOR UPDATE',
        [template.id, chosen],
      );
      if (selected.rowCount !== 1) throw new Error('M3_UPGRADE_CAPTCHA_SELECTION_INVALID');
      if (selected.rows[0].state !== null) {
        if (selected.rows[0].state !== 'retired') throw new Error('M3_UPGRADE_CAPTCHA_SELECTION_INVALID');
        const prepared = await client.query(
          'SELECT FROM captcha_config WHERE "templateId"=$1 AND id=$2 AND state=\'draft\' AND "pepperId"=$3',
          [template.id, draftId(chosen), map.pepperId],
        );
        if (prepared.rowCount !== 1) throw new Error('M3_UPGRADE_CAPTCHA_SELECTION_CHANGED');
        return;
      }
      const previous = await client.query(
        'SELECT 1 FROM captcha_config WHERE "templateId"=$1 AND state=\'draft\' LIMIT 1',
        [template.id],
      );
      if (previous.rowCount) throw new Error('M3_UPGRADE_CAPTCHA_SELECTION_CHANGED');
      await client.query(
        'INSERT INTO captcha_config (id,"templateId",version,"configJson",status,state,"pepperId","createdByUserId") ' +
          'SELECT $4,src."templateId",(SELECT max(version)+1 FROM captcha_config WHERE "templateId"=$1),src."configJson",\'draft\',\'draft\',$3,src."createdByUserId" ' +
          'FROM captcha_config src WHERE src.id=$2',
        [template.id, chosen, map.pepperId, draftId(chosen)],
      );
      await client.query(
        'UPDATE captcha_config SET state=\'retired\',"retiredAt"=c."cutoverAt","pepperId"=$1 FROM drizzle.__m3_upgrade c WHERE c.id AND captcha_config.id=$2',
        [map.pepperId, chosen],
      );
    });
  }
  for (;;) {
    signal.throwIfAborted();
    let updated = 0;
    await tx(client, async () => {
      const converted = await client.query(
        'WITH batch AS (SELECT id FROM captcha_config WHERE state IS NULL ORDER BY id LIMIT $2 FOR UPDATE) ' +
          'UPDATE captcha_config cfg SET state=\'retired\',"retiredAt"=c."cutoverAt","pepperId"=$1 FROM batch,drizzle.__m3_upgrade c WHERE c.id AND cfg.id=batch.id',
        [map.pepperId, BATCH],
      );
      updated = converted.rowCount;
    });
    if (!updated) break;
  }
  await updateBatches(
    client,
    tx,
    signal,
    'captcha_asset',
    `"identityVersion"='legacy', state=CASE
    WHEN target.status='reserved' AND NOT EXISTS(SELECT FROM captcha_challenge c WHERE c."assetId"=target.id) THEN 'abandoned'
    WHEN target.status IN ('used','expired') THEN target.status::text ELSE 'archived' END, "gcDueAt"=NULL`,
  );
}

async function convertLegacy(client, options, tx) {
  const {
    rows: [state],
  } = await client.query('SELECT phase FROM drizzle.__m3_upgrade WHERE id');
  if (!state) throw new Error('M3_UPGRADE_STATE_MISSING');
  if (state.phase === 'ready') return;
  if (state.phase !== 'converting') throw new Error('M3_UPGRADE_STATE_INVALID');
  const {
    rows: [origin],
  } = await client.query('SELECT mode FROM template_seed_state WHERE id');
  if (!options.maintenance) {
    const {
      rows: [data],
    } = await client.query(
      'SELECT EXISTS(SELECT FROM "user") OR EXISTS(SELECT FROM user_role) OR ' +
        'EXISTS(SELECT FROM role_permission) OR EXISTS(SELECT FROM mail) OR EXISTS(SELECT FROM mail_template) OR ' +
        'EXISTS(SELECT FROM notification) OR EXISTS(SELECT FROM notification_template) OR ' +
        'EXISTS(SELECT FROM captcha_template) OR EXISTS(SELECT FROM captcha_policy) AS present',
    );
    if (origin?.mode !== 'fresh_pending' || data.present) throw new Error('MIGRATION_MAINTENANCE_REQUIRED');
  }
  await convertPermissions(client, tx, options.signal, options.captchaMap);
  await convertCaptcha(client, tx, options.signal, options.captchaMap);
  await updateBatches(
    client,
    tx,
    options.signal,
    'mail',
    `origin='legacy',purpose='legacy',state=CASE WHEN target.status='sent' AND target."deletedAt" IS NULL THEN 'legacy_reported' ELSE 'legacy_hold' END,
    "terminalAt"=cutover."cutoverAt","expiresAt"=cutover."cutoverAt","reasonCode"='legacy_unverified',
    subject='',variables='{}'::jsonb,"errorMessage"=NULL`,
  );
  await updateBatches(
    client,
    tx,
    options.signal,
    'notification',
    `state=CASE
    WHEN target.channel='in_app' AND target.status='sent' THEN 'visible'
    WHEN target.channel='email' AND target.status='sent' THEN 'legacy_reported' ELSE 'legacy_hold' END,
    "terminalAt"=cutover."cutoverAt","errorMessage"=NULL`,
  );
  await tx(client, () => client.query("UPDATE drizzle.__m3_upgrade SET phase='ready' WHERE id AND phase='converting'"));
}

module.exports = { loadMapping, convertLegacy };
