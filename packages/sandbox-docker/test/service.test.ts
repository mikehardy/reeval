import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { LABEL } from '../src/image.ts'
import { ownerLabel } from '../src/orphans.ts'
import {
  createServiceNetwork,
  removeServices,
  serviceContainerName,
  serviceCreateArgs,
  serviceExec,
  serviceExited,
  serviceFilesTar,
  serviceHost,
  serviceImage,
  serviceImageTag,
  serviceLogs,
  serviceNetworkName,
  serviceNonce,
  startService,
  waitForService,
} from '../src/service.ts'
import { readTar } from '../src/tarball.ts'
import { CLI, ENGINE, REQUIRE_ENGINE } from './engine.ts'

describe('service naming', () => {
  test('names the network, container and host from the nonce and service name', () => {
    assert.equal(serviceNetworkName('abc'), 'reeval-net-abc')
    assert.equal(serviceContainerName('abc', 'payments'), 'reeval-service-abc-payments')
    assert.equal(serviceHost('payments'), 'payments.reeval.internal')
    assert.match(serviceNonce(), /^[0-9a-f]{12}$/)
    assert.notEqual(serviceNonce(), serviceNonce())
  })

  test('refuses a service name that is not a DNS label', () => {
    for (const name of ['', 'Payments', 'a.b', '-a', 'a-', 'a_b', 'x'.repeat(64)]) {
      assert.throws(() => serviceContainerName('n', name), /not a valid service name/, name)
    }
    assert.equal(serviceContainerName('n', 'a-1'), 'reeval-service-n-a-1')
  })
})

describe('serviceCreateArgs', () => {
  const base = { nonce: 'n1', name: 'db', image: 'postgres:16', port: 5432 }

  test('labels, limits, env names only, published port on loopback, image entrypoint', () => {
    const args = serviceCreateArgs(
      { ...base, env: { PASSWORD: 'hunter2' }, labels: { [LABEL.run]: 'r1' } },
      '2',
    )
    assert.deepEqual(args.slice(0, 5), [
      'create',
      '--name',
      'reeval-service-n1-db',
      '--network',
      'bridge',
    ])
    const text = args.join(' ')
    for (const label of [
      `${LABEL.managed}=true`,
      `${LABEL.owner}=${ownerLabel()}`,
      `${LABEL.run}=r1`,
      `${LABEL.service}=db`,
    ]) {
      assert.ok(text.includes(`--label ${label}`), label)
    }
    assert.ok(text.includes('--env PASSWORD'))
    assert.ok(!text.includes('hunter2'), 'env values stay off argv')
    assert.ok(text.includes('--memory 4g --memory-swap 8g --pids-limit 1024 --cpus 2'))
    assert.ok(text.includes('--publish 127.0.0.1::5432'))
    assert.ok(text.includes('--security-opt no-new-privileges'))
    assert.ok(!text.includes('--cap-drop'), "an image's entrypoint may switch user")
    assert.equal(args.at(-1), 'postgres:16')
    assert.ok(!args.includes('--entrypoint'))
  })

  test('a command replaces the entrypoint with /bin/sh -c', () => {
    const args = serviceCreateArgs({ ...base, command: 'exec postgres -c fsync=off' }, '1')
    assert.deepEqual(args.slice(-5), [
      '--entrypoint',
      '/bin/sh',
      'postgres:16',
      '-c',
      'exec postgres -c fsync=off',
    ])
  })

  test('a caller label cannot replace the service label', () => {
    const args = serviceCreateArgs({ ...base, labels: { [LABEL.service]: 'other' } }, '1')
    assert.ok(args.includes(`${LABEL.service}=db`))
    assert.ok(!args.includes(`${LABEL.service}=other`))
  })
})

describe('serviceFilesTar', () => {
  test('roots absolute paths at / and refuses relative or climbing ones', () => {
    const entries = readTar(serviceFilesTar({ '/srv/app/a.txt': 'hi', '/etc/b': Buffer.from([1]) }))
    assert.deepEqual(
      entries.map((e) => [e.type, e.path, e.type === 'file' ? e.data.toString('hex') : '']),
      [
        ['file', 'srv/app/a.txt', Buffer.from('hi').toString('hex')],
        ['file', 'etc/b', '01'],
      ],
    )
    for (const path of ['srv/a', '/../a', '/']) {
      assert.throws(() => serviceFilesTar({ [path]: 'x' }), /not an absolute service file path/)
    }
  })
})

describe('serviceImageTag', () => {
  test('changes with the Dockerfile or a context file, not with the clock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-service-tag-'))
    writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22-slim\n')
    writeFileSync(join(dir, 'server.js'), 'one')
    const first = serviceImageTag(join(dir, 'Dockerfile'))
    assert.match(first, /^reeval-service:[0-9a-f]{16}$/)
    assert.equal(serviceImageTag(join(dir, 'Dockerfile'), dir), first)
    writeFileSync(join(dir, 'server.js'), 'two')
    const second = serviceImageTag(join(dir, 'Dockerfile'))
    assert.notEqual(second, first)
    writeFileSync(join(dir, 'Dockerfile'), 'FROM node:22-slim\nENV A=1\n')
    assert.notEqual(serviceImageTag(join(dir, 'Dockerfile')), second)
  })
})

describe('waitForService', () => {
  test('gives up at its timeout on a closed port', async () => {
    const started = Date.now()
    assert.deepEqual(await waitForService({ port: 1, timeoutMs: 300, intervalMs: 50 }), {
      ready: false,
      exitCode: null,
    })
    assert.ok(Date.now() - started < 3000)
  })
})

