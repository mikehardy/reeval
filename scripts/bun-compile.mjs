// Checks that `bun build --compile` still makes a working, standalone reeval from dist/. reeval
// runs on Node; binary.yml builds these binaries in CI. Needs bun on PATH and `pnpm build` first.
//
//   node scripts/bun-compile.mjs
//   node scripts/bun-compile.mjs --target bun-linux-arm64 --outfile out/reeval-linux-arm64
//
// It writes packages/reeval/reeval (gitignored), or --outfile, with reeval's own files embedded
// (package.json, docker/, bin/, assets/, skills/, dist/bridge, jiti's Babel build
// and the bundled dependencies' versions). For this machine's target it then copies it into an
// empty directory and runs examples/with-skill-lift with it, in a copy with no node_modules,
// and with Node, and compares them. With Docker running and the sandbox images built, it also
// runs one egress fixture in Docker with it. Another --target is only compiled; --no-check skips
// the checks.
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, stripVTControlCharacters } from 'node:util'

const { values: args } = parseArgs({
  options: {
    target: { type: 'string' },
    outfile: { type: 'string' },
    'no-check': { type: 'boolean', default: false },
  },
})
const native = `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`
const target = args.target ?? native
// A -musl or -baseline target runs here too, but the checks run only the build for this machine.
const runsHere = target === native

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = join(root, 'packages/reeval')
const cli = join(pkg, 'dist/cli.js')
const exe = target.includes('windows') ? 'reeval.exe' : 'reeval'
const binary = args.outfile ? resolve(args.outfile) : join(pkg, exe)

const fail = (message) => {
  console.error(`bun-compile: ${message}`)
  process.exit(1)
}
const sh = (command, args, options = {}) =>
  spawnSync(command, args, { encoding: 'utf8', windowsHide: true, ...options })

const bun = sh('bun', ['--version'])
if (bun.status !== 0) fail('bun is not on PATH (https://bun.sh)')
if (!existsSync(cli)) fail('no dist/cli.js: run pnpm build first')

// What the binary embeds, laid out as in the package; src/root.ts finds it there when compiled.
const stage = mkdtempSync(join(tmpdir(), 'reeval-bun-stage-'))
const own = ['package.json', 'docker', 'bin', 'assets', 'skills', 'dist/bridge']
if (existsSync(join(pkg, 'dist/image-digests.json'))) own.push('dist/image-digests.json')
for (const path of own) cpSync(join(pkg, path), join(stage, path), { recursive: true })
const require = createRequire(join(pkg, 'package.json'))
const jiti = dirname(require.resolve('jiti/package.json'))
mkdirSync(join(stage, 'vendor/jiti'), { recursive: true })
cpSync(join(jiti, 'dist/babel.cjs'), join(stage, 'vendor/jiti/babel.cjs'))
cpSync(join(jiti, 'dist/jiti.cjs'), join(stage, 'vendor/jiti/jiti.cjs'))
const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
const versions = Object.fromEntries(
  Object.keys(manifest.dependencies).map((name) => [
    name,
    JSON.parse(readFileSync(join(pkg, 'node_modules', name, 'package.json'), 'utf8')).version,
  ]),
)
writeFileSync(join(stage, 'versions.json'), `${JSON.stringify(versions, null, 2)}\n`)

// An asset directory keeps its path from its parent, so dist/ goes in whole (it's staged with
// only the bridge). The build runs through Bun.build, not `bun build`, for the plugin: Ink's
// DEV-only devtools module imports react-devtools-core, an optional peer that isn't installed,
// and an --external of it would be hoisted into an import every command fails on. Ink loads
// that module only when the package resolves, which the empty stand-in never lets it reach.
const assets = [
  'package.json',
  'docker',
  'bin',
  'assets',
  'skills',
  'dist',
  'vendor',
  'versions.json',
]
const script = join(stage, 'build.mjs')
writeFileSync(
  script,
  `const [cli, target, outfile, assets] = JSON.parse(process.argv[2])
const devtools = {
  name: 'no-react-devtools',
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({ path: 'react-devtools-core', namespace: 'stub' }))
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default {}', loader: 'js' }))
  },
}
const built = await Bun.build({
  entrypoints: [cli],
  plugins: [devtools],
  // What \`bun build --compile\` implies.
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  compile: {
    target,
    outfile,
    assets,
    // reeval reads .env files itself, in its own order; the executable mustn't load them first.
    autoloadDotenv: false,
    autoloadBunfig: false,
    autoloadPackageJson: true,
  },
})
for (const log of built.logs) console.error(String(log))
process.exit(built.success ? 0 : 1)
`,
)
const built = sh('bun', [script, JSON.stringify([cli, target, resolve(binary), assets])], {
  cwd: stage,
  stdio: 'inherit',
})
rmSync(stage, { recursive: true, force: true })
if (built.status !== 0) fail('bun build --compile failed')
if (args['no-check'] || !runsHere) {
  console.log(`bun-compile: ${binary} (${target}), not checked`)
  process.exit(0)
}

