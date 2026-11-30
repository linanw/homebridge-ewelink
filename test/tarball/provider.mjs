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
      devicekey: 'synthetic',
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
Http.prototype.login = async function () {
  this.httpHost = 'fixture.invalid'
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
      data = { thingList }
    } else if (url.pathname === '/v2/device/thing' && config.method === 'post') {
      const requested = JSON.parse(config.data).thingList
      data = {
        thingList: thingList.filter(d => requested.some(r => r.id === d.itemData.deviceid)),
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
}
Ws.prototype.requestUpdate = async () => {}
