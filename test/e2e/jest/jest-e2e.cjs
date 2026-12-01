/* eslint-disable */
const { pathsToModuleNameMapper } = require('ts-jest');
const { compilerOptions } = require('../../../tsconfig.json');

module.exports = {
  preset: 'ts-jest',
  testEnvironment: '<rootDir>/test/setup/native-plugins.environment.cjs',
  testTimeout: 120000,
  verbose: true,
  // rootDir at repo root so @/ alias resolves to apps/backend/src
  rootDir: '../../../',
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  moduleNameMapper: {
    ...pathsToModuleNameMapper(compilerOptions.paths, { prefix: '<rootDir>/' }),
    '^@fastify/static$': '<rootDir>/test/setup/native-static.cjs',
    '^@fastify/middie$': '<rootDir>/test/setup/native-middie.cjs',
  },
  transform: {
    '^.+\\.[tj]sx?$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  testMatch: ['**/test/e2e/**/*.e2e-spec.ts'],
  setupFilesAfterEnv: ['<rootDir>/test/e2e/jest/jest.setup.ts'],
  testPathIgnorePatterns: ['<rootDir>/node_modules/', '<rootDir>/dist/'],
};