// The binary alone, in an empty directory, with its own cache for what it copies out of itself.
const alone = mkdtempSync(join(tmpdir(), 'reeval-bun-alone-'))
cpSync(binary, join(alone, exe))
const cache = join(alone, 'cache')

/** A copy of `dir` outside the repo; with `link`, importing reeval as `reeval` from here. */
function project(dir, link) {
  const copy = mkdtempSync(join(tmpdir(), 'reeval-bun-'))
  cpSync(dir, copy, {
    recursive: true,
    filter: (src) => !/[/\\](node_modules|\.reeval)([/\\]|$)/.test(src.slice(dir.length)),
  })
  // An example imports the shared ../agents.ts; a copy takes its own, as the README says, here
  // through an `imports` map and in a package scope of its own, which both runtimes have to record.
  const agents = join(dir, '../agents.ts')
  if (existsSync(agents)) {
    mkdirSync(join(copy, 'shared'))
    cpSync(agents, join(copy, 'shared/agents.ts'))
    writeFileSync(join(copy, 'shared/package.json'), '{ "type": "module" }\n')
    const manifest = join(copy, 'package.json')
    const json = JSON.parse(readFileSync(manifest, 'utf8'))
    json.imports = { '#agents': './shared/agents.ts', '#seed': './shared/seed.ts' }
    writeFileSync(join(copy, 'shared/seed.ts'), 'export const SEED: number = 1\n')
    // The loader checks the tsconfig.json an eval file is under, which neither runtime records.
    writeFileSync(join(copy, 'tsconfig.json'), '{ "extends": "./shared/tsconfig.base.json" }\n')
    writeFileSync(
      join(copy, 'shared/tsconfig.base.json'),
      '{ "compilerOptions": { "strict": true, "paths": { "#seed": ["./seed.ts"] } } }\n',
    )
    writeFileSync(manifest, JSON.stringify(json, null, 2))
    const config = join(copy, 'reeval.config.ts')
    writeFileSync(config, readFileSync(config, 'utf8').replace("'../agents.ts'", "'#agents'"))
    // An eval file loads asynchronously, apart from the config, and a module importing nothing
    // is one Bun could load itself.
    for (const file of readdirSync(copy).filter((f) => f.endsWith('.eval.ts'))) {
      const path = join(copy, file)
      writeFileSync(path, `import '#seed'\n${readFileSync(path, 'utf8')}`)
    }
  }
  if (link) {
    mkdirSync(join(copy, 'node_modules'))
    symlinkSync(pkg, join(copy, 'node_modules/reeval'), 'dir')
  }
  return copy
}

const node = (cwd, args, env) =>
  sh(process.execPath, [cli, ...args], { cwd, env: { ...process.env, ...env } })
const compiled = (cwd, args, env) =>
  sh(join(alone, exe), args, { cwd, env: { ...process.env, XDG_CACHE_HOME: cache, ...env } })
/** The tally on the run's `Done in …` line, without the time, e.g. `2 evals · 1 passed · 1 failed gate (allPass)`. */
const outcome = (r) =>
  stripVTControlCharacters(r.stdout + r.stderr)
    .split('\n')
    .filter((l) => l.startsWith('Done in '))
    .at(-1)
    ?.replace(/^Done in [^·]+· /, '')
    .trim()
const planned = (r) =>
  JSON.parse(r.stdout).evals.map((e) => `${e.file} › ${e.name} ${JSON.stringify(e.cells ?? [])}`)
const why = (r) => (r.status === 0 ? '' : (r.stderr || r.stdout).trim().slice(-600))

