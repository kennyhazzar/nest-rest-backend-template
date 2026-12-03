'use strict';

// Only these immutable historical files use an explicitly reviewed transaction envelope.
const legacyPrograms = [
  {
    idx: 0,
    tag: '0000_initial',
    when: 1783260000000,
    sha256: '93ae8b81f181c8a38e2d1fdebc557aa8199d81118832c48ae921f34814654f8f',
    chunkCount: 130,
    executeInclusive: [0, 129],
  },
  {
    idx: 1,
    tag: '0001_auth_sessions',
    when: 1796151952952,
    sha256: '0e5a45bd86a62d394b612b6f0b8f4b4cad3f663526d04ff60c6e62f7a283f23b',
    chunkCount: 33,
    executeInclusive: [1, 31],
  },
];

module.exports = { legacyPrograms };
