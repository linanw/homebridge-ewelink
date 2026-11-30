const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs/promises')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const process = require('node:process')
const { setTimeout: delay } = require('node:timers/promises')

const legacy = '@homebridge-plugins/homebridge-ewelink'
const fork = '@linanw/homebridge-ewelink'

async function port() {
  const server = net.createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function bridge(prefix, storage, binary, config, matter, switchState) {
  const probe = path.join(storage, 'live-qa.json')
  await fs.rm(probe, { force: true })
  await fs.writeFile(path.join(storage, 'config.json'), JSON.stringify(config))
  const plugins = path.join(prefix, 'node_modules')
  const child = spawn(process.execPath, [
    '--import',
    path.join(__dirname, 'tarball/provider.mjs'),
    binary,
    '-P',
    plugins,
    '--strict-plugin-resolution',
    '-U',
    storage,
    '-I',
    '-Q',
    '-T',
    '-D',
  ], {
    env: {
      ...process.env,
      EWELINK_TEST_PLUGIN: path.join(plugins, matter ? fork : legacy),
      EWELINK_TEST_SWITCH: switchState,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', (chunk) => {
    log += chunk
  })
  child.stderr.on('data', (chunk) => {
    log += chunk
  })
  const exit = once(child, 'exit')
  try {
    const deadline = Date.now() + 50000
    while (child.exitCode === null && Date.now() < deadline) {
      const response = await fetch(`http://127.0.0.1:${config.bridge.port}/accessories`).catch(() => undefined)
      if (response?.ok && (!matter || await fs.stat(probe).catch(() => false))) {
        const { accessories } = await response.json()
        const meter = accessories.find(a => a.services.some(s => s.characteristics.some(c => c.type === '23' && c.value === 'Fixture meter')))
        const switched = meter?.services.flatMap(s => s.characteristics).find(c => c.type === '25')
        if (accessories.length === 6 && switched && Boolean(switched.value) === (switchState === 'on')) {
          return accessories.map(a => [
            a.aid,
            a.services.map(s => [
              s.type,
              s.iid,
              s.characteristics.map(c => [c.type, c.iid]).sort((a, b) => a[1] - b[1]),
            ]).sort((a, b) => a[1] - b[1]),
          ]).sort((a, b) => a[0] - b[0])
        }
      }
      await delay(200)
    }
    const errors = log.split('\n').filter(line => /error|warn|failed|could not|matter endpoint|not initialis/i.test(line))
    throw new Error(`Homebridge fixture timed out (${matter ? 'fork' : 'legacy'}). ${errors.slice(-18).join('\n')}`)
  } finally {
    child.kill('SIGTERM')
    const hardStop = setTimeout(() => child.kill('SIGKILL'), 7000)
    await exit
    clearTimeout(hardStop)
  }
}

async function identities(storage) {
  const bridgeId = 'F22031405268'
  const summary = JSON.parse(await fs.readFile(path.join(storage, 'live-qa.json')))
  const cached = JSON.parse(await fs.readFile(path.join(storage, 'accessories/cachedAccessories')))
  assert.equal(cached.length, 5)
  assert.ok(cached.every(accessory => accessory.plugin === fork))
  const saved = {}
  for (const [uuid, row] of Object.entries(summary)) {
    const endpoint = path.join(storage, 'matter', bridgeId, bridgeId, `root.parts.homebridge-aggregator.parts.${uuid}.__number__`)
    const number = Number(await fs.readFile(endpoint, 'utf8'))
    assert.ok(Number.isInteger(number) && number > 1)
    saved[uuid] = { number, uniqueId: row.uniqueId, identity: row.identity }
  }
  assert.equal(new Set(Object.values(saved).map(v => v.number)).size, 7)
  assert.equal(new Set(Object.values(saved).map(v => v.uniqueId)).size, 7)
  return saved
}

async function main() {
  const tarball = await fs.realpath(process.argv[2])
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ewelink-packed-'))
  try {
    for (const [prefix, pkg] of [
      ['host', 'homebridge@2.4.0'],
      ['legacy', `${legacy}@12.20.3`],
      ['fork', tarball],
    ]) {
      execFileSync('npm', [
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--prefix',
        path.join(dir, prefix),
        pkg,
      ], { stdio: 'pipe', timeout: 240000 })
    }
    const probe = path.join(dir, 'fork/node_modules/homebridge-ewelink-qa')
    await fs.mkdir(probe)
    await fs.writeFile(path.join(probe, 'package.json'), JSON.stringify({
      name: 'homebridge-ewelink-qa',
      version: '1.0.0',
      keywords: ['homebridge-plugin'],
      engines: { homebridge: '2.4.0' },
      main: 'probe.cjs',
    }))
    await fs.copyFile(path.join(__dirname, 'tarball/probe.cjs'), path.join(probe, 'probe.cjs'))
    const storage = path.join(dir, 'storage')
    await fs.mkdir(storage)
    const config = {
      bridge: {
        name: 'eWeLink QA',
        username: 'F2:20:31:40:52:68',
        port: await port(),
        bind: ['lo'],
        pin: '057-65-980',
      },
      platforms: [
        {
          platform: 'eWeLink',
          name: 'Fixture',
          mode: 'wan',
          username: 'fixture@example.invalid',
          password: 'synthetic',
        },
      ],
    }
    const run = (prefix, matter, switchState) => bridge(path.join(dir, prefix), storage, path.join(dir, 'host/node_modules/homebridge/bin/homebridge.js'), config, matter, switchState)
    const hap = await run('legacy', false, 'off')
    config.bridge.matter = { enabled: true, port: await port() }
    assert.deepEqual(await run('fork', true, 'on'), hap)
    const baseline = await identities(storage)
    assert.deepEqual(await run('fork', true, 'off'), hap)
    assert.deepEqual(await identities(storage), baseline)
    delete config.bridge.matter
    assert.deepEqual(await run('legacy', false, 'on'), hap)
    process.stdout.write('Verified legacy HAP IDs through upgrade and rollback, and live Matter readings, reachability, metadata and endpoint identities across a restart.\n')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
})
