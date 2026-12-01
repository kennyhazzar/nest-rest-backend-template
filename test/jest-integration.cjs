const { pathsToModuleNameMapper } = require('ts-jest');
const { compilerOptions } = require('../tsconfig.json');

module.exports = {
  preset: 'ts-jest',
  testEnvironment: '<rootDir>/test/setup/native-plugins.environment.cjs',
  testTimeout: 60000,
  verbose: true,
  rootDir: '../',
  roots: ['<rootDir>/test/integration'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  moduleNameMapper: {
    ...pathsToModuleNameMapper(compilerOptions.paths, { prefix: '<rootDir>/' }),
    '^@fastify/static$': '<rootDir>/test/setup/native-static.cjs',
    '^@fastify/middie$': '<rootDir>/test/setup/native-middie.cjs',
  },
  transform: {
    '^.+\\.[tj]sx?$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
  },
  testRegex: '[/\\\\]test[/\\\\]integration[/\\\\].*\\.spec\\.ts$',
  testPathIgnorePatterns: ['/node_modules/', '/dist/'],
};
