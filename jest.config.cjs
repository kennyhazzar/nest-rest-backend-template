const { pathsToModuleNameMapper } = require('ts-jest');
const { compilerOptions } = require('./tsconfig.json');
module.exports = {
  preset: 'ts-jest',
  testEnvironment: '<rootDir>/test/setup/native-plugins.environment.cjs',
  testTimeout: 30000,
  verbose: true,
  rootDir: './',
  moduleFileExtensions: ['ts', 'mts', 'cts', 'tsx', 'js', 'mjs', 'cjs', 'jsx', 'json'],
  extensionsToTreatAsEsm: ['.mts'],
  moduleNameMapper: {
    ...pathsToModuleNameMapper(compilerOptions.paths, { prefix: '<rootDir>/' }),
    // Node 22 loads these real plugins natively; Jest's VM cannot require their ESM dependencies.
    '^@fastify/static$': '<rootDir>/test/setup/native-static.cjs',
    '^@fastify/middie$': '<rootDir>/test/setup/native-middie.cjs',
  },
  transform: {
    '^.+\\.[cm]?[tj]sx?$': ['ts-jest', { tsconfig: 'tsconfig.test.json', diagnostics: true }],
  },
  // Relative globs avoid escaped Windows paths, including hidden parent directories.
  testMatch: ['**/apps/**/*.spec.ts', '**/libs/**/*.spec.ts', '**/test/unit/**/*.spec.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
  collectCoverageFrom: [
    'apps/backend/src/**/*.{ts,mts,cts}',
    'apps/auth-service/src/**/*.{ts,mts,cts}',
    'libs/**/*.{ts,mts,cts}',
    '!apps/backend/src/**/*.module.ts',
    '!apps/backend/src/**/*.dto.ts',
    '!apps/backend/src/**/*.schema.ts',
    '!apps/backend/src/**/main.ts',
    '!apps/backend/src/common/drizzle/schema/**',
    '!apps/backend/src/common/drizzle/drizzle.provider.ts',
    '!apps/backend/src/options/**',
    '!apps/auth-service/src/**/*.module.ts',
    '!apps/auth-service/src/main.ts',
  ],
  coverageThreshold: { global: { lines: 85, branches: 85 } },
};
