// The CLI's parser (commander, driven by src/cli-spec.ts): every command's help against a golden
// file, every flag of every command parsed, and every kind of bad command line exiting 2.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { parseCli } from '../src/cli-parse.ts'
import {
  COMMANDS,
  commandHelpText,
  FLAGS,
  type FlagName,
  GLOBAL,
  helpText,
  TAGLINE,
} from '../src/cli-spec.ts'
import { UsageError } from '../src/config.ts'
import { homeScreen, homeStatus } from '../src/home.ts'
import { fakeConfig, pkgRoot, project, runCli } from './helpers.ts'

const GOLDEN = join(pkgRoot, 'test/fixtures/cli/help.golden.txt')
const { version } = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))

/** Every command path with its spec: `run`, `studio`, `image build`, … */
const PATHS = Object.entries(COMMANDS).flatMap(([name, spec]) => [
  ...(spec.groupOnly ? [] : [{ path: [name], spec }]),
  ...Object.entries(spec.sub ?? {}).map(([sub, s]) => ({ path: [name, sub], spec: s })),
])

const usage = (argv: string[], message: RegExp) =>
  assert.throws(
    () => parseCli(argv),
    (e: unknown) => e instanceof UsageError && message.test(e.message),
    argv.join(' '),
  )

describe('cli', () => {
  test('reeval --help matches the golden file', () => {
    // As console.log prints it.
    const text = `${helpText('VERSION')}\n`
    if (process.env.REEVAL_UPDATE_SNAPSHOTS) writeFileSync(GOLDEN, text)
    assert.equal(text, readFileSync(GOLDEN, 'utf8'))
  })

  test('every command prints its own help with --help and -h, exit 0', async () => {
    const p = await project('cli-help', { 'reeval.config.ts': fakeConfig() })
    const golden = readFileSync(GOLDEN, 'utf8').replace('reeval VERSION', `reeval ${version}`)
    const lines = [[], ...PATHS.map((c) => c.path), ['image'], ['cloud']]
    const calls = lines.flatMap((path) => ['--help', '-h'].map((flag) => ({ path, flag })))
    // At most four at a time: a burst of dozens on a small macOS runner can leave one silent past
    // runCli's idle timeout.
    let next = 0
    let failed = false
    await Promise.all(
      Array.from({ length: Math.min(4, availableParallelism()) }, async () => {
        for (let call = calls[next++]; call && !failed; call = calls[next++]) {
          const { path, flag } = call
          try {
            const r = await runCli(p.dir, [...path, flag])
            const expected = path.length ? `${commandHelpText(version, path)}\n` : golden
            assert.equal(r.code, 0, `reeval ${path.join(' ')} ${flag}: ${r.stderr}`)
            assert.equal(r.stdout, expected, `reeval ${path.join(' ')} ${flag}`)
          } catch (error) {
            failed = true
            throw error
          }
        }
      }),
    )
  })

  test('a command help names only that command, and a group lists its subcommands', () => {
    const build = commandHelpText('V', ['image', 'build'])
    assert.match(build, /^Usage: reeval image build \[filter\.\.\.\] \[options\]$/m)
    assert.match(build, /--force/)
    assert.doesNotMatch(build, /reeval (run|init)\b/)
    assert.doesNotMatch(build, /Exit codes|--config|latest~N/)
    assert.doesNotMatch(build, /image (list|clean)/)
    const image = commandHelpText('V', ['image'])
    assert.match(image, /^Usage: reeval image <command>$/m)
    for (const sub of ['build', 'list']) {
      assert.match(image, new RegExp(`^ {2}${sub} \\[filter\\.\\.\\.\\] +\\S`, 'm'))
    }
    assert.match(image, /^ {2}clean +Delete /m)
    assert.doesNotMatch(image, /--older-than/)
    assert.match(commandHelpText('V', ['image', 'clean']), /--older-than <duration>/)
    const cloud = commandHelpText('V', ['cloud'])
    assert.match(cloud, /^ {2}secrets set <name> +Set /m)
    assert.match(cloud, /^ {2}run cancel <run> +Cancel /m)
    const studio = commandHelpText('V', ['studio'])
    assert.match(studio, /^Usage: reeval studio \[run\] \[options\]$/m)
    assert.match(studio, /--no-open/)
    assert.doesNotMatch(studio, /\bshare\b/)
    assert.doesNotMatch(studio, /--no-token|--revoke/)
    assert.equal(commandHelpText('V', ['run', 'greet']), commandHelpText('V', ['run']))
    assert.equal(commandHelpText('V', ['bogus']), helpText('V'))
  })

  test('reeval --help lists commands only, one row each, under their groups', () => {
    const help = helpText('V')
    assert.match(help, /^Get started:\n {2}init \[dir\] +Create a reeval project$/m)
    assert.match(help, /^Images:\n {2}image +Build, list and clean sandbox images$/m)
    assert.doesNotMatch(help, /^ {4}-/m, 'no flags but the global ones')
    assert.doesNotMatch(help, /image build|studio share/)
  })

  test('hidden commands and flags stay out of help but still parse and print their own', () => {
    const help = helpText('V')
    for (const name of ['login', 'logout', 'whoami', 'link', 'cloud', 'bundle']) {
      assert.ok(COMMANDS[name]?.hidden, name)
      assert.doesNotMatch(help, new RegExp(`^ {2}${name}\\b`, 'm'), name)
      assert.match(commandHelpText('V', [name]), new RegExp(`^Usage: reeval ${name}\\b`, 'm'), name)
    }
    assert.doesNotMatch(help, /\bshare\b/)
    assert.ok(COMMANDS.studio?.sub?.share?.hidden, 'studio share')
    assert.doesNotMatch(commandHelpText('V', ['studio']), /\bshare\b/)
    assert.match(commandHelpText('V', ['studio', 'share']), /^Usage: reeval studio share\b/m)
    const run = commandHelpText('V', ['run'])
    for (const flag of ['--cloud', '--download', '--bundle', '--local']) {
      assert.doesNotMatch(run, new RegExp(`${flag}\\b`), flag)
    }
    assert.doesNotMatch(commandHelpText('V', ['explain']), /--push\b/)
    assert.doesNotMatch(commandHelpText('V', ['attach']), /--download|--profile/)
    assert.doesNotMatch(commandHelpText('V', ['clean']), /--bundles/)
    assert.match(commandHelpText('V', ['clean']), /--staging/)
    assert.deepEqual(parseCli(['run', '--cloud', '--download', '--local']).values, {
      cloud: true,
      download: true,
      local: true,
    })
    assert.deepEqual(parseCli(['explain', '--save', '--push']).values, { save: true, push: true })
    assert.deepEqual(parseCli(['studio', 'share', '--public']), {
      positionals: ['studio', 'share'],
      values: { public: true },
    })
    assert.deepEqual(parseCli(['clean', '--bundles']).values, { bundles: true })
    assert.deepEqual(parseCli(['cloud', 'secrets', 'list', '--json']).positionals, [
      'cloud',
      'secrets',
      'list',
    ])
    assert.deepEqual(parseCli(['bundle', '--out', 'x.tar.gz']).values, { out: 'x.tar.gz' })
  })

  test('only the commands that take a run say how to name one', () => {
    const ref = /^A run is latest, latest~N, /m
    for (const path of [['show'], ['diff'], ['explain'], ['studio'], ['studio', 'share']]) {
      assert.match(commandHelpText('V', path), ref, path.join(' '))
    }
    for (const path of [['run'], ['doctor'], ['image', 'build'], ['query']]) {
      assert.doesNotMatch(commandHelpText('V', path), ref, path.join(' '))
    }
    assert.doesNotMatch(helpText('V'), /latest~N|Exit codes/)
    assert.match(helpText('V'), /^Global options:\n {2}--config <path> /m)
  })

  test('help, the home screen and the package describe reeval in the same words', () => {
    const status = { signedIn: null, project: null, config: false }
    const home = homeScreen('V', status, { tty: false, color: false, columns: 80 })
    assert.equal(home.split('\n')[1], TAGLINE)
    assert.ok(helpText('V').startsWith(`reeval V — ${TAGLINE}\n`))
    assert.ok(commandHelpText('V', ['run']).startsWith(`reeval V — ${TAGLINE}\n`))
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'))
    assert.equal(pkg.description, TAGLINE)
  })

  test('the home screen shows the mark only on a wide enough terminal', () => {
    const status = { signedIn: { email: 'ada@example.com' }, project: 'prj_1', config: false }
    const wide = homeScreen('1.2.3', status, { tty: true, color: false, columns: 100 })
    assert.match(wide, /^███ .* {4}reeval v1\.2\.3$/m)
    assert.match(wide, /^███ .* {4}Evaluation harness for SDKs, CLIs, MCP servers, and docs\.$/m)
    assert.match(wide, /^ {2}Signed in as ada@example\.com\n {2}Linked to project prj_1$/m)
    assert.match(wide, /^ {2}reeval doctor {4}Check your environment setup$/m)
    assert.match(wide, /\nRun reeval --help to see every command$/)
    for (const term of [
      { tty: true, color: false, columns: 80 },
      { tty: false, color: false, columns: 200 },
    ]) {
      const plain = homeScreen('1.2.3', status, term)
      assert.doesNotMatch(plain, /█/)
      assert.match(
        plain,
        /^reeval v1\.2\.3\nEvaluation harness for SDKs, CLIs, MCP servers, and docs\.\n/,
      )
    }
    assert.match(wide, /^\n {8}▄▄████▄▄\n/)
    assert.ok(!wide.includes('\x1b['))
    const painted = (depth?: 4 | 8 | 24) =>
      homeScreen('1.2.3', status, { tty: true, color: true, columns: 100, depth })
    const lines = (depth?: 4 | 8 | 24) => painted(depth).split('\n')
    assert.equal(lines(24)[0], '')
    assert.equal(lines(24)[1], '\x1b[38;2;99;208;189m        ▄▄████▄▄\x1b[39m')
    assert.equal(lines(8)[1], '\x1b[38;5;79m        ▄▄████▄▄\x1b[39m')
    assert.equal(lines()[1], '\x1b[36m        ▄▄████▄▄\x1b[39m')
    assert.ok(lines(24).includes('  \x1b[38;2;190;190;190mSigned in as ada@example.com\x1b[39m'))
    assert.ok(lines(8).includes('  \x1b[38;5;250mLinked to project prj_1\x1b[39m'))
    assert.ok(lines().includes('  \x1b[2mLinked to project prj_1\x1b[22m'))
    assert.ok(lines(24).includes('  reeval doctor    \x1b[2mCheck your environment setup\x1b[22m'))
    const term = { tty: false, color: false, columns: 80 }
    const token = homeScreen('1', { ...status, signedIn: { token: true } }, term)
    assert.match(token, /^ {2}Signed in with REEVAL_TOKEN$/m)
    const all = () => true
    const noEmail = homeScreen('1', { ...status, signedIn: { email: null } }, term, all)
    assert.match(noEmail, /^ {2}Signed in {8}reeval whoami$/m)
    assert.match(
      homeScreen('1', { ...status, signedIn: { email: null } }, term),
      /^ {2}Signed in$/m,
    )
    assert.doesNotMatch(wide, /reeval login/)
    const signedOut = { signedIn: null, project: null, config: false }
    const listed = homeScreen('1', signedOut, term, all)
    assert.match(listed, /^ {2}reeval login +Sign in/m)
    assert.match(listed, /^ {2}Not signed in +reeval login\n {2}No project linked +reeval link$/m)
    const hidden = homeScreen('1', signedOut, term)
    assert.doesNotMatch(hidden, /login|whoami|link|signed in/i)
    assert.match(
      hidden,
      /^Evaluation harness for SDKs, CLIs, MCP servers, and docs\.\n\nTry next\n/m,
    )
  })

  test('the home screen reads the linked project, and a --config that does not exist as none', async () => {
    const p = await project('cli-home-missing', {})
    const cwd = process.cwd()
    process.chdir(p.dir)
    try {
      const status = await homeStatus('nope.ts', { XDG_CONFIG_HOME: p.dir })
      assert.deepEqual(status, { signedIn: null, project: null, config: false })
      writeFileSync(join(p.dir, 'reeval.config.ts'), fakeConfig())
      mkdirSync(join(p.dir, '.reeval'))
      const link = join(p.dir, '.reeval/project.json')
      writeFileSync(link, JSON.stringify({ orgId: 'org_1', projectId: 'proj_1' }))
      assert.equal(
        (await homeStatus('reeval.config.ts', { XDG_CONFIG_HOME: p.dir })).project,
        'proj_1',
      )
      writeFileSync(
        link,
        JSON.stringify({ orgId: 'org_1', projectId: 'proj_1', projectName: 'Web app' }),
      )
      assert.equal(
        (await homeStatus('reeval.config.ts', { XDG_CONFIG_HOME: p.dir })).project,
        'Web app',
      )
    } finally {
      process.chdir(cwd)
    }
  })

  test('reeval alone prints the home screen and exits 0; --version prints the version', async () => {
    const p = await project('cli-bare', { 'reeval.config.ts': fakeConfig() })
    const bare = await runCli(p.dir, [], { env: { XDG_CONFIG_HOME: p.dir } })
    assert.equal(bare.code, 0, bare.stderr)
    assert.equal(
      bare.stdout,
      `reeval v${version}
Evaluation harness for SDKs, CLIs, MCP servers, and docs.

Try next
  reeval run       Run the evals
  reeval show      The latest run's results
  reeval studio    Browse your runs in the studio
  reeval doctor    Check your environment setup

Run reeval --help to see every command
`,
    )
    for (const argv of [['--version'], ['run', '--version'], ['--version', '--help']]) {
      const r = await runCli(p.dir, argv)
      assert.equal(r.code, 0, argv.join(' '))
      assert.equal(r.stdout, `${version}\n`, argv.join(' '))
    }
  })

  test('every flag of every command parses, long, short and with =', () => {
    for (const { path, spec } of PATHS) {
      for (const flag of [...spec.flags, ...GLOBAL] as FlagName[]) {
        const s = FLAGS[flag] as { type: string; short?: string; multiple?: boolean }
        const name = `${path.join(' ')} --${flag}`
        const forms =
          s.type === 'string'
            ? s.optional
              ? [[`--${flag}`], [`--${flag}`, 'x'], [`--${flag}=x`]]
              : [[`--${flag}`, 'x'], [`--${flag}=x`]]
            : [[`--${flag}`], ...(s.short ? [[`-${s.short}`]] : [])]
        for (const form of forms) {
          const expected = s.type === 'string' ? (form.join('').includes('x') ? 'x' : '') : true
          const { values, positionals } = parseCli([...path, ...form])
          assert.deepEqual(positionals, path, name)
          assert.deepEqual(values, { [flag]: s.multiple ? [expected] : expected }, name)
        }
      }
    }
  })

  test('repeated flags, globals anywhere, filters and --', () => {
    assert.deepEqual(parseCli(['run', '-vv']).values, { verbose: [true, true] })
    assert.deepEqual(parseCli(['run', '-v', '--verbose', '-v']).values.verbose, [true, true, true])
    assert.deepEqual(parseCli(['run', '--tag', 'a', '--tag=!b']).values.tag, ['a', '!b'])
    assert.deepEqual(parseCli(['--config', 'c.ts', 'run', '--dry-run']), {
      positionals: ['run'],
      values: { config: 'c.ts', 'dry-run': true },
    })
    assert.deepEqual(parseCli(['run', 'a', '--trials', '2', 'b', '--config=c.ts']), {
      positionals: ['run', 'a', 'b'],
      values: { trials: '2', config: 'c.ts' },
    })
    assert.deepEqual(parseCli(['run', '--', '--odd', 'x']).positionals, ['run', '--odd', 'x'])
    assert.deepEqual(parseCli(['query', 'select 1']).positionals, ['query', 'select 1'])
    const sql = '-- fix rate\nSELECT 1'
    assert.deepEqual(parseCli(['query', sql]), { positionals: ['query', sql], values: {} })
    assert.deepEqual(parseCli(['query', '--json', sql, '--rebuild']), {
      positionals: ['query', sql],
      values: { json: true, rebuild: true },
    })
    assert.deepEqual(parseCli(['--config', 'c.ts', 'query', sql, '--schema']), {
      positionals: ['query', sql],
      values: { config: 'c.ts', schema: true },
    })
    assert.deepEqual(parseCli(['query', '-- one line, no newline']).positionals, [
      'query',
      '-- one line, no newline',
    ])
    assert.deepEqual(parseCli(['query', '--json', '--', sql]), {
      positionals: ['query', sql],
      values: { json: true },
    })
    assert.deepEqual(parseCli(['diff', 'a', 'b']).positionals, ['diff', 'a', 'b'])
    assert.deepEqual(parseCli(['image', 'build', 'x', 'y', '--dry-run']), {
      positionals: ['image', 'build', 'x', 'y'],
      values: { 'dry-run': true },
    })
    assert.deepEqual(parseCli(['image', 'build', 'x', '--suite', 'nightly', '--dry-run']), {
      positionals: ['image', 'build', 'x'],
      values: { suite: 'nightly', 'dry-run': true },
    })
    assert.deepEqual(parseCli(['run', '-s', 'smoke']), {
      positionals: ['run'],
      values: { suite: 'smoke' },
    })
    assert.deepEqual(parseCli(['run', '--no-suite']), {
      positionals: ['run'],
      values: { 'no-suite': true },
    })
    assert.deepEqual(
      parseCli(['image', 'clean', '--provider', 'boat', '--older-than', '14d', '--all']),
      {
        positionals: ['image', 'clean'],
        values: { provider: 'boat', 'older-than': '14d', all: true },
      },
    )
    assert.deepEqual(parseCli(['image', 'list', '--json']), {
      positionals: ['image', 'list'],
      values: { json: true },
    })
    assert.deepEqual(
      parseCli(['cloud', 'secrets', 'set', 'K', '--host', 'a.example', '--host=b.example']),
      {
        positionals: ['cloud', 'secrets', 'set', 'K'],
        values: { host: ['a.example', 'b.example'] },
      },
    )
    assert.deepEqual(parseCli(['cloud', 'provider', '--project', 'web', 'set', 'openai']), {
      positionals: ['cloud', 'provider', 'set', 'openai'],
      values: { project: 'web' },
    })
    assert.deepEqual(parseCli(['cloud', 'secrets', 'list', '--org=acme', '--project', 'web']), {
      positionals: ['cloud', 'secrets', 'list'],
      values: { org: 'acme', project: 'web' },
    })
    usage(['cloud', 'provider', 'set', 'openai', '--project'], /--project/)
    assert.deepEqual(parseCli(['link', '--org', 'acme', '--project=web', '-y']), {
      positionals: ['link'],
      values: { org: 'acme', project: 'web', yes: true },
    })
    usage(['cloud', 'provider', 'set', 'openai', '--host', 'x'], /--host/)
    assert.deepEqual(parseCli(['studio', '--no-open', '--no-scratch']).values, {
      'no-open': true,
      'no-scratch': true,
    })
    assert.deepEqual(parseCli(['explain', '--vs', 'none']).values, { vs: 'none' })
    assert.deepEqual(parseCli(['mcp', '--http', '--port', '4990', '--token', 't']), {
      positionals: ['mcp'],
      values: { http: true, port: '4990', token: 't' },
    })
    // --events takes no value, so a filter after it stays a filter, never a file it writes over.
    assert.deepEqual(parseCli(['run', '--events', 'evals/x.eval.ts']), {
      positionals: ['run', 'evals/x.eval.ts'],
      values: { events: true },
    })
    assert.deepEqual(parseCli(['run', '--events-file', 'e.ndjson', '--events-url', 'http://x/e']), {
      positionals: ['run'],
      values: { 'events-file': 'e.ndjson', 'events-url': 'http://x/e' },
    })
    assert.deepEqual(parseCli(['attach', 'run-1', '--ui', 'agent']), {
      positionals: ['attach', 'run-1'],
      values: { ui: 'agent' },
    })
  })

  test('commands the dispatcher reports stay positionals', () => {
    assert.deepEqual(parseCli([]), { positionals: [], values: {} })
    assert.deepEqual(parseCli(['bogus', 'x']).positionals, ['bogus', 'x'])
    assert.deepEqual(parseCli(['image']).positionals, ['image'])
    assert.deepEqual(parseCli(['image', 'foo']).positionals, ['image', 'foo'])
    assert.deepEqual(parseCli(['help']).positionals, ['help'])
    // --help and --version come before the argument count.
    assert.deepEqual(parseCli(['show', 'a', 'b', '--help']).values, { help: true })
  })

  test('bad flags and arguments are usage errors', () => {
    usage(['--bogus'], /^Unknown option '--bogus'\. Run reeval --help\.$/)
    usage(['run', '--dry-runn'], /^Unknown option '--dry-runn'\. Did you mean --dry-run\?/)
    usage(['run', '-x'], /^Unknown option '-x'/)
    // The whole argument, on one line, for every command.
    usage(['run', '-- x\nSELECT 1'], /^Unknown option '-- x\\nSELECT 1'\. Run reeval --help\.$/)
    usage(['show', "--it's\r\nx"], /^Unknown option '--it's\\r\\nx'\. Run reeval --help\.$/)
    usage(['query', '--jsonn'], /^Unknown option '--jsonn'\. Did you mean --json\? Run reeval/)
    usage(
      ['run', '--trials'],
      /^--trials needs a value, e\.g\. --trials <value>\. Run reeval --help\.$/,
    )
    usage(['run', '--json=1'], /^--json doesn't take a value: pass --json on its own\.$/)
    usage(['run', '--port', '3'], /^--port isn't an option of reeval run\. Run reeval --help\.$/)
    usage(['show', '-v'], /^--verbose isn't an option of reeval show/)
    usage(
      ['run', '--trace'],
      /^--trace isn't an option of reeval run\. -vv keeps every trial's trace\.ndjson in \.reeval\/debug, and reeval show --trace writes a run's timeline for ui\.perfetto\.dev\.$/,
    )
    usage(
      ['history', '--trace'],
      /^--trace isn't an option of reeval history\. Run reeval --help\.$/,
    )
    usage(['--dry-run', 'run'], /^--dry-run isn't an option of reeval\b/)
    usage(['studio', '--out', 'x'], /^--out isn't an option of reeval studio\b/)
    usage(['studio', '--no-token'], /^Unknown option '--no-token'\. Did you mean --no-open\?/)
    usage(['clean', 'extra'], /^reeval clean takes no arguments \(got extra\)$/)
    usage(['show', 'a', 'b'], /^reeval show takes at most 1 argument \(got a b\)$/)
    usage(['diff', 'a', 'b', 'c'], /^reeval diff takes at most 2 arguments \(got a b c\)$/)
    usage(['run', '--profile', 'nightly'], /^--profile was removed in favor of --suite/)
    usage(['studio', 'a', 'b'], /^reeval studio takes at most 1 argument \(got a b\)$/)
    usage(['mcp', 'x'], /^reeval mcp takes no arguments \(got x\)$/)
    usage(['mcp', '--json'], /^--json isn't an option of reeval mcp\b/)
    usage(['mcp', '--no-token'], /^Unknown option '--no-token'\. Did you mean --token\?/)
    // Every command refuses every flag that isn't its own.
    for (const { path, spec } of PATHS) {
      for (const flag of Object.keys(FLAGS) as FlagName[]) {
        if (spec.flags.includes(flag) || GLOBAL.includes(flag)) continue
        const value = FLAGS[flag].type === 'string' ? ['x'] : []
        usage([...path, `--${flag}`, ...value], /isn't an option of reeval /)
      }
      for (const flag of spec.flags.filter(
        (f) => FLAGS[f].type === 'string' && !('optional' in FLAGS[f] && FLAGS[f].optional),
      )) {
        usage([...path, `--${flag}`], /needs a value/)
      }
      for (const flag of spec.flags.filter((f) => FLAGS[f].type === 'boolean')) {
        usage([...path, `--${flag}=yes`], /doesn't take a value/)
      }
    }
  })

  test('bad command lines exit 2 with one reeval: line', async () => {
    const p = await project('cli-usage', { 'reeval.config.ts': fakeConfig() })
    const cases: Array<[string[], RegExp]> = [
      [['bogus'], /^reeval: Unknown command "bogus"\. Run reeval --help\.\n$/],
      [['help'], /^reeval: Unknown command "help"\./],
      [
        ['image'],
        /^reeval: Unknown command "image "\. Did you mean reeval image build, list or clean\?\n$/,
      ],
      [
        ['image', 'foo'],
        /^reeval: Unknown command "image foo"\. Did you mean reeval image build, list or clean\?\n$/,
      ],
      [['--bogus'], /^reeval: Unknown option '--bogus'\. Run reeval --help\.\n$/],
      [
        ['run', '-- x\nSELECT 1'],
        /^reeval: Unknown option '-- x\\nSELECT 1'\. Run reeval --help\.\n$/,
      ],
      [
        ['run', '--trials'],
        /^reeval: --trials needs a value, e\.g\. --trials <value>\. Run reeval --help\.\n$/,
      ],
      [
        ['run', '--trials', '0'],
        /^reeval: --trials must be a whole number of at least 1 \(got 0\)\n$/,
      ],
      [['clean', '--keep', 'x'], /^reeval: --keep must be a whole number \(got x\)\n$/],
      [
        ['run', '--port', '3'],
        /^reeval: --port isn't an option of reeval run\. Run reeval --help\.\n$/,
      ],
      [['show', 'a', 'b'], /^reeval: reeval show takes at most 1 argument \(got a b\)\n$/],
      [['compare', 'a', 'b'], /Unknown command "compare"\. Use "reeval diff" to compare runs\./],
      [['run', '--profile', 'ci'], /--profile was removed in favor of --suite/],
    ]
    await Promise.all(
      cases.map(async ([argv, stderr]) => {
        const r = await runCli(p.dir, argv)
        assert.equal(r.code, 2, `reeval ${argv.join(' ')}: ${r.stderr}`)
        assert.match(r.stderr, stderr, argv.join(' '))
      }),
    )
    const envProfile = await runCli(p.dir, ['run', '--dry-run'], {
      env: { REEVAL_PROFILE: 'ci' },
    })
    assert.equal(envProfile.code, 2, envProfile.stderr)
    assert.match(envProfile.stderr, /REEVAL_PROFILE was removed/)
  })

  test('run and image build without a config file exit 2', async () => {
    const p = await project('cli-no-config', {})
    const missing =
      /^reeval: No reeval\.config\.ts \(or reeval\.config\.mts, reeval\.config\.cts, reeval\.config\.js, reeval\.config\.mjs, reeval\.config\.cjs, reeval\.yaml, reeval\.yml\) here or above\. Run reeval init\.\n$/
    for (const argv of [
      ['run'],
      ['run', '--dry-run'],
      ['image', 'build'],
      ['image', 'build', '--dry-run'],
    ]) {
      const r = await runCli(p.dir, argv)
      assert.equal(r.code, 2, `reeval ${argv.join(' ')}: ${r.stderr}`)
      assert.match(r.stderr, missing, argv.join(' '))
    }
  })
})
