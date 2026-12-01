const assert = require('node:assert/strict');
const { readFileSync, statSync } = require('node:fs');
const { isAbsolute, join, relative, resolve, sep } = require('node:path');
const { pathToFileURL } = require('node:url');
const protoLoader = require('@grpc/proto-loader');
const handlebars = require('handlebars');

const root = resolve(__dirname, '..');

/** @param {string} file */
function requireFile(file) {
  assert(statSync(file).isFile(), `Missing build artifact: ${file}`);
  return file;
}

async function main() {
  /** @typedef {{include:string,outDir:string}} Asset */
  /** @type {{compilerOptions:{assets:Asset[]},projects:Record<string,{compilerOptions:{assets?:Asset[]}}>}} */
  const nest = JSON.parse(readFileSync(join(root, 'nest-cli.json'), 'utf8'));
  const backendAssets = [
    { include: 'i18n/**/*.json', outDir: 'dist/apps/backend/apps/backend/src' },
    { include: 'options/templates/**/*.hbs', outDir: 'dist/apps/backend/apps/backend/src' },
    { include: '../../../libs/contracts/auth/*.proto', outDir: 'dist/apps/backend/libs/contracts/auth' },
  ];
  /** @param {Asset[]} assets */
  const paths = (assets) => assets.map(({ include, outDir }) => ({ include, outDir }));
  assert.deepEqual(
    paths(nest.compilerOptions.assets),
    backendAssets,
    'Default nest build/start must package the backend assets, even in a clean checkout',
  );
  assert.deepEqual(
    paths(nest.projects.backend.compilerOptions.assets ?? nest.compilerOptions.assets),
    backendAssets,
    'Named backend and default build must package identical assets',
  );
  assert.deepEqual(paths(nest.projects['auth-service'].compilerOptions.assets ?? []), [
    { include: '../../../libs/contracts/auth/*.proto', outDir: 'dist/apps/auth-service/libs/contracts/auth' },
  ]);

  for (const app of ['backend', 'auth-service']) {
    const appRoot = join(root, 'dist', 'apps', app);
    requireFile(join(appRoot, 'apps', app, 'src', 'main.js'));
    const contractModule = requireFile(join(appRoot, 'libs', 'contracts', 'auth', 'constants.js'));
    /** @type {{ resolveAuthProtoPath: () => string }} */
    const contract = require(contractModule);
    const protoPath = contract.resolveAuthProtoPath();
    const withinApp = relative(appRoot, protoPath);
    assert(!isAbsolute(withinApp) && withinApp !== '..' && !withinApp.startsWith(`..${sep}`));
    assert.equal(
      readFileSync(requireFile(protoPath), 'utf8'),
      readFileSync(join(root, 'libs', 'contracts', 'auth', 'auth.proto'), 'utf8'),
      `${app} must contain the current proto contract`,
    );
    const definition = protoLoader.loadSync(protoPath);
    assert('auth.AuthService' in definition, `${app} packaged proto must load`);
  }

  const backendSource = join(root, 'dist', 'apps', 'backend', 'apps', 'backend', 'src');
  for (const locale of ['en', 'ru']) {
    for (const namespace of ['common', 'notification', 'user', 'validation']) {
      const dictionary = requireFile(join(backendSource, 'i18n', locale, `${namespace}.json`));
      assert.equal(typeof JSON.parse(readFileSync(dictionary, 'utf8')), 'object');
    }
  }
  for (const template of ['welcome', 'notification', 'reset-password', 'magic-link-login']) {
    const file = requireFile(join(backendSource, 'options', 'templates', `${template}.hbs`));
    assert.equal(typeof handlebars.precompile(readFileSync(file, 'utf8')), 'string');
  }

  /** @type {{ default: unknown }} */
  const pretty = require(requireFile(join(backendSource, 'utils', 'pino-pretty.cjs')));
  assert.equal(typeof pretty.default, 'function');
  const gelfPath = requireFile(join(backendSource, 'utils', 'pino-gelf.mjs'));
  const gelf = await import(pathToFileURL(gelfPath).href);
  assert.equal(typeof gelf.default, 'function');
  console.log('Both app entrypoints, packaged proto, i18n, templates and CJS/ESM transports verified.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
