// Compare the packaged Drizzle snapshot to PostgreSQL's own description of the managed objects.
const quote = (identifier) => '"' + identifier.replaceAll('"', '""') + '"';
const qualified = (schema, name) => quote(schema) + '.' + quote(name);
const key = (schema, name) => schema + '.' + name;
const ordered = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function mismatch(object) {
  // Object identifiers here come from the packaged schema, never data rows or query parameters.
  throw new Error('HISTORY_SCHEMA_MISMATCH ' + object);
}

/** @param {string} type */
function columnType(type) {
  return type
    .replace(/^public\./, '')
    .replaceAll('"', '')
    .replace(/^character varying\b/, 'varchar');
}

/** Include only casts PostgreSQL adds for literal defaults. */
function defaultText(value) {
  return value == null ? null : String(value).replace(/::(?:character varying|text|jsonb|[\w.]+|"[^"]+")$/, '');
}

/** PostgreSQL parses both predicates using the same real relation and types. This also handles
 * IN/ANY, quoted names and implicit casts without parsing arbitrary SQL in JavaScript. */
async function compareExpressions(client, schema, table, expressions) {
  if (!expressions.length) return;
  const fields = expressions.flatMap(({ expected, actual }) => ['(' + expected + ')', '(' + actual + ')']);
  const result = await client.query(
    'EXPLAIN (VERBOSE, FORMAT JSON) SELECT ' + fields.join(', ') + ' FROM ' + qualified(schema, table) + ' LIMIT 0',
  );
  const output = result.rows[0]['QUERY PLAN'][0].Plan.Output;
  for (let i = 0; i < expressions.length; i++) {
    if (!Array.isArray(output) || output[i * 2] !== output[i * 2 + 1]) mismatch(expressions[i].name);
  }
}

/** @typedef {{name:string,type:string,notNull:boolean,primaryKey:boolean,default?:string|number|boolean}} Column
 * @typedef {{columns:{expression:string,isExpression:boolean,asc:boolean,nulls:string}[],method:string,isUnique:boolean,nullsNotDistinct?:boolean,where?:string}} Index
 * @typedef {{tableTo:string,schemaTo?:string,columnsFrom:string[],columnsTo:string[],onDelete?:string,onUpdate?:string}} ForeignKey
 * @typedef {{name:string,schema:string,columns:Record<string,Column>,indexes:Record<string,Index>,foreignKeys:Record<string,ForeignKey>,compositePrimaryKeys:Record<string,{columns:string[]}>,uniqueConstraints:Record<string,{columns:string[],nullsNotDistinct:boolean}>,checkConstraints:Record<string,{value:string}>,isRLSEnabled?:boolean}} Table
 * @typedef {{tables:Record<string,Table>,enums:Record<string,{values:string[]}>,sequences?:Record<string,{increment:string,minValue:string,maxValue:string,startWith:string,cache:string,cycle:boolean}>}} Snapshot
 */
/** @param {import('pg').Client} client
 * @param {Array<{snapshot:Snapshot}>} programs
 * @param {number} count
 */
async function verifyCatalog(client, programs, count) {
  const versions = programs.map((p) => p.snapshot);
  const knownTables = new Set(versions.flatMap((v) => Object.keys(v.tables)));
  const knownEnums = new Set(versions.flatMap((v) => Object.keys(v.enums)));
  /** @type {Snapshot} */
  const target = count ? versions[count - 1] : { tables: {}, enums: {} };
  // Tracking is managed by the runner before Drizzle includes it in 0002's snapshot.
  const tracking = 'drizzle.__drizzle_migrations';
  if (!target.tables[tracking]) knownTables.delete(tracking);
  const knownSequences = new Set(versions.flatMap((v) => Object.keys(v.sequences || {})));
  if (knownSequences.size) {
    const seqs = await client.query(
      "SELECT schemaname,sequencename,increment_by,min_value,max_value,start_value,cache_size,cycle FROM pg_sequences WHERE schemaname||'.'||sequencename=ANY($1)",
      [[...knownSequences]],
    );
    const byName = new Map(seqs.rows.map((s) => [key(s.schemaname, s.sequencename), s]));
    for (const name of knownSequences) {
      const desired = target.sequences?.[name],
        row = byName.get(name);
      if (!desired) {
        if (row) mismatch(name);
        continue;
      }
      if (
        !row ||
        String(row.increment_by) !== String(desired.increment) ||
        String(row.min_value) !== String(desired.minValue) ||
        String(row.max_value) !== String(desired.maxValue) ||
        String(row.start_value) !== String(desired.startWith) ||
        String(row.cache_size) !== String(desired.cache) ||
        row.cycle !== desired.cycle
      )
        mismatch(name);
    }
  }
  const names = [...knownTables];
  const enums = await client.query(
    'SELECT n.nspname AS ns,t.typname AS name,array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels ' +
      'FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace JOIN pg_enum e ON e.enumtypid=t.oid ' +
      "WHERE n.nspname||'.'||t.typname=ANY($1) GROUP BY n.nspname,t.typname",
    [[...knownEnums]],
  );
  const actualEnums = new Map(enums.rows.map((v) => [key(v.ns, v.name), v.labels]));
  for (const name of knownEnums) {
    if (!ordered(actualEnums.get(name), target.enums[name]?.values)) mismatch(name);
  }
  const relations = await client.query(
    'SELECT n.nspname ns,c.relname name,c.relkind kind,c.relrowsecurity rls FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace ' +
      "WHERE n.nspname||'.'||c.relname=ANY($1)",
    [names],
  );
  const actual = new Map(relations.rows.map((t) => [key(t.ns, t.name), t]));
  for (const name of knownTables) {
    const expected = target.tables[name],
      found = actual.get(name);
    if (expected ? !found || found.kind !== 'r' || found.rls !== (expected.isRLSEnabled === true) : found)
      mismatch(name);
  }
  if (!count) return;
  const scoped = "n.nspname||'.'||c.relname=ANY($1)";
  const columns = await client.query(
    'SELECT n.nspname ns,c.relname tbl,a.attname name,' +
      'format_type(a.atttypid,a.atttypmod) typ,a.attnotnull nn, pg_get_expr(d.adbin,d.adrelid) def ' +
      'FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid ' +
      'LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped AND ' +
      scoped,
    [names],
  );
  const constraints = await client.query(
    'SELECT n.nspname ns,c.relname tbl,k.conname name,k.contype kind,k.convalidated valid,' +
      'k.condeferrable,k.condeferred,ix.indnullsnotdistinct,' +
      'rn.nspname targetns,r.relname target,k.confdeltype del,k.confupdtype upd,pg_get_expr(k.conbin,k.conrelid) expr,' +
      'ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY AS u(num,pos) JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=u.num ORDER BY u.pos) cols,' +
      'ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY AS u(num,pos) JOIN pg_attribute a ON a.attrelid=r.oid AND a.attnum=u.num ORDER BY u.pos) targets ' +
      'FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_constraint k ON k.conrelid=c.oid ' +
      'LEFT JOIN pg_index ix ON ix.indexrelid=k.conindid ' +
      'LEFT JOIN pg_class r ON r.oid=k.confrelid LEFT JOIN pg_namespace rn ON rn.oid=r.relnamespace WHERE ' +
      scoped,
    [names],
  );
  const indexes = await client.query(
    'SELECT n.nspname ns,c.relname tbl,ix.relname name,i.indisunique uniq,i.indisvalid valid,i.indnullsnotdistinct,' +
      'am.amname method,i.indnkeyatts keys,i.indnatts total,pg_get_expr(i.indpred,i.indrelid) expr,' +
      'ARRAY(SELECT pg_get_indexdef(ix.oid,k,true) FROM generate_series(1,i.indnkeyatts) k ORDER BY k) cols,' +
      'ARRAY(SELECT opt::int FROM unnest(i.indoption) WITH ORDINALITY o(opt,ord) ORDER BY ord) opts ' +
      'FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_index i ON i.indrelid=c.oid ' +
      'JOIN pg_class ix ON ix.oid=i.indexrelid JOIN pg_am am ON am.oid=ix.relam WHERE ' +
      scoped,
    [names],
  );
  for (const [name, t] of Object.entries(target.tables)) {
    const { schema, name: table } = t,
      ns = schema || 'public';
    const own = (row) => row.ns === ns && row.tbl === table;
    const cols = new Map(columns.rows.filter(own).map((r) => [r.name, r]));
    const allVersions = versions.map((v) => v.tables[name]).filter(Boolean);
    const managedColumns = new Set(allVersions.flatMap((v) => Object.keys(v.columns)));
    const exprs = [];
    for (const colName of managedColumns) {
      const expected = t.columns[colName],
        col = cols.get(colName);
      if (!expected) {
        if (col) mismatch(name + '.' + colName);
        continue;
      }
      if (expected.type === 'serial') {
        if (!col || col.typ !== 'integer' || col.nn !== expected.notNull || !/^nextval\('/.test(col.def))
          mismatch(name + '.' + colName);
        continue;
      }
      if (!col || columnType(col.typ) !== columnType(expected.type) || col.nn !== expected.notNull)
        mismatch(name + '.' + colName);
      if (defaultText(col.def) !== defaultText(expected.default)) {
        if (col.def == null || expected.default == null) mismatch(name + '.' + colName + '.default');
        exprs.push({
          name: name + '.' + colName + '.default',
          expected: String(expected.default) + '::' + col.typ,
          actual: col.def,
        });
      }
    }
    const local = constraints.rows.filter(own),
      byName = new Map(local.map((v) => [v.name, v]));
    const pk = local.find((v) => v.kind === 'p');
    const composite = Object.values(t.compositePrimaryKeys);
    const pkColumns = composite.length
      ? composite[0].columns
      : Object.values(t.columns)
          .filter((v) => v.primaryKey)
          .map((v) => v.name);
    // The supported Drizzle v7 constraint contract is NOT DEFERRABLE / initially immediate.
    if (!ordered(pk?.cols || [], pkColumns) || pk?.condeferrable || pk?.condeferred) mismatch(name + '.primaryKey');
    const actions = { 'no action': 'a', restrict: 'r', cascade: 'c', 'set null': 'n', 'set default': 'd' };
    const constraintKeys = new Set(
      allVersions.flatMap((v) => [
        ...Object.keys(v.foreignKeys),
        ...Object.keys(v.uniqueConstraints),
        ...Object.keys(v.checkConstraints),
      ]),
    );
    for (const constraint of constraintKeys) {
      const row = byName.get(constraint);
      const fk = t.foreignKeys[constraint],
        uq = t.uniqueConstraints[constraint],
        check = t.checkConstraints[constraint];
      if (!fk && !uq && !check) {
        if (row) mismatch(constraint);
        continue;
      }
      if (!row?.valid || row.condeferrable || row.condeferred) mismatch(constraint);
      if (
        fk &&
        (row.kind !== 'f' ||
          row.target !== fk.tableTo ||
          row.targetns !== (fk.schemaTo || 'public') ||
          !ordered(row.cols, fk.columnsFrom) ||
          !ordered(row.targets, fk.columnsTo) ||
          row.del !== actions[fk.onDelete || 'no action'] ||
          row.upd !== actions[fk.onUpdate || 'no action'])
      )
        mismatch(constraint);
      if (uq && (row.kind !== 'u' || !ordered(row.cols, uq.columns) || row.indnullsnotdistinct !== uq.nullsNotDistinct))
        mismatch(constraint);
      if (check) {
        if (row.kind !== 'c' || !row.expr) mismatch(constraint);
        exprs.push({ name: constraint, expected: check.value, actual: row.expr });
      }
    }
    const localIndexes = new Map(indexes.rows.filter(own).map((v) => [v.name, v]));
    const indexKeys = new Set(allVersions.flatMap((v) => Object.keys(v.indexes)));
    for (const index of indexKeys) {
      const idx = t.indexes[index],
        row = localIndexes.get(index);
      if (!idx) {
        if (row) mismatch(index);
        continue;
      }
      if (
        !row?.valid ||
        row.uniq !== idx.isUnique ||
        (idx.isUnique && row.indnullsnotdistinct !== (idx.nullsNotDistinct === true)) ||
        row.method !== idx.method ||
        row.keys !== row.total ||
        row.cols.length !== idx.columns.length ||
        Boolean(row.expr) !== Boolean(idx.where)
      )
        mismatch(index);
      for (let i = 0; i < idx.columns.length; i++) {
        const c = idx.columns[i],
          wantOptions = (c.asc === false ? 1 : 0) | (c.nulls === 'first' ? 2 : 0);
        if (row.opts[i] !== wantOptions) mismatch(index);
        if (c.isExpression) exprs.push({ name: index, expected: c.expression, actual: row.cols[i] });
        else if (row.cols[i] !== c.expression && row.cols[i] !== quote(c.expression)) mismatch(index);
      }
      if (idx.where) exprs.push({ name: index, expected: idx.where, actual: row.expr });
    }
    await compareExpressions(client, ns, table, exprs);
  }
}
module.exports = { verifyCatalog };
