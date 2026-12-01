// The custom environment supplies the adapter's exact real plugin loaded by Node.
module.exports = Reflect.get(globalThis, '__nativeFastifyPlugins').middie;
