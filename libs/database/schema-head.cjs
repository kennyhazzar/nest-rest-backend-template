// Both images verify the same immutable prefix. Only the migration job ships and executes SQL.
const programs = [
  { when: 1783260000000, hash: '93ae8b81f181c8a38e2d1fdebc557aa8199d81118832c48ae921f34814654f8f' },
  { when: 1796151952952, hash: '0e5a45bd86a62d394b612b6f0b8f4b4cad3f663526d04ff60c6e62f7a283f23b' },
  { when: 1796256000000, hash: 'd4799add3d9eda85cd7a83b021284cf74b440cdb62a64290bb59ca8698354cb4' },
  { when: 1796256000001, hash: 'd1f2ab4ace428d021dca43885473c4e2cf87d4ee59fa3a05d939c65555084752' },
];
module.exports = { programs, catalogVersion: 1 };