const checks = []
const check = (name, ok, detail = '') => {
  checks.push(ok)
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`)
}

console.log(`bun ${bun.stdout.trim()}, ${binary}`)
const version = compiled(alone, ['--version'])
check('reeval --version', version.stdout.trim() === manifest.version, why(version))

const withNode = project(join(root, 'examples/with-skill-lift'), true)
const example = project(join(root, 'examples/with-skill-lift'), false)
const planNode = node(withNode, ['run', '--dry-run', '--json'])
const planBin = compiled(example, ['run', '--dry-run', '--json'])
check(
  'the same plan, with no node_modules',
  planBin.status === 0 && JSON.stringify(planned(planBin)) === JSON.stringify(planned(planNode)),
  why(planBin),
)
const inputs = (r) => JSON.stringify(r.status === 0 ? JSON.parse(r.stdout).inputs : null)
check('the same inputs', inputs(planBin) === inputs(planNode), `${inputs(planBin)}`)
const planBinInstalled = compiled(withNode, ['run', '--dry-run', '--json'])
check(
  'the same inputs with reeval installed',
  inputs(planBinInstalled) === inputs(planNode),
  inputs(planBinInstalled),
)
const runNode = node(withNode, ['run'])
const runBin = compiled(example, ['run'])
check(
  'the same run',
  outcome(runBin) !== undefined &&
    runBin.status === runNode.status &&
    outcome(runBin) === outcome(runNode),
  outcome(runBin) ?? (runBin.stdout + runBin.stderr).trim().slice(-600),
)
// Each runtime runs the other's bundle. Node's extracts under withNode, whose node_modules has reeval.
const nodeBundle = join(alone, 'node.bundle.tar.gz')
const binBundle = join(alone, 'bin.bundle.tar.gz')
const bundled = [
  node(withNode, ['bundle', '--out', nodeBundle]),
  compiled(example, ['bundle', '--out', binBundle]),
]
mkdirSync(join(withNode, 'tmp'))
for (const [name, r] of [
  ["the compiled reeval runs Node's bundle", compiled(alone, ['run', '--bundle', nodeBundle])],
  [
    "Node runs the compiled reeval's bundle",
    node(withNode, ['run', '--bundle', binBundle], { TMPDIR: join(withNode, 'tmp') }),
  ],
]) {
  check(
    name,
    bundled.every((b) => b.status === 0) &&
      r.status === runNode.status &&
      outcome(r) === outcome(runNode),
    outcome(r) ?? why(bundled.find((b) => b.status !== 0) ?? r),
  )
}
// A .env the config loads is an input on both runtimes: listed in the plan, named in the bundle's
// summary, and its values held out of what a bundle carries.
const LABEL = 'bun-compile-widget-label'
const withEnvNode = project(join(root, 'examples/with-skill-lift'), true)
const withEnv = project(join(root, 'examples/with-skill-lift'), false)
for (const dir of [withEnvNode, withEnv])
  writeFileSync(join(dir, '.env'), `WIDGET_LABEL=${LABEL}\n`)
const envInputs = (r) =>
  r.status === 0 ? JSON.parse(r.stdout).inputs.filter((i) => i.kind === 'env-file') : null
const envPlanNode = envInputs(node(withEnvNode, ['run', '--dry-run', '--json']))
const envPlanBin = envInputs(compiled(withEnv, ['run', '--dry-run', '--json']))
check(
  'a .env as an input',
  envPlanBin?.length === 1 && JSON.stringify(envPlanBin) === JSON.stringify(envPlanNode),
  JSON.stringify(envPlanBin),
)
const envBundled = compiled(withEnv, ['bundle', '--out', join(alone, 'env.bundle.tar.gz')])
check(
  'the bundle names the .env it leaves out',
  envBundled.status === 0 && envBundled.stdout.includes('left out .env (WIDGET_LABEL)'),
  why(envBundled) || envBundled.stdout.trim(),
)
const math = join(withEnv, 'project/src/math.js')
writeFileSync(math, `${readFileSync(math, 'utf8')}// ${LABEL}\n`)
const leaked = compiled(withEnv, ['bundle', '--out', join(alone, 'leak.bundle.tar.gz')])
check(
  'a bundle refuses a file holding a .env value',
  leaked.status !== 0 &&
    (leaked.stderr + leaked.stdout).includes(
      'project/src/math.js: holds the value of WIDGET_LABEL',
    ),
  (leaked.stderr + leaked.stdout).trim().slice(-600),
)
for (const dir of [withEnvNode, withEnv]) rmSync(dir, { recursive: true, force: true })

const query = compiled(example, ['query', 'effort', '--json'])
check('reeval query (node:sqlite)', query.status === 0, why(query))

const docker = sh('docker', ['image', 'inspect', 'reeval-sandbox-base:latest'])
if (docker.status === 0) {
  // The egress gateway and a Docker trial: the lands eval passes and its canary fails.
  const fixture = project(join(pkg, 'test/features/egress/blocked-host-recorded'), false)
  const r = compiled(fixture, ['run'], { REEVAL_FIXTURE_SANDBOX: 'docker' })
  check(
    'a Docker trial behind the gateway',
    r.status === 1 && outcome(r) === '2 evals · 1 passed · 1 failed gate (allPass)',
    outcome(r) ?? why(r),
  )
  rmSync(fixture, { recursive: true, force: true })
} else console.log('skip a Docker trial: no Docker, or no sandbox images (reeval image build)')
const copied = existsSync(cache) ? readdirSync(join(cache, 'reeval')).sort() : []
check('what it copied out of itself', copied.length > 0, copied.join(', '))

for (const dir of [withNode, example, alone]) rmSync(dir, { recursive: true, force: true })
if (checks.includes(false)) fail('the compiled reeval differs from Node')
console.log(`bun-compile: ${binary} works on its own`)
