import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { request } from '../matterdesk/provider.mjs'
import { RemoteBleTransport } from './ble-radio-proxy.js'
import { BlueZBleTransport } from './ble-transport.js'
import { readInventory } from './device-management.js'
import { addDevice } from './device-pairing.js'
import { deviceDispatchHost, validateWifiCredentials } from './wifi-pairing-protocol.js'

const iv = Buffer.from('0000000000000000')
const scanLifetime = 120_000

function supportedFactory(factory, deviceId) {
  // This profile is used by the WHDZ04 eWeLink metering plug. Other
  // CoolKit Bluetooth devices may use different enrollment protocols.
  if (factory?.deviceid !== deviceId || factory.model !== 'LN-882-MPS'
    || String(factory.uiid) !== '182' || String(factory.pairMode) !== '0'
    || typeof factory.secretKey !== 'string' || !/^[\da-f]{32}$/i.test(factory.secretKey)) {
    throw new Error('This Bluetooth pairing profile is not supported by the plugin.')
  }
  return Buffer.from(factory.secretKey, 'hex')
}

function encrypt(key, text) {
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([
    cipher.update(text, 'utf8'),
    cipher.final(),
  ]).toString('base64')
}

function decrypt(key, text) {
  if (typeof text !== 'string' || !/^[\da-z+/]+={0,2}$/i.test(text) || text.length % 4 !== 0) {
    throw new Error('Unexpected Bluetooth pairing response.')
  }
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, iv)
    return Buffer.concat([
      decipher.update(text, 'base64'),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    throw new Error('Could not authenticate the selected Bluetooth device.')
  }
}

function zeroStatus(response, message, extended = false) {
  if (!response.length || (!extended && response.length !== 1) || response[0] !== 0) {
    throw new Error(message)
  }
}

export async function authenticateBleDevice(connection, key, signal) {
  const appChallenge = randomUUID()
  const response = await connection.exchange(0, Buffer.from(encrypt(key, appChallenge)), { responseCmd: 1, signal })
  const deviceChallenge = decrypt(key, response.toString('ascii'))
  if (!/^[\x21-\x7E]{1,128}$/.test(deviceChallenge)) {
    throw new Error('Invalid Bluetooth device challenge.')
  }
  const confirmation = await connection.exchange(2, Buffer.from(encrypt(key, `${appChallenge}_${deviceChallenge}`)), { responseCmd: 3, signal })
  zeroStatus(confirmation, 'Bluetooth device authentication failed.')
}

export function parseIdentity(response, key, selectedId) {
  const fields = []
  let position = 0
  for (let index = 0; index < 3; index++) {
    const length = response[position]
    position++
    if (!length || position + length > response.length) {
      throw new Error('Invalid Bluetooth factory identity.')
    }
    fields.push(response.subarray(position, position + length).toString('ascii'))
    position += length
  }
  const [deviceId, encryptedApiKey, encryptedChip] = fields
  if (position !== response.length || deviceId !== selectedId) {
    throw new Error('The Bluetooth device does not match the selected device ID.')
  }
  const apiKey = decrypt(key, encryptedApiKey)
  const chipId = decrypt(key, encryptedChip)
  if (!/^[\x21-\x7E]{8,128}$/.test(apiKey) || !/^[\x21-\x7E]{1,128}$/.test(chipId)) {
    throw new Error('Invalid Bluetooth factory identity.')
  }
  return {
    deviceId,
    chipId,
    digest: createHash('sha256').update(deviceId + apiKey).digest('hex'),
  }
}

export function wifiPacket(key, ssid, password) {
  const network = Buffer.from(ssid)
  const encryptedPassword = Buffer.from(password
    ? encrypt(key, password)
    : '')
  // SSID length, SSID, already-connected flag, device timeout, password length.
  return Buffer.concat([
    Buffer.from([network.length]),
    network,
    Buffer.from([0, 20, encryptedPassword.length]),
    encryptedPassword,
  ])
}

