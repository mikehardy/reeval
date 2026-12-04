import assert from 'node:assert/strict'
import { chmod, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, describe, test } from 'node:test'
import { UsageError } from '../src/errors.ts'
import {
  checkServiceEngines,
  engineHasDnsFix,
  type ServiceUse,
} from '../src/sandbox/services-preflight.ts'
import { fakeConfig, project, runCli } from './helpers.ts'

/**
 * A `docker` CLI whose daemon runs, or is down with `FAKE_DOCKER_DOWN`, and whose `docker version`
 * server is `FAKE_DOCKER_SERVER`.
 */
async function dockerShim(): Promise<string> {
  const bin = await mkdtemp(join(tmpdir(), 'reeval-services-docker-'))
  await writeFile(
    join(bin, 'docker.js'),
    [
      'const args = process.argv.slice(2)',
      'if (process.env.FAKE_DOCKER_DOWN) process.exit(1)',
      "else if (args[0] === 'info') console.log('29.1.0 linux')",
      "else if (args[0] === 'version') console.log(process.env.FAKE_DOCKER_SERVER ?? 'null')",
      'else process.exit(1)',
      '',
    ].join('\n'),
  )
  await writeFile(join(bin, 'docker'), '#!/bin/sh\nexec node "$(dirname "$0")/docker.js" "$@"\n')
  await chmod(join(bin, 'docker'), 0o755)
  await writeFile(join(bin, 'docker.cmd'), '@node "%~dp0docker.js" %*\r\n')
  return bin
}

const moby = (version: string) =>
  JSON.stringify({ Version: version, Components: [{ Name: 'Engine', Version: version }] })

describe('services preflight', () => {
  test('engineHasDnsFix holds each Docker Engine line to its CVE-2024-29018 fix', () => {
    const cases: Array<[string, boolean | null]> = [
      ['20.10.24', false],
      ['20.10.24+dfsg1', false],
      ['23.0.10', false],
      ['23.0.11', true],
      ['23.0.15', true],
      ['24.0.9', false],
      ['25.0.4', false],
      ['25.0.5-rc1', false],
      ['25.0.5', true],
      ['26.0.0-beta.1', false],
      ['26.0.0-rc2', false],
      ['26.0.0-rc3', true],
      ['26.0.0', true],
      ['27.4.0', true],
      ['29.1.0', true],
      ['dev', null],
      ['', null],
    ]
    for (const [version, fixed] of cases) assert.equal(engineHasDnsFix(version), fixed, version)
  })

  const fake: ServiceUse = {
    eval: 'evaluate("e")',
    services: ['payments'],
    sandbox: { kind: 'fake' },
  }
  const savedPath = process.env.PATH
  const savedServer = process.env.FAKE_DOCKER_SERVER
  after(() => {
    process.env.PATH = savedPath
    if (savedServer === undefined) delete process.env.FAKE_DOCKER_SERVER
    else process.env.FAKE_DOCKER_SERVER = savedServer
  })
  const onShim = async (server: string) => {
    process.env.PATH = `${await dockerShim()}${delimiter}${savedPath}`
    process.env.FAKE_DOCKER_SERVER = server
  }

  test('an engine without the fix is refused, naming the version and the minimum', async () => {
    await onShim(moby('24.0.7'))
    await assert.rejects(checkServiceEngines([fake]), (error: Error) => {
      assert.ok(error instanceof UsageError)
      assert.match(error.message, /^evaluate\("e"\) declares the service payments, which needs/)
      assert.match(error.message, /Docker Engine 25\.0\.5 \(or 23\.0\.11 on the 23\.0 line\)/)
      assert.match(error.message, /This Docker Engine is 24\.0\.7\./)
      return true
    })
  })

  test('an engine with the fix, Podman behind the docker CLI and a Podman sandbox pass', async () => {
    await onShim(moby('27.4.0'))
    await checkServiceEngines([fake])
    await onShim(JSON.stringify({ Version: '5.0.0', Components: [{ Name: 'Podman Engine' }] }))
    await checkServiceEngines([fake])
    await onShim(moby('24.0.7'))
    const podman: ServiceUse = { ...fake, sandbox: { kind: 'docker', engine: 'podman' } }
    await checkServiceEngines([podman])
    await checkServiceEngines([{ ...fake, services: [] }])
  })

  test('a fake-sandbox run with services and Docker down stops in preflight', async () => {
    const p = await project('services-no-docker', {
      'reeval.config.ts': fakeConfig(),
      'evals/pay.eval.ts': `import { defineEval, defineService } from 'reeval'
const payments = defineService('payments', { image: 'node:22-slim', port: 8080 })
export default defineEval({ services: [payments], task: async () => {} })
`,
    })
    const env = { PATH: `${await dockerShim()}${delimiter}${savedPath}`, FAKE_DOCKER_DOWN: '1' }
    const r = await runCli(p.dir, ['run'], { env })
    assert.equal(r.code, 2, r.stdout + r.stderr)
    assert.match(
      r.stdout + r.stderr,
      /evaluate\("pay"\) declares the service payments, which runs in Docker even beside fakeSandbox\(\)\. Docker is not running/,
    )
    assert.doesNotMatch(r.stdout + r.stderr, /InfraError/)
  })
})
