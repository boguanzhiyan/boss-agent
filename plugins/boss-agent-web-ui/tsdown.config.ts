import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    name: '@boss-agent/owner-ui-host',
    entry: ['src/index.ts'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    fixedExtension: false,
    dts: false,
    clean: false,
    outputOptions: {
      entryFileNames: 'index.js',
    },
  },
  {
    name: '@boss-agent/owner-ui-client',
    entry: ['src/client/index.ts'],
    outDir: 'lib',
    format: ['cjs'],
    platform: 'browser',
    target: 'es2022',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: { neverBundle: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives'] },
    outputOptions: {
      entryFileNames: 'client.js',
      banner: "window.__ModuleLoader__.load({ id: '@boss-agent/owner-ui', factory: (require) => {",
      footer: 'return module.exports; } });',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  },
])
