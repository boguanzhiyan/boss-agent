// Compile the pinned Harness project references in dependency order. Release
// TypeScript's program cache between batches on small Docker Desktop VMs.
const ts = require('typescript')
const { execFileSync } = require('node:child_process')
const { readFileSync, writeFileSync } = require('node:fs')
const { resolve } = require('node:path')

if (process.argv[2] === 'configure') {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  for (const face of ['host', 'client']) {
    const key = 'build:lib:' + face
    const bundle = pkg.scripts[key].split(' && ')[1]
    if (!bundle?.startsWith('tsdown ')) throw Error('Unexpected Harness build script')
    pkg.scripts[key] = 'node build-harness.cjs tsconfig.' + face + '.json && ' + bundle
  }
  writeFileSync('package.json', JSON.stringify(pkg))
} else {
  const root = resolve(process.argv[2])
  const builder = ts.createSolutionBuilder(ts.createSolutionBuilderHost(ts.sys), [root], {})
  // Only the aggregate (noEmit) checks upstream tests.
  const projects = builder.getBuildOrder().filter(file => file !== root)
  if (!projects.length) throw Error('Empty Harness build graph')
  for (let i = 0; i < projects.length; i += 55) {
    console.log('Harness', root, i + 1, 'of', projects.length)
    execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-b', '--noCheck',
      ...projects.slice(i, i + 55)], { stdio: 'inherit' })
  }
}