const IMAGE = 'node:22-slim'
const dockerReady = (() => {
  try {
    execFileSync(CLI, ['image', 'inspect', IMAGE], { stdio: 'ignore' })
    return ENGINE === 'docker'
  } catch {
    return false
  }
})()
const skip = !dockerReady && !REQUIRE_ENGINE && `needs docker and ${IMAGE}`

const SERVER = `require('http').createServer((req, res) => {
  console.log('request', req.url)
  if (req.url === '/health') res.end('ok')
  else { res.statusCode = 404; res.end() }
}).listen(Number(process.env.PORT), () => console.error('listening on', process.env.PORT))
`

describe('a service container', { skip, timeout: 120_000 }, () => {
  const nonce = serviceNonce()
  const containers: string[] = []
  let network: string | undefined
  after(() => removeServices({ containers, network }, ENGINE))

  test('serves /health on its host port and by alias on the internal network, then is removed', async () => {
    const image = await serviceImage({ image: IMAGE }, { engine: ENGINE })
    network = await createServiceNetwork(nonce, { engine: ENGINE })
    const inspect = (format: string, target: string) =>
      execFileSync(CLI, [...target.split(' '), '--format', format], { encoding: 'utf8' }).trim()
    assert.equal(inspect('{{.Internal}}', `network inspect ${network}`), 'true')
    assert.equal(
      inspect(`{{index .Labels "${LABEL.managed}"}}`, `network inspect ${network}`),
      'true',
    )

    containers.push(serviceContainerName(nonce, 'api'))
    const started = await startService(network, {
      nonce,
      name: 'api',
      image,
      port: 8080,
      env: { PORT: '8080' },
      command: 'exec node /srv/app/server.js',
      files: { '/srv/app/server.js': SERVER },
      engine: ENGINE,
    })
    assert.equal(
      inspect(`{{index .Config.Labels "${LABEL.service}"}}`, `inspect ${started.id}`),
      'api',
    )
    assert.deepEqual(
      await waitForService({ port: started.hostPort, path: '/health', timeoutMs: 30_000 }),
      { ready: true },
    )
    const res = await fetch(`http://127.0.0.1:${started.hostPort}/health`)
    assert.equal(await res.text(), 'ok')
    assert.deepEqual(await waitForService({ port: started.hostPort, timeoutMs: 5_000 }), {
      ready: true,
    })

    const peer = execFileSync(
      CLI,
      [
        'run',
        '--rm',
        '--network',
        network,
        IMAGE,
        'node',
        '-e',
        `fetch('http://${serviceHost('api')}:8080/health').then(r => r.text()).then(console.log)`,
      ],
      { encoding: 'utf8' },
    )
    assert.equal(peer.trim(), 'ok')

    const exec = await serviceExec(started.container, 'echo "$PORT"; exit 3', { engine: ENGINE })
    assert.deepEqual(exec, { exitCode: 3, stdout: '8080\n', stderr: '' })
    const logs = await serviceLogs(started.container, { engine: ENGINE })
    assert.match(logs, /listening on 8080\n[\s\S]*request \/health/)

    await removeServices({ containers, network }, ENGINE)
    const left = execFileSync(CLI, ['ps', '-aq', '--filter', `name=reeval-service-${nonce}`], {
      encoding: 'utf8',
    })
    assert.equal(left.trim(), '')
    const gone = network
    assert.throws(() => execFileSync(CLI, ['network', 'inspect', gone], { stdio: 'ignore' }))
    await removeServices({ containers, network }, ENGINE)
  })

  test('a service that exits ends the wait at once with its exit code', async () => {
    const own = serviceNonce()
    const image = await serviceImage({ image: IMAGE }, { engine: ENGINE })
    const net = await createServiceNetwork(own, { engine: ENGINE })
    const container = serviceContainerName(own, 'dies')
    try {
      const started = await startService(net, {
        nonce: own,
        name: 'dies',
        image,
        port: 8080,
        command: 'sleep 1; echo "boom" >&2; exit 1',
        engine: ENGINE,
      })
      const at = Date.now()
      assert.deepEqual(
        await waitForService({
          port: started.hostPort,
          path: '/health',
          timeoutMs: 60_000,
          container,
          engine: ENGINE,
        }),
        { ready: false, exitCode: 1 },
      )
      assert.ok(Date.now() - at < 10_000, `waited ${Date.now() - at}ms`)
      assert.equal(await serviceExited(container, { engine: ENGINE }), 1)
    } finally {
      await removeServices({ containers: [container], network: net }, ENGINE)
    }
  })

  test('builds a Dockerfile once per content, labeled as reeval-built', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reeval-service-build-'))
    writeFileSync(join(dir, 'Dockerfile'), `FROM ${IMAGE}\nCOPY marker /marker\n`)
    writeFileSync(join(dir, 'marker'), nonce)
    const tag = await serviceImage({ dockerfile: join(dir, 'Dockerfile') }, { engine: ENGINE })
    try {
      assert.equal(tag, serviceImageTag(join(dir, 'Dockerfile')))
      const labels = execFileSync(
        CLI,
        ['image', 'inspect', '--format', '{{json .Config.Labels}}', tag],
        {
          encoding: 'utf8',
        },
      )
      assert.equal(JSON.parse(labels)[LABEL.managed], 'image')
      assert.equal(JSON.parse(labels)[LABEL.key], tag)
      const id = () =>
        execFileSync(CLI, ['image', 'inspect', '--format', '{{.Id}}', tag], { encoding: 'utf8' })
      const before = id()
      assert.equal(
        await serviceImage({ dockerfile: join(dir, 'Dockerfile') }, { engine: ENGINE }),
        tag,
      )
      assert.equal(id(), before)
    } finally {
      execFileSync(CLI, ['image', 'rm', '-f', tag], { stdio: 'ignore' })
    }
  })
})