function cloudPacket(httpHost) {
  deviceDispatchHost(httpHost)
  const url = Buffer.from(`https://${httpHost.slice(0, 2)}-api.coolkit.cc:8080/api/user/device/update`)
  const length = Buffer.alloc(2)
  length.writeUInt16LE(url.length)
  return Buffer.concat([length, url])
}

function targetLocation(inventory, input, deviceId) {
  const name = typeof input.name === 'string'
    ? input.name.trim()
    : ''
  const { familyId, roomId = '' } = input
  if (!name || Buffer.byteLength(name) > 160 || /[\p{Cc}\p{Cs}]/u.test(name) || typeof roomId !== 'string') {
    throw new Error('Enter a valid device name and destination.')
  }
  const home = inventory.homes.find(home => home.id === familyId)
  if (!home || (roomId && !home.roomList?.some(room => room.id === roomId))) {
    throw new Error('Select a home and room from this eWeLink account.')
  }
  const existing = inventory.devices.get(deviceId)
  if (existing && (existing.row.itemType !== 1 || existing.homeId !== familyId
    || existing.row.itemData.name !== name || (existing.row.itemData.family?.roomid || '') !== roomId)) {
    throw new Error('The selected device is already listed with a different owner, name or location. Check the account before pairing.')
  }
  return { name, familyId, roomId }
}

export class BlePairing {
  constructor({ client, transport, storagePath, getLanReachability, factory = deviceId => request(client, 'GET', 'device/fdbaseinfo', { deviceid: deviceId }) }) {
    this.client = client
    this.transport = transport
    this.storagePath = storagePath
    this.getLanReachability = getLanReachability
    this.factory = factory
    this.session = null
    this.scanResult = null
    this.busy = false
    this.controller = new AbortController()
  }

