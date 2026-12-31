import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { HARNESS_COMMIT, HARNESS_TAG } from './gate0-spike-lib.mjs'

const exec = promisify(execFile)

async function git(harnessRoot, args) {
  const { stdout } = await exec('git', ['-C', harnessRoot, ...args], { maxBuffer: 2 * 1024 * 1024 })
  return stdout.trim()
}

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

export function assertDocumentContract(name, text, requiredPatterns) {
  for (const pattern of requiredPatterns) {
    if (!pattern.test(text)) throw new Error(`document-contract-failed:${name}:${String(pattern)}`)
  }
  return { name, checks: requiredPatterns.length }
}

export function assertNoForbiddenDependencies(text, source = 'inline') {
  const forbidden = [
    /~\/\.dsh\/profiles\/web\//u,
    /\/tmp\/dsh-(?:tgz|m7-packs)\//u,
    /(?:file|link):(?:\/private)?\/tmp\//u,
    /(?:file|link):\/Users\//u,
    /apps\/owner-server\/public\//u,
  ]
  const matched = forbidden.filter(pattern => pattern.test(text))
  if (matched.length) throw new Error(`forbidden-dependency:${source}:${matched.map(String).join(',')}`)
  return { source, forbiddenMatches: 0 }
}

export async function checkForbiddenDependencies(root, files = ['package.json', 'pnpm-lock.yaml']) {
  const results = []
  for (const file of files) {
    results.push(assertNoForbiddenDependencies(await readFile(join(root, file), 'utf8'), file))
  }
  return results
}

export async function candidateSourceHash(root, files) {
  const entries = []
  for (const file of [...files].sort()) entries.push([file, await sha256(join(root, file))])
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

// Reconstruct the expected tree in a disposable Git index. A reverse patch
// check alone would also accept unrelated edits to a patched file.
async function verifyHarnessPatches(root, harnessRoot, status) {
  if (status.split('\n').some(line => line.startsWith('?? '))) throw Error('harness-untracked-files')
  await git(harnessRoot, ['diff', '--cached', '--quiet', 'HEAD'])
  const scratch = await mkdtemp(join(tmpdir(), 'boss-harness-index-'))
  try {
    const env = {
      ...process.env,
      GIT_INDEX_FILE: join(scratch, 'index'),
      GIT_OBJECT_DIRECTORY: scratch,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: await git(harnessRoot, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
    }
    const run = (...args) => exec('git', ['-C', harnessRoot, ...args], { env })
    await run('read-tree', 'HEAD')
    await run('apply', '--cached', ...['harness-seatbelt', 'harness-dependencies'].map(name =>
      resolve(root, 'docker', name + '.patch')))
    await run('diff', '--quiet', '--no-ext-diff')
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

export async function checkHarnessBaseline(root, options = {}) {
  const harnessRoot = join(root, 'upstream/deepseek-harness')
  const [commit, tag, status, packageText, lockfileSha256, sourceSha256, buildSha256] = await Promise.all([
    git(harnessRoot, ['rev-parse', 'HEAD']),
    git(harnessRoot, ['describe', '--tags', '--exact-match', 'HEAD']),
    git(harnessRoot, ['status', '--porcelain', '--untracked-files=all']),
    readFile(join(harnessRoot, 'packages/bundle/web-app/package.json'), 'utf8'),
    sha256(join(harnessRoot, 'pnpm-lock.yaml')),
    sha256(join(harnessRoot, 'packages/bundle/web-app/src/index.ts')),
    sha256(join(harnessRoot, 'packages/bundle/web-app/lib/index.js')),
  ])
  if (commit !== HARNESS_COMMIT) throw new Error('harness-commit-mismatch')
  if (tag !== HARNESS_TAG) throw new Error('harness-tag-mismatch')
  if (existsSync(join(root, '.git'))) {
    const entry = await git(root, ['ls-files', '--stage', '--', 'upstream/deepseek-harness'])
    if (entry && !entry.startsWith('160000 ' + commit + ' 0\t')) throw Error('harness-gitlink-mismatch')
  }
  if (status) await verifyHarnessPatches(root, harnessRoot, status)
  const packageJson = JSON.parse(packageText)
  if (packageJson.version !== '0.1.7-rc.1' || packageJson.main !== 'lib/index.js') {
    throw new Error('harness-build-source-mismatch')
  }
  const result = {
    tag,
    commit,
    submoduleClean: !status,
    sourceState: status ? 'patched' : 'upstream',
    packageVersion: packageJson.version,
    lockfileSha256,
    sourceSha256,
    buildArtifact: 'packages/bundle/web-app/lib/index.js',
    buildSha256,
  }
  if (options.candidateFiles) result.candidateSourceHash = await candidateSourceHash(root, options.candidateFiles)
  return result
}
