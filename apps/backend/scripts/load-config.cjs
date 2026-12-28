const { readProfile } = require('../../../libs/common/runtime-profile.cjs');

function loadConfig() {
  try {
    return readProfile('migrate');
  } catch (error) {
    if (error instanceof Error && error.message === 'CONFIG_FORMAT_INVALID') {
      throw new Error('MIGRATION_DATABASE_CONFIG_INVALID');
    }
    throw error;
  }
}

module.exports = { loadConfig };
