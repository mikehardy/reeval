// startSandbox's sequence on a fake machine: the gateway on its root transport, the brokering
// refusal, and the machine removed once on every way out.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { argvTransport, type DockerSession } from '@reeval/sandbox-docker'
import type { SandboxOptions } from '../src/sandbox/index.ts'
import { type BootedMachine, brokeringRefusal, startSandbox } from '../src/sandbox/start.ts'

const options = (o: Partial<SandboxOptions> = {}): SandboxOptions => ({
  runId: 'run1',
  timeoutMs: 60_000,
  signal: new AbortController().signal,
  env: {},
  egress: { policy: 'allow-all', auto: [] },
  ...o,
})

/** Root that refuses every command, so the gateway can't install its CA. */
const noRoot = argvTransport({
  argv: (command) => [...command],
  run: async () => ({
    exitCode: 1,
    stdout: Buffer.from(''),
    stderr: 'sudo: a password is required',
  }),
})

function machine(o: { session?: () => DockerSession } = {}) {
  const seen = { destroyed: 0, noGateway: undefined as string | undefined, sessions: 0 }
  const booted: BootedMachine = {
    root: noRoot,
    async destroy() {
      seen.destroyed++
    },
    session({ noGateway, destroy }) {
      seen.sessions++
      seen.noGateway = noGateway
      if (o.session) return o.session()
      return {
        id: 'm-1',
        defaultWorkingDirectory: '/w',
        egress: { active: false, reason: noGateway ?? '' },
        run: async () => ({ exitCode: 0, stdout: '/home/agent', stderr: '' }),
        destroy,
      } as unknown as DockerSession
    },
  }
  return { booted, seen }
}

describe('startSandbox', () => {
  test("refuses brokered values the gateway can't keep out, naming the sandbox, and removes the machine", async () => {
    const { booted, seen } = machine()
    await assert.rejects(
      startSandbox(options({ brokering: { credential: 'API_KEY', endpoints: [] } }), {
        helper: 'boat()',
        machine: { sandbox: 'boat' },
        hint: 'The gateway needs Node.',
        install: false,
        boot: async () => booted,
      }),
      {
        name: 'InfraError',
        message:
          "Can't keep API_KEY out of the boat() sandbox: credential brokering could not start (couldn't install the gateway CA: sudo: a password is required). The gateway needs Node.",
      },
    )
    assert.equal(seen.sessions, 0)
    assert.equal(seen.destroyed, 1)
  })

  test("refuses a restricted policy the gateway isn't there to hold the machine to", async () => {
    const { booted, seen } = machine()
    await assert.rejects(
      startSandbox(options({ egress: { policy: 'deny-all', auto: [] } }), {
        helper: 'boat()',
        machine: { sandbox: 'boat' },
        install: false,
        boot: async () => booted,
      }),
      {
        name: 'InfraError',
        message:
          "Can't enforce egress deny-all: the egress gateway could not start in the boat() sandbox (couldn't install the gateway CA: sudo: a password is required)",
      },
    )
    assert.equal(seen.sessions, 0)
    assert.equal(seen.destroyed, 1)
  })

  test("without brokered values, the session says why the gateway isn't running, and its destroy removes the machine once", async () => {
    const { booted, seen } = machine()
    const box = await startSandbox(options(), {
      helper: 'tart()',
      machine: { sandbox: 'tart' },
      install: false,
      boot: async () => booted,
    })
    assert.equal(seen.noGateway, "couldn't install the gateway CA: sudo: a password is required")
    assert.equal(box.workdir, '/w/workspace')
    assert.equal(box.home, '/home/agent')
    await box.destroy()
    await box.destroy()
    assert.equal(seen.destroyed, 1)
  })

  test('a failure after the boot removes the machine and is thrown as it was', async () => {
    const failure = new Error('no session')
    const { booted, seen } = machine({
      session: () => {
        throw failure
      },
    })
    await assert.rejects(
      startSandbox(options(), {
        helper: 'boat()',
        machine: { sandbox: 'boat' },
        install: false,
        boot: async () => booted,
      }),
      (error) => error === failure,
    )
    assert.equal(seen.destroyed, 1)
  })

  test("the refusal's text is the same for every sandbox but its name", () => {
    assert.equal(
      brokeringRefusal('docker()', ['A', 'B'], 'no node').message,
      "Can't keep A, B out of the docker() sandbox: credential brokering could not start (no node)",
    )
  })

  test('skips the harness npm install when the guest already has the CLI', async () => {
    const commands: string[] = []
    const { booted, seen } = machine({
      session: () =>
        ({
          id: 'm-warm',
          defaultWorkingDirectory: '/w',
          egress: { active: false, reason: 'test' },
          async run(o: { command: string }) {
            commands.push(o.command)
            if (o.command.includes('find') && o.command.includes('.ai-sdk-harness')) {
              return {
                exitCode: 0,
                stdout: '/home/agent/.ai-sdk-harness/.harness-bootstrap/pi/node_modules/.bin/pi\n',
                stderr: '',
              }
            }
            if (o.command.includes('--version')) {
              return { exitCode: 0, stdout: '1.4.0\n', stderr: '' }
            }
            if (o.command.includes('npm install') || o.command.includes('pnpm install')) {
              throw new Error(`warm guest must not reinstall: ${o.command}`)
            }
            return { exitCode: 0, stdout: '/home/agent', stderr: '' }
          },
          destroy: async () => {},
        }) as unknown as DockerSession,
    })
    const box = await startSandbox(
      options({
        harness: {
          harness: 'pi',
          model: 'google/gemini-2.5-flash-lite',
        } as SandboxOptions['harness'],
      }),
      {
        helper: 'mellifera()',
        machine: { sandbox: 'mellifera' },
        install: true,
        boot: async () => booted,
      },
    )
    assert.equal(seen.sessions, 1)
    assert.ok(
      commands.some((c) => c.includes('find') && c.includes('.ai-sdk-harness')),
      'probes for an existing CLI',
    )
    assert.equal(
      commands.some((c) => c.includes('npm install') || c.includes('pnpm install')),
      false,
      'does not download pnpm or the CLI',
    )
    await box.destroy()
  })
})
