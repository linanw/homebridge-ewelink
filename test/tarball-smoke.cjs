const assert = require('node:assert/strict')
const { execFileSync, fork: forkChild, spawn } = require('node:child_process')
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

async function bridge(prefix, storage, binary, config, matter, switchState, onReady) {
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
          await onReady?.(path.join(plugins, fork), storage, config.bridge.port)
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

async function receiveUiMessage(child, matches) {
  const signal = AbortSignal.timeout(15000)
  while (!signal.aborted) {
    const [message] = await once(child, 'message', { signal })
    if (matches(message)) {
      return message
    }
  }
  throw new Error('Plugin UI server did not respond')
}

async function testManagement(plugin, storage, bridgePort) {
  const child = forkChild(path.join(plugin, 'lib/homebridge-ui/server.js'), [], {
    env: {
      ...process.env,
      HOMEBRIDGE_STORAGE_PATH: storage,
      HOMEBRIDGE_CONFIG_PATH: path.join(storage, 'config.json'),
    },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exit = once(child, 'exit')
  let id = 0
  const call = async (route, body) => {
    const requestId = String(++id)
    const reply = receiveUiMessage(child, message => message.action === 'response' && message.payload?.requestId === requestId)
    child.send({
      action: 'request',
      requestId,
      path: route,
      body,
    })
    const { payload } = await reply
    assert.equal(payload.success, true, `${route}: ${payload.data?.message ?? 'unknown failure'}`)
    return payload.data
  }
  try {
    await receiveUiMessage(child, message => message.action === 'ready')
    let instances = []
    for (let attempt = 0; attempt < 50 && instances.length === 0; attempt++) {
      instances = await call('/getManagementInstances')
      if (!instances.length) {
        await delay(200)
      }
    }
    assert.equal(instances.length, 1)
    assert.equal(typeof instances[0].bridgeKey, 'string')
    assert.doesNotMatch(JSON.stringify(instances), /fixture@example|synthetic|token/i)
    const bridgeKey = instances[0].bridgeKey
    const request = (route, body = {}) => call(route, { bridgeKey, ...body })
    const deviceId = '1000000001'
    const inventory = await request('/getManageableDevices')
    assert.equal(inventory.devices.length, 5)
    const meter = inventory.devices.find(device => device.id === deviceId)
    assert.ok(meter?.owned && meter.imported && meter.canRename && meter.canMove && meter.canUpgrade)
    assert.equal(meter.firmware, '1.0.0')
    assert.deepEqual(inventory.homes[0].rooms.map(room => room.id), ['room1', 'room2'])
    assert.doesNotMatch(JSON.stringify(inventory), /fixture-device-private-key|apikey|devicekey|synthetic/i)
    const directory = await call('/getDeviceDirectory', [
      { id: '1000000009', name: 'Configured only', ip: '192.0.2.20' },
    ])
    assert.deepEqual(directory.devices.find(device => device.id === deviceId), {
      id: deviceId,
      name: 'Fixture meter',
      ip: '192.0.2.10',
      mac: '00:11:22:33:44:55',
    })
    assert.deepEqual(directory.devices.find(device => device.id === '1000000009'), {
      id: '1000000009',
      name: 'Configured only',
      ip: '192.0.2.20',
      mac: '',
    })
    assert.doesNotMatch(JSON.stringify(directory), /fixture-device-private-key|apikey|devicekey|lankey|synthetic/i)

    const edited = await request('/setDeviceMetadata', { id: deviceId, name: 'New fixture meter', roomId: 'room2' })
    assert.equal(edited.status, 'verified')
    assert.deepEqual(edited.outcomes, { name: 'verified', roomId: 'verified' })
    assert.equal(edited.device.name, 'New fixture meter')
    assert.equal(edited.device.roomId, 'room2')
    let synchronized
    for (let attempt = 0; attempt < 25; attempt++) {
      synchronized = await call('/getDeviceDirectory', [])
      if (synchronized.devices.find(device => device.id === deviceId)?.name === edited.device.name
        && synchronized.accessories.some(accessory => accessory.context.eweDeviceId === deviceId && accessory.displayName === edited.device.name)) {
        break
      }
      await delay(200)
    }
    assert.equal(synchronized.devices.find(device => device.id === deviceId)?.name, edited.device.name)
    assert.ok(synchronized.accessories.some(accessory => accessory.context.eweDeviceId === deviceId && accessory.displayName === edited.device.name))
    const checked = await request('/checkDeviceFirmware', { id: deviceId })
    assert.equal(checked.status, 'available')
    assert.equal(checked.latestVersion, '2.0.0')
    assert.doesNotMatch(JSON.stringify(checked), /firmware\.fixture|digest|binList/i)
    const started = await request('/upgradeDeviceFirmware', { id: deviceId, version: checked.latestVersion })
    assert.equal(started.status, 'pending')
    let firmware = started
    for (let attempt = 0; attempt < 50 && firmware.status === 'pending'; attempt++) {
      await delay(200)
      firmware = await request('/getFirmwareStatus', { id: deviceId, version: checked.latestVersion })
    }
    assert.equal(firmware.status, 'verified')
    assert.equal(firmware.currentVersion, '2.0.0')

    const newId = '1000000006'
    const registered = await request('/addDevice', {
      kind: 'wifi',
      name: 'Added fixture',
      familyId: 'family1',
      roomId: 'room2',
      deviceId: newId,
      chipId: 'fixture-chip',
      digest: 'b'.repeat(64),
    })
    assert.equal(registered.status, 'verified')
    assert.equal(registered.devices[0].deviceId, newId)
    const refreshed = await request('/getManageableDevices')
    assert.equal(refreshed.devices.length, 6)
    const added = refreshed.devices.find(device => device.id === newId)
    assert.ok(added?.imported)
    assert.equal(added.roomId, 'room2')
    assert.equal(refreshed.devices.find(device => device.id === deviceId).name, 'New fixture meter')
    assert.equal(refreshed.devices.find(device => device.id === deviceId).firmware, '2.0.0')

    const pairingOptions = await request('/getPairingOptions')
    assert.equal(pairingOptions.region, 'eu')
    const helper = await call('/getWifiPairingHelper')
    assert.equal(helper.filename, 'ewelink-wifi-pairing.mjs')
    assert.match(helper.script, /sendPairingInfo/)

    const ap = await request('/detectCompatibleWifi')
    assert.equal(ap.deviceId, '1000000007')
    assert.doesNotMatch(JSON.stringify(ap), /factory-key|digest|apikey/)
    const compatible = await request('/pairCompatibleWifi', {
      pairingToken: ap.pairingToken,
      deviceId: ap.deviceId,
      name: 'Compatible fixture',
      familyId: 'family1',
      roomId: 'room2',
      ssid: 'FixtureAP',
      password: 'fixture-ap-password',
    })
    assert.equal(compatible.status, 'verified')
    assert.equal(compatible.online, true)
    assert.equal(compatible.provisioning, 'accepted')
    assert.doesNotMatch(JSON.stringify(compatible), /fixture-ap-password|factory-key|digest|apikey/)
    const compatibleStatus = await request('/getCompatibleWifiStatus', { pairingToken: ap.pairingToken, deviceId: ap.deviceId })
    assert.equal(compatibleStatus.status, 'verified')

    // An assigned private non-loopback address is needed for the Quick-pairing
    // transport even though the fixture intercepts every ESPTouch datagram.
    // It is available on the hosted runners and ordinary LAN-connected hosts.
    assert.ok(pairingOptions.interfaces.length, 'The Quick Wi-Fi fixture needs a private IPv4 network interface')
    const quickDevice = await request('/detectQuickWifi', {
      ssid: 'FixtureQuick',
      password: 'fixture-quick-password',
      bssid: '02:03:04:05:06:07',
      localAddress: pairingOptions.interfaces[0].address,
    })
    assert.equal(quickDevice.deviceId, '1000000008')
    assert.doesNotMatch(JSON.stringify(quickDevice), /fixture-quick-password|factory-key|digest|apikey/)
    const quick = await request('/pairQuickWifi', {
      token: quickDevice.token,
      deviceId: quickDevice.deviceId,
      name: 'Quick fixture',
      familyId: 'family1',
      roomId: 'room2',
    })
    assert.equal(quick.status, 'verified')
    assert.equal(quick.online, true)
    assert.equal(quick.provisioning, 'accepted')
    const paired = await request('/getManageableDevices')
    for (const id of [ap.deviceId, quickDevice.deviceId]) {
      const device = paired.devices.find(device => device.id === id)
      assert.ok(device?.imported && device.online)
      assert.equal(device.roomId, 'room2')
    }

    for (let attempt = 0; attempt < 50; attempt++) {
      const response = await fetch(`http://127.0.0.1:${bridgePort}/accessories`)
      const { accessories } = await response.json()
      const added = accessories.some(accessory => accessory.services.some(service => service.characteristics.some(characteristic => characteristic.type === '23' && characteristic.value === 'Added fixture')))
      const paired = ['Compatible fixture', 'Quick fixture'].every(name => accessories.some(accessory => accessory.services.some(service => service.characteristics.some(characteristic => characteristic.type === '23' && characteristic.value === name))))
      if (accessories.length === 9 && added && paired) {
        return
      }
      await delay(200)
    }
    throw new Error('The newly registered device was not exposed by the live Homebridge instance')
  } finally {
    if (child.connected) {
      child.disconnect()
    }
    const hardStop = setTimeout(() => child.kill('SIGKILL'), 5000)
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

    // Exercise cloud changes in a separate bridge so the additional device and
    // edited names cannot affect the upgrade/rollback identity assertions.
    const managementStorage = path.join(dir, 'management-storage')
    await fs.mkdir(managementStorage)
    config.bridge.matter = { enabled: true, port: await port() }
    await bridge(path.join(dir, 'fork'), managementStorage, path.join(dir, 'host/node_modules/homebridge/bin/homebridge.js'), config, true, 'off', testManagement)
    process.stdout.write('Verified installed plugin UI IPC, cloud inventory, safe network directory, metadata readback, firmware readback and live import of direct registration and app-free Compatible and Quick Wi-Fi pairing.\n')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
})
