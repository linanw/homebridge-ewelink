import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import dgram from 'node:dgram'
import { existsSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

// Replace only the eWeLink network transport. Both the old and packed plugin
// still decode real API payload structures and create HAP services themselves.
const plugin = process.env.EWELINK_TEST_PLUGIN
const load = async name => (await import(pathToFileURL(join(plugin, 'lib/connection', name)))).default
// This Node preload must install its fixtures before Homebridge imports the plugin.
// eslint-disable-next-line antfu/no-top-level-await
const [Http, Ws] = await Promise.all([
  load('http.js'),
  load('ws.js'),
])
const roomList = [
  { id: 'room1', name: 'Workshop' },
  { id: 'room2', name: 'Hall' },
]
const familyList = [
  { id: 'family1', name: 'Fixture family', roomList },
]
function thing(deviceid, name, uiid, online, params) {
  return {
    itemType: 1,
    itemData: {
      deviceid,
      name,
      extra: { uiid, model: 'Fixture' },
      online,
      params,
      apikey: 'synthetic',
      devicekey: 'fixture-device-private-key',
      brandName: 'Fixture',
      productModel: 'Lab',
      family: { familyid: 'family1', roomid: 'room1' },
    },
  }
}
const thingList = [
  thing('1000000001', 'Fixture meter', 182, true, {
    switches: [
      { switch: process.env.EWELINK_TEST_SWITCH, outlet: 0 },
    ],
    power: 5.5,
    voltage: 230,
    current: 0.12,
    fwVersion: '1.0.0',
    localIP: '192.0.2.10',
  }),
  thing('1000000002', 'Fixture climate', 1770, true, { temperature: 2150, humidity: 4800, battery: 82 }),
  thing('1000000003', 'Fixture motion', 2026, false, { motion: 0, battery: 67 }),
  thing('1000000004', 'Fixture detached relay', 138, true, {
    switches: [
      { switch: 'off', outlet: 0 },
    ],
  }),
  thing('1000000005', 'Fixture button', 1000, true, { battery: 75 }),
]
const meter = thingList[0].itemData
meter.extra.staMac = '001122334455'
const firmware = {
  deviceid: meter.deviceid,
  version: '2.0.0',
  binList: [
    {
      name: 'fixture.bin',
      downloadUrl: 'https://firmware.fixture.invalid/fixture.bin',
      digest: 'a'.repeat(64),
    },
  ],
}
const pairingDevices = {
  1000000007: {
    chipId: 'chipAP123',
    apiKey: 'fixture-factory-key-ap',
    ssid: 'FixtureAP',
    password: 'fixture-ap-password',
  },
  1000000008: {
    chipId: 'chipQuick123',
    apiKey: 'fixture-factory-key-quick',
    ssid: 'FixtureQuick',
    password: 'fixture-quick-password',
  },
}

function numericAddress(address) {
  return address.split('.').map(Number).reduce((sum, byte) => (sum * 256) + byte, 0) >>> 0
}

function addressFromNumber(value) {
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.')
}

// Keep this fixture off the user's Wi-Fi. Intercept only ESPTouch packets and
// the two selected devices' local pairing HTTP endpoints. Everything after
// those responses uses the installed plugin, real UI IPC and cloud fixture.
if (existsSync(join(plugin, 'lib/homebridge-ui/esptouch.js'))) {
  let quickAddress
  let listener
  let acknowledged = false
  const realFetch = globalThis.fetch
  globalThis.fetch = async (request, options) => {
    const href = typeof request === 'string' || request instanceof URL
      ? request
      : request.url
    const url = new URL(href)
    const deviceId = url.hostname === '10.10.7.1'
      ? '1000000007'
      : url.hostname === quickAddress
        ? '1000000008'
        : undefined
    if (!deviceId || url.protocol !== 'http:' || !['/device', '/ap'].includes(url.pathname)) {
      return realFetch(request, options)
    }
    const device = pairingDevices[deviceId]
    if (url.pathname === '/device' && options?.method === 'GET') {
      return Response.json({ deviceid: deviceId, chipid: device.chipId, apikey: device.apiKey })
    }
    if (url.pathname !== '/ap' || options?.method !== 'POST') {
      throw new Error('Unexpected pairing HTTP request')
    }
    const body = JSON.parse(options.body)
    const keys = deviceId === '1000000007'
      ? [
          'password',
          'port',
          'serverName',
          'ssid',
          'version',
        ]
      : ['port', 'serverName', 'version']
    if (body.serverName !== 'eu-dispd.coolkit.cc' || body.port !== 443 || body.version !== 4
      || JSON.stringify(Object.keys(body).sort()) !== JSON.stringify(keys)) {
      throw new Error('Unexpected pairing dispatch payload')
    }
    if (deviceId === '1000000007' && (body.ssid !== device.ssid || body.password !== device.password)) {
      throw new Error('Unexpected Wi-Fi configuration')
    }
    const registered = thingList.find(row => row.itemData.deviceid === deviceId)
    if (!registered) {
      throw new Error('Device must be registered before dispatch')
    }
    registered.itemData.online = true
    return Response.json({ error: 0 })
  }

  const createSocket = dgram.createSocket.bind(dgram)
  dgram.createSocket = (...args) => {
    const socket = createSocket(...args)
    const realBind = socket.bind.bind(socket)
    const realSend = socket.send.bind(socket)
    socket.bind = (...bindArgs) => {
      if (bindArgs[0] === 18266 && bindArgs[1] === '0.0.0.0') {
        listener = socket
        socket.once('close', () => {
          listener = undefined
        })
        return realBind(0, '127.0.0.1', bindArgs[2])
      }
      return realBind(...bindArgs)
    }
    socket.send = (message, ...sendArgs) => {
      const [port, target, callback] = sendArgs
      if (port !== 7001 || typeof target !== 'string' || !/^234\.\d+\.\d+\.\d+$/.test(target)) {
        return realSend(message, ...sendArgs)
      }
      // The guide frames precede the first data frame. A fixture ESPTouch
      // peer authenticates only once actual data transmission has begun.
      if (!acknowledged && listener && message.length < 512) {
        const local = Object.values(networkInterfaces()).flat().find(entry => entry.address === socket.address().address)
        const network = (numericAddress(local.address) & numericAddress(local.netmask)) >>> 0
        const peer = addressFromNumber(network + (numericAddress(local.address) === network + 1
          ? 2
          : 1))
        quickAddress = peer
        acknowledged = true
        const totalLength = 9 + pairingDevices['1000000008'].ssid.length + pairingDevices['1000000008'].password.length
        const response = Buffer.from([
          totalLength,
          2,
          3,
          4,
          5,
          6,
          8,
          ...peer.split('.').map(Number),
        ])
        setImmediate(() => listener?.emit('message', response, { address: peer }))
      }
      callback(null)
    }
    return socket
  }
  syncBuiltinESMExports()
}

Http.prototype.login = async function () {
  this.httpHost = 'eu-apia.coolkit.cc'
  this.aToken = 'synthetic'
  this.axiosClient.defaults.adapter = async (config) => {
    const url = new URL(config.url)
    if (url.host !== this.httpHost) {
      throw new Error('Unexpected fixture request')
    }
    let data
    if (config.method === 'get' && url.pathname === '/v2/family') {
      data = { familyList }
    } else if (url.pathname === '/v2/device/thing' && config.method === 'get') {
      data = { thingList, total: thingList.length }
    } else if (url.pathname === '/v2/device/thing' && config.method === 'post') {
      const requested = JSON.parse(config.data).thingList
      data = {
        thingList: thingList.filter(d => requested.some(r => r.id === d.itemData.deviceid)),
      }
    } else if (url.pathname === '/v2/device/update-info' && config.method === 'post') {
      const body = JSON.parse(config.data)
      if (body.deviceid !== meter.deviceid) {
        throw new Error('Unexpected device metadata request')
      }
      if (body.name !== undefined) {
        meter.name = body.name
      }
      if (body.roomid !== undefined) {
        meter.family.roomid = body.roomid
      }
    } else if (url.pathname === '/v2/device/ota/query' && config.method === 'post') {
      const [requested] = JSON.parse(config.data).deviceInfoList
      if (requested.deviceid !== meter.deviceid || requested.model !== meter.extra.model || requested.version !== meter.params.fwVersion) {
        throw new Error('Unexpected firmware request')
      }
      data = {
        otaInfoList: meter.params.fwVersion === '1.0.0'
          ? [firmware]
          : [],
      }
    } else if (url.pathname === '/v2/device/add' && config.method === 'post') {
      const requested = JSON.parse(config.data)
      const pairing = pairingDevices[requested.deviceid]
      const expectedChip = pairing?.chipId || 'fixture-chip'
      const expectedDigest = pairing
        ? createHash('sha256').update(requested.deviceid + pairing.apiKey).digest('hex')
        : 'b'.repeat(64)
      if ((!pairing && requested.deviceid !== '1000000006') || requested.familyid !== 'family1' || requested.chipid !== expectedChip || requested.digest !== expectedDigest) {
        throw new Error('Unexpected device registration request')
      }
      const added = thing(requested.deviceid, requested.name, 1, !pairing, { switch: 'off', fwVersion: '1.0.0' })
      added.itemData.family.roomid = requested.roomid
      thingList.push(added)
      data = {
        thingList: [added],
      }
    } else {
      throw new Error(`Unexpected fixture route ${url.pathname}`)
    }
    return {
      data: { error: 0, data },
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    }
  }
  return {
    httpHost: this.httpHost,
    aToken: this.aToken,
    apiKey: 'synthetic',
    password: 'synthetic',
  }
}
Ws.prototype.login = async function () {
  this.wsIsConnected = true
  // The old package has no upgrade sender. For the installed fork, allow
  // the real sender to issue its command through a simulated vendor socket.
  if (typeof this.sendUpgrade === 'function') {
    this.wsClient = {
      async sendRequest(request, { requestId }) {
        if (request.action !== 'upgrade' || request.deviceid !== meter.deviceid || request.sequence !== requestId || request.params.model !== meter.extra.model || request.params.version !== firmware.version || JSON.stringify(request.params.binList) !== JSON.stringify(firmware.binList)) {
          throw new Error('Unexpected firmware upgrade command')
        }
        meter.online = false
        setTimeout(() => {
          meter.params.fwVersion = firmware.version
          meter.online = true
        }, 300)
        return { error: 0, sequence: requestId }
      },
      removeAllListeners() {},
      async close() {},
    }
  }
}
Ws.prototype.requestUpdate = async () => {}
