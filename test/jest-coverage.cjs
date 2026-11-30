const config = require('../jest.config.cjs');
// Reporting is separate from the unchanged strict objective in jest.config.cjs.
// scripts/coverage.cjs enforces the component baseline or the strict target.
module.exports = { ...config, rootDir: require('node:path').resolve(__dirname, '..'), coverageThreshold: undefined };
