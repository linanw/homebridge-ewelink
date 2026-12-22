import { createHash } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readInventory } from '../lib/homebridge-ui/device-management.js'
import { addDevice } from '../lib/homebridge-ui/device-pairing.js'
import {
  deviceDispatchHost,
  readPairingIdentity,
  sendPairingInfo,
} from '../lib/homebridge-ui/wifi-pairing-protocol.js'
import { WifiPairing } from '../lib/homebridge-ui/wifi-pairing.js'

vi.mock('../lib/homebridge-ui/device-management.js', () => ({
  readInventory: vi.fn(),
}))
vi.mock('../lib/homebridge-ui/device-pairing.js', () => ({
  addDevice: vi.fn(),
}))

const client = {
  aToken: 'access-token',
  axiosClient: {},
  httpHost: 'as-apia.coolkit.cc',
}
const device = {
  deviceid: '1000000001',
  chipid: '00123456',
  apikey: 'factory-api-key-private',
  accept: 'post',
}
const digest = createHash('sha256').update(device.deviceid + device.apikey).digest('hex')
const location = {
  name: 'New switch',
  familyId: 'home-one',
  roomId: 'room-one',
}
const credentials = {
  ssid: 'My Wi-Fi',
  password: 'private-wifi-password',
}
const identityURL = 'http://10.10.7.1/device'
const provisionURL = 'http://10.10.7.1/ap'

function response(body) {
  return new Response(JSON.stringify(body))
}

function inventory(entry) {
  const devices = new Map()
  if (entry) {
    devices.set(device.deviceid, {
      homeId: entry.familyId ?? location.familyId,
      row: {
        itemType: entry.itemType ?? 1,
        itemData: {
          deviceid: device.deviceid,
          name: entry.name ?? location.name,
          family: { roomid: entry.roomId ?? location.roomId },
          online: entry.online ?? false,
          apikey: 'cloud-api-key-private',
        },
      },
    })
  }
  return {
    homes: [
      {
        id: location.familyId,
        roomList: [
          { id: location.roomId },
        ],
      },
    ],
    devices,
  }
}

function fixture() {
  let ap = device
  let account
  let delivery = 'accepted'
  const fetchImpl = vi.fn(async (url) => {
    if (url === identityURL) {
      return response(ap)
    }
    expect(url).toBe(provisionURL)
    expect(account).toBeDefined()
    if (delivery === 'unknown') {
      throw new Error('sensitive error data')
    }
    if (delivery === 'rejected') {
      return response({ error: 1 })
    }
    account.online = true
    return response({ error: 0 })
  })
  readInventory.mockImplementation(async () => inventory(account))
  addDevice.mockImplementation(async () => {
    expect(fetchImpl.mock.calls.filter(([url]) => url === provisionURL)).toHaveLength(0)
    account = { online: false }
    return { status: 'verified' }
  })
  const pairing = new WifiPairing({ client, fetchImpl })
  const pair = async (detected, overrides = {}) => pairing.pair({
    ...detected,
    ...location,
    ...credentials,
    ...overrides,
  })
  return {
    pairing,
    pair,
    fetchImpl,
    setAP: value => ap = value,
    setAccount: value => account = value,
    setDelivery: value => delivery = value,
  }
}

beforeEach(() => vi.resetAllMocks())

