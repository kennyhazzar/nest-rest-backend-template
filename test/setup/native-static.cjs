// The custom environment supplies the real plugin loaded by Node.
module.exports = Reflect.get(globalThis, '__nativeFastifyPlugins').static;
