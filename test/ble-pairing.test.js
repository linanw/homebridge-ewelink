import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BlePairing } from '../lib/homebridge-ui/ble-pairing.js'
import { readInventory } from '../lib/homebridge-ui/device-management.js'
import { addDevice } from '../lib/homebridge-ui/device-pairing.js'

vi.mock('../lib/homebridge-ui/device-management.js', () => ({
  readInventory: vi.fn(),
}))
vi.mock('../lib/homebridge-ui/device-pairing.js', () => ({
  addDevice: vi.fn(),
}))

const id = '1000000001'
const factory = {
  deviceid: id,
  model: 'LN-882-MPS',
  uiid: '182',
  pairMode: 0,
  secretKey: '00112233445566778899aabbccddeeff',
}
const key = Buffer.from(factory.secretKey, 'hex')
const iv = Buffer.from('0000000000000000')
const location = { name: 'Metering plug', familyId: 'home-one', roomId: 'room-one' }
const network = { ssid: '家庭 Wi-Fi', password: 'password123' }
const client = { httpHost: 'as-apia.coolkit.cc', aToken: 'token', axiosClient: {} }
const device = { id, name: 'ck_1000000001', address: 'AA:BB:CC:DD:EE:FF' }

function encrypt(text) {
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([
    cipher.update(text),
    cipher.final(),
  ]).toString('base64')
}

function decrypt(bytes) {
  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  return Buffer.concat([
    decipher.update(bytes.toString(), 'base64'),
    decipher.final(),
  ]).toString()
}

function identityPacket(deviceId) {
  return Buffer.concat([
    deviceId,
    encrypt('private-device-api-key'),
    encrypt('923456'),
  ].flatMap((field) => {
    const data = Buffer.from(field)
    return [
      Buffer.from([data.length]),
      data,
    ]
  }))
}

function inventory(online = null) {
  return {
    homes: [
      {
        id: location.familyId,
        roomList: [
          { id: location.roomId },
        ],
      },
    ],
    devices: online === null
      ? new Map()
      : new Map([
          [
            id,
            {
              homeId: location.familyId,
              row: {
                itemType: 1,
                itemData: {
                  name: location.name,
                  family: { roomid: location.roomId },
                  online,
                },
              },
            },
          ],
        ]),
  }
}

function fixture({ metadata = factory, confirmation = 0, connected = 0, dispatch = 0, identity = id, cloudOnline = true, lanReachable = false } = {}) {
  let challenge
  let account = inventory()
  const exchange = vi.fn(async (command, payload, options) => {
    expect(options.responseCmd).toBe(command + 1)
    switch (command) {
      case 0:
        challenge = decrypt(payload)
        expect(challenge).toHaveLength(36)
        return Buffer.from(encrypt('device-challenge'))
      case 2:
        expect(decrypt(payload)).toBe(`${challenge}_device-challenge`)
        return Buffer.from([confirmation])
      case 13: {
        const size = payload[0]
        expect(payload.subarray(1, size + 1).toString()).toBe(network.ssid)
        expect([
          ...payload.subarray(size + 1, size + 3),
        ]).toEqual([0, 20])
        expect(payload[size + 3]).toBe(payload.length - size - 4)
        expect(decrypt(payload.subarray(size + 4))).toBe(network.password)
        return Buffer.from([
          connected,
          11,
          ...Buffer.alloc(29),
        ])
      }
      case 9:
        expect(payload).toHaveLength(0)
        return identityPacket(identity)
      case 11:
        expect(payload.readUInt16LE()).toBe(payload.length - 2)
        expect(payload.subarray(2).toString()).toBe('https://as-api.coolkit.cc:8080/api/user/device/update')
        if (dispatch === 0) {
          account = inventory(cloudOnline)
        }
        return Buffer.from([dispatch])
      default:
        throw new Error('Unexpected command')
    }
  })
  const close = vi.fn(async () => {})
  const transport = {
    scan: vi.fn(async () => [device]),
    connect: vi.fn(async () => ({ exchange, close })),
    close: vi.fn(async () => {}),
  }
  addDevice.mockImplementation(async () => {
    account = inventory(false)
  })
  readInventory.mockImplementation(async () => account)
  const pairing = new BlePairing({
    client,
    transport,
    factory: async () => metadata,
    getLanReachability: () => lanReachable,
  })
  return { pairing, transport, exchange, close }
}

async function pair(pairing) {
  const scan = await pairing.scan()
  expect(scan.devices).toEqual([
    { id, name: device.name },
  ])
  return pairing.pair({
    scanToken: scan.scanToken,
    deviceId: id,
    ...location,
    ...network,
  })
}

describe('bluetooth-assisted eWeLink Wi-Fi pairing', () => {
  beforeEach(() => vi.clearAllMocks())

  it('authenticates, joins Wi-Fi, reads identity, binds the account and verifies online status', async () => {
    const { pairing, exchange, close } = fixture()
    const result = await pair(pairing)
    expect(exchange.mock.calls.map(([command]) => command)).toEqual([0, 2, 13, 9, 11])
    expect(addDevice).toHaveBeenCalledWith(client, {
      kind: 'wifi',
      ...location,
      deviceId: id,
      chipId: '923456',
      digest: createHash('sha256').update(`${id}private-device-api-key`).digest('hex'),
    })
    expect(result).toMatchObject({ status: 'verified', online: true, provisioning: 'accepted' })
    expect(JSON.stringify(result)).not.toContain('private-device-api-key')
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects unsupported profiles before connecting', async () => {
    const { pairing, transport } = fixture({
      metadata: { ...factory, pairMode: 4 },
    })
    await expect(pair(pairing)).rejects.toThrow('profile')
    expect(transport.connect).not.toHaveBeenCalled()
    expect(addDevice).not.toHaveBeenCalled()
  })

  it('never sends Wi-Fi credentials when authentication fails', async () => {
    const { pairing, exchange, close } = fixture({ confirmation: 1 })
    await expect(pair(pairing)).rejects.toThrow('authentication failed')
    expect(exchange.mock.calls.map(([command]) => command)).toEqual([0, 2])
    expect(addDevice).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it('never binds the wrong device or a device that fails Wi-Fi setup', async () => {
    await expect(pair(fixture({ identity: '1000000002' }).pairing)).rejects.toThrow('does not match')
    await expect(pair(fixture({ connected: 1 }).pairing)).rejects.toThrow('could not join')
    expect(addDevice).not.toHaveBeenCalled()
  })

  it('reports pending when account registration succeeds but dispatch is unconfirmed', async () => {
    const result = await pair(fixture({ dispatch: 1 }).pairing)
    expect(result).toMatchObject({
      status: 'pending',
      online: false,
      registration: 'verified',
      provisioning: 'rejected',
    })
  })

  it('reports verified local reachability while cloud presence is still pending', async () => {
    const result = await pair(fixture({ cloudOnline: false, lanReachable: true }).pairing)
    expect(result).toMatchObject({
      status: 'verifiedLan',
      online: false,
      lanReachable: true,
      registration: 'verified',
      provisioning: 'accepted',
    })
  })
})