describe('compatible-mode provisioning protocol', () => {
  it('retrieves factory identity and exposes only the registration digest', async () => {
    const fetchImpl = vi.fn(async () => response(device))
    await expect(readPairingIdentity(undefined, { fetchImpl })).resolves.toEqual({
      deviceId: device.deviceid,
      chipId: device.chipid,
      digest,
    })
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      identityURL,
      expect.objectContaining({ method: 'GET', redirect: 'error' }),
    )
  })

  it('validates regional dispatch and sends only the fixed provisioning payload', async () => {
    const fetchImpl = vi.fn(async () => response({ error: 0 }))
    expect(deviceDispatchHost('cn-apia.coolkit.cn')).toBe('cn-dispd.coolkit.cn')
    expect(deviceDispatchHost('eu-apia.coolkit.cc')).toBe('eu-dispd.coolkit.cc')
    expect(deviceDispatchHost('us-apia.coolkit.cc')).toBe('us-dispd.coolkit.cc')
    await expect(sendPairingInfo('10.10.7.1', { httpHost: client.httpHost, ...credentials }, { fetchImpl })).resolves.toBe('accepted')
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      provisionURL,
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: 4,
          serverName: 'as-dispd.coolkit.cc',
          port: 443,
          ...credentials,
        }),
      }),
    )
  })

  it('allows dispatch-only provisioning when Quick Pairing already sent Wi-Fi credentials', async () => {
    const fetchImpl = vi.fn(async () => response({ error: 0 }))
    await expect(sendPairingInfo('192.168.3.9', { httpHost: client.httpHost }, { fetchImpl })).resolves.toBe('accepted')
    expect(fetchImpl.mock.calls[0][0]).toBe('http://192.168.3.9/ap')
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      version: 4,
      serverName: 'as-dispd.coolkit.cc',
      port: 443,
    })
  })

  it('does not allow arbitrary destinations or invalid network credentials', async () => {
    const fetchImpl = vi.fn()
    await expect(readPairingIdentity('8.8.8.8', { fetchImpl })).rejects.toThrow('private IPv4')
    await expect(readPairingIdentity('10.10.7.1:80', { fetchImpl })).rejects.toThrow('local IPv4')
    await expect(sendPairingInfo('10.10.7.1', { httpHost: 'example.org', ...credentials }, { fetchImpl })).rejects.toThrow('supported eWeLink')
    await expect(sendPairingInfo('10.10.7.1', { httpHost: client.httpHost, ssid: 'x', password: 'short' }, { fetchImpl })).rejects.toThrow('Wi-Fi password')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('sanitizes malformed or oversized factory-identity responses and distinguishes unknown and rejected provisioning', async () => {
    const bad = vi.fn(async () => response({ deviceid: '1000000001', apikey: 'secret' }))
    await expect(readPairingIdentity(undefined, { fetchImpl: bad })).rejects.toThrow('valid factory identity')
    await expect(readPairingIdentity(undefined, {
      fetchImpl: async () => response({
        body: 'x'.repeat(9000),
      }),
    })).rejects.toThrow('did not respond')
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error('private-wifi-password'))
      .mockResolvedValueOnce(response({ error: 1 }))
    const input = { httpHost: client.httpHost, ...credentials }
    await expect(sendPairingInfo('10.10.7.1', input, { fetchImpl })).resolves.toBe('unknown')
    await expect(sendPairingInfo('10.10.7.1', input, { fetchImpl })).resolves.toBe('rejected')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})

describe('account-bound Compatible-mode pairing', () => {
  it('binds the discovered device before sending Wi-Fi credentials and verifies cloud online status', async () => {
    const { pairing, pair, fetchImpl } = fixture()
    const detected = await pairing.detect()
    expect(detected).toMatchObject({
      deviceId: device.deviceid,
      chipId: device.chipid,
      region: 'as',
    })
    expect(JSON.stringify(detected)).not.toContain(device.apikey)
    expect(JSON.stringify(detected)).not.toContain(digest)
    const result = await pair(detected)
    expect(addDevice).toHaveBeenCalledExactlyOnceWith(client, {
      kind: 'wifi',
      ...location,
      deviceId: device.deviceid,
      chipId: device.chipid,
      digest,
    })
    expect(result).toMatchObject({
      status: 'verified',
      registration: 'verified',
      provisioning: 'accepted',
      online: true,
    })
    const projection = JSON.stringify(result)
    expect(projection).not.toContain('private')
    expect(projection).not.toContain(digest)
    await expect(pair(detected)).resolves.toMatchObject({ status: 'verified' })
    expect(addDevice).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls.filter(([url]) => url === provisionURL)).toHaveLength(1)
  })

  it('refuses an AP swapped after device detection before cloud binding', async () => {
    const { pairing, pair, setAP, fetchImpl } = fixture()
    const detected = await pairing.detect()
    setAP({ ...device, apikey: 'different-factory-key' })
    await expect(pair(detected)).rejects.toThrow('changed. Detect')
    expect(addDevice).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls.some(([url]) => url === provisionURL)).toBe(false)
  })

  it('rechecks the device after cloud registration before transmitting network credentials', async () => {
    const { pairing, pair, setAP, setAccount, fetchImpl } = fixture()
    addDevice.mockImplementation(async () => {
      setAccount({ online: false })
      setAP({ ...device, deviceid: '1000000002' })
      return { status: 'verified' }
    })
    const detected = await pairing.detect()
    await expect(pair(detected)).rejects.toThrow('changed. Detect')
    expect(fetchImpl.mock.calls.some(([url]) => url === provisionURL)).toBe(false)
  })

  it('never provisions Wi-Fi if account registration is unconfirmed or retries the uncertain binding', async () => {
    const { pairing, pair, setAccount, fetchImpl } = fixture()
    addDevice.mockRejectedValue(new Error('private vendor response'))
    const detected = await pairing.detect()
    await expect(pair(detected)).resolves.toMatchObject({
      status: 'pending',
      registration: 'pending',
      provisioning: 'notSent',
      online: false,
    })
    await expect(pair(detected)).resolves.toMatchObject({ provisioning: 'notSent' })
    expect(addDevice).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls.some(([url]) => url === provisionURL)).toBe(false)
    setAccount({ online: false })
    await expect(pairing.status(detected)).resolves.toMatchObject({ registration: 'verified', provisioning: 'notSent' })
    await expect(pair(detected)).resolves.toMatchObject({ status: 'verified' })
    expect(addDevice).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls.filter(([url]) => url === provisionURL)).toHaveLength(1)
  })

  it('does not repeat an uncertain AP write and verifies via account status', async () => {
    const { pairing, pair, setAccount, setDelivery, fetchImpl } = fixture()
    setDelivery('unknown')
    const detected = await pairing.detect()
    await expect(pair(detected)).resolves.toMatchObject({
      status: 'pending',
      provisioning: 'unknown',
      registration: 'verified',
    })
    await expect(pair(detected)).resolves.toMatchObject({ provisioning: 'unknown' })
    expect(fetchImpl.mock.calls.filter(([url]) => url === provisionURL)).toHaveLength(1)
    setAccount({ online: true })
    await expect(pairing.status(detected)).resolves.toMatchObject({ status: 'verified', online: true })
  })

  it('allows an explicit correction after an acknowledged AP rejection', async () => {
    const { pairing, pair, setDelivery, fetchImpl } = fixture()
    setDelivery('rejected')
    const detected = await pairing.detect()
    const rejected = await pair(detected)
    expect(rejected).toMatchObject({ provisioning: 'rejected', registration: 'verified', status: 'pending' })
    expect(rejected.message).toContain('rejected')
    setDelivery('accepted')
    await expect(pair(detected, { password: 'corrected-password' })).resolves.toMatchObject({ status: 'verified' })
    expect(addDevice).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls.filter(([url]) => url === provisionURL)).toHaveLength(2)
  })

  it('rejects an unrelated or shared account registration, invalid destination or stale token', async () => {
    const { pairing, pair, setAccount, fetchImpl } = fixture()
    const detected = await pairing.detect()
    await expect(pair(detected, { pairingToken: 'invalid' })).rejects.toThrow('Detect the pairing device')
    await expect(pair(detected, { familyId: 'another-home' })).rejects.toThrow('Select a home')
    setAccount({ itemType: 2 })
    await expect(pair(detected)).rejects.toThrow('shared with this account')
    expect(addDevice).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls.some(([url]) => url === provisionURL)).toBe(false)
  })
})