  async getTransport() {
    if (this.transport) {
      return this.transport
    }
    if (this.storagePath) {
      const radioPath = join(this.storagePath, 'ewelink-ble-radio.json')
      try {
        const file = await stat(radioPath)
        if (!file.isFile() || (file.mode & 0o077) !== 0 || file.size > 4096) {
          throw new Error('Invalid Bluetooth radio configuration.')
        }
        const { port, token } = JSON.parse(await readFile(radioPath, 'utf8'))
        this.transport = new RemoteBleTransport({ port, token })
        return this.transport
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw new Error('The Bluetooth radio companion configuration is invalid.')
        }
      }
    }
    this.transport = new BlueZBleTransport()
    return this.transport
  }

  async scan() {
    if (this.busy) {
      throw new Error('A Bluetooth pairing operation is in progress.')
    }
    if (!this.client?.aToken || !this.client.axiosClient) {
      throw new Error('Connect the configured eWeLink account before pairing.')
    }
    deviceDispatchHost(this.client.httpHost)
    this.busy = true
    this.scanResult = null
    try {
      const transport = await this.getTransport()
      const discovered = await transport.scan({ durationMs: 10000, signal: this.controller.signal })
      const devices = discovered.filter(device => discovered.filter(other => other.id === device.id).length === 1)
      const scanToken = randomBytes(16).toString('hex')
      this.scanResult = {
        scanToken,
        devices,
        expiresAt: Date.now() + scanLifetime,
        httpHost: this.client.httpHost,
      }
      return {
        scanToken,
        devices: devices.map(({ id, name }) => ({ id, name })),
        expiresAt: this.scanResult.expiresAt,
      }
    } finally {
      this.busy = false
    }
  }

  async pair(input) {
    if (this.busy) {
      throw new Error('A Bluetooth pairing operation is in progress.')
    }
    const selection = this.scanResult
    const selected = selection?.devices.find(device => device.id === input.deviceId)
    if (!selected || selection.scanToken !== input.scanToken || Date.now() >= selection.expiresAt
      || selection.httpHost !== this.client.httpHost) {
      throw new Error('Scan for the Bluetooth device again before pairing.')
    }
    validateWifiCredentials(input.ssid, input.password)
    this.busy = true
    this.scanResult = null
    let connection
    let key
    const signal = this.controller.signal
    try {
      const intent = targetLocation(await readInventory(this.client), input, selected.id)
      key = supportedFactory(await this.factory(selected.id), selected.id)
      const session = this.session = {
        scanToken: input.scanToken,
        deviceId: selected.id,
        intent,
        provisioning: 'notSent',
        registration: 'pending',
      }
      connection = await this.transport.connect({ id: selected.id, address: selected.address, signal })
      await authenticateBleDevice(connection, key, signal)
      // Allow the device's pairing state machine to finish processing the
      // authentication acknowledgement before transferring Wi-Fi settings.
      await delay(600, undefined, { signal })
      session.provisioning = 'wifiPending'
      const wifi = await connection.exchange(13, wifiPacket(key, input.ssid, input.password), { responseCmd: 14, timeoutMs: 35000, signal })
      // WHDZ04 appends device network details after the Wi-Fi status byte.
      zeroStatus(wifi, 'The Bluetooth device could not join the selected Wi-Fi network.', true)
      session.provisioning = 'wifiConnected'
      await delay(500, undefined, { signal })
      const identity = parseIdentity(await connection.exchange(9, Buffer.alloc(0), { responseCmd: 10, signal }), key, selected.id)
      await addDevice(this.client, {
        kind: 'wifi',
        ...intent,
        ...identity,
      })
      const registered = await readInventory(this.client)
      const entry = registered.devices.get(selected.id)
      if (entry?.row.itemType !== 1 || entry.homeId !== intent.familyId) {
        throw new Error('Account registration is not yet confirmed. Check the device status before retrying.')
      }
      session.registration = 'verified'
      session.provisioning = 'dispatchPending'
      try {
        const response = await connection.exchange(11, cloudPacket(selection.httpHost), { responseCmd: 12, signal })
        session.provisioning = response[0] === 0
          ? 'accepted'
          : 'rejected'
      } catch {
        // A device can leave BLE pairing as soon as it receives the endpoint.
        // Check the account for its online status before attempting again.
        session.provisioning = 'dispatchUnknown'
      }
      return await this.status(input)
    } finally {
      key?.fill(0)
      try {
        await connection?.close()
      } finally {
        this.busy = false
      }
    }
  }

  async status({ deviceId, scanToken }) {
    const session = this.session
    if (!session || session.deviceId !== deviceId || session.scanToken !== scanToken) {
      throw new Error('Scan and pair a Bluetooth device first.')
    }
    const inventory = await readInventory(this.client).catch(() => null)
    const entry = inventory?.devices.get(deviceId)
    const device = entry?.row.itemData
    const registered = entry?.row.itemType === 1 && entry.homeId === session.intent.familyId
    const online = registered && device.online === true
    const metadataVerified = registered && device.name === session.intent.name
      && (device.family?.roomid || '') === session.intent.roomId
    const verified = online && metadataVerified && ['accepted', 'dispatchUnknown'].includes(session.provisioning)
    const lanReachable = registered && this.getLanReachability?.(deviceId) === true
    const verifiedLan = !verified && lanReachable && metadataVerified && session.provisioning === 'accepted'
    return {
      status: verified
        ? 'verified'
        : verifiedLan ? 'verifiedLan' : 'pending',
      deviceId,
      online,
      lanReachable,
      registration: registered ? 'verified' : session.registration,
      provisioning: session.provisioning,
      message: verified
        ? 'Bluetooth pairing verified. The device is registered and online.'
        : verifiedLan
          ? 'The device is registered and reachable on your local network. eWeLink cloud connectivity is still pending.'
          : 'Pairing is not yet verified. Keep the device powered and check its account connection before rescanning.',
    }
  }

  async close() {
    this.controller.abort()
    await this.transport?.close()
  }
}
