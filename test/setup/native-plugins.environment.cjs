const { TestEnvironment } = require('jest-environment-node');
const { createRequire } = require('node:module');

// Node 22 supports these plugins' require(ESM) dependencies; Jest's VM needs Node 24.9+.
// A custom environment is loaded by Node before the test sandbox is created.
module.exports = class NativePluginsEnvironment extends TestEnvironment {
  /** @param {ConstructorParameters<typeof TestEnvironment>[0]} config
   * @param {ConstructorParameters<typeof TestEnvironment>[1]} context */
  constructor(config, context) {
    super(config, context);
    const adapterRequire = createRequire(require.resolve('@nestjs/platform-fastify'));
    Object.defineProperty(this.global, '__nativeFastifyPlugins', {
      value: Object.freeze({ static: require('@fastify/static'), middie: adapterRequire('@fastify/middie') }),
    });
  }
};
