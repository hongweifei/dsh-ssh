/**
 * The client bundle of the plugin.
 *
 * The Harness loads client modules as single bundles through its own module
 * loader, so the client code is bundled here. The sources live in
 * `src/client/`; `scripts/build-client.mjs` regenerates this file.
 */
window.__ModuleLoader__.load({
  id: 'dsh-ssh',
  factory: (require) => {
    const react = require('react')
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    __DSH_SSH_INSTALL__
    const plugin = __dshSshClient.install(react)
    exports.apply = plugin.apply
    exports.inject = plugin.inject
    // The page components, so a render harness can mount them on their own.
    exports.pages = plugin.pages
    return module.exports
  },
})
