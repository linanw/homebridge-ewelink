import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readInventory } from '../lib/homebridge-ui/device-management.js'
import { addDevice } from '../lib/homebridge-ui/device-pairing.js'
import { QuickWifiPairing } from '../lib/homebridge-ui/esptouch-pairing.js'
import { discoverQuickPairingDevice, listQuickPairingInterfaces } from '../lib/homebridge-ui/esptouch.js'
import { readPairingIdentity, sendPairingInfo } from '../lib/homebridge-ui/wifi-pairing-protocol.js'

vi.mock('../lib/homebridge-ui/device-management.js', () => ({
  readInventory: vi.fn(),
}))
vi.mock('../lib/homebridge-ui/device-pairing.js', () => ({
  addDevice: vi.fn(),
}))
vi.mock('../lib/homebridge-ui/esptouch.js', async original => ({
  ...await original(),
  discoverQuickPairingDevice: vi.fn(),
  listQuickPairingInterfaces: vi.fn(),
}))
vi.mock('../lib/homebridge-ui/wifi-pairing-protocol.js', async original => ({
  ...await original(),
  readPairingIdentity: vi.fn(),
  sendPairingInfo: vi.fn(),
}))

const client = { aToken: 'token', axiosClient: {}, httpHost: 'eu-apia.coolkit.cc' }
const local = { address: '192.168.1.42', name: 'eth0', netmask: '255.255.255.0' }
const peer = { address: '192.168.1.91', mac: '02:03:04:05:06:08', local }
const identity = {
  deviceId: '1000000001',
  chipId: 'chip123',
  digest: 'c'.repeat(64),
}
const destination = {
  deviceId: identity.deviceId,
  familyId: 'home-one',
  roomId: 'room-one',
  name: 'New switch',
}
const input = {
  ssid: 'Home',
  bssid: '020304050607',
  password: 'pass1234',
  localAddress: local.address,
}

function inventory({ online = true, itemType = 1, homeId = destination.familyId } = {}) {
  return {
    devices: new Map([
      [
        identity.deviceId,
        {
          homeId,
          row: {
            itemType,
            itemData: {
              deviceid: identity.deviceId,
              family: { roomid: destination.roomId },
              name: destination.name,
              online,
            },
          },
        },
      ],
    ]),
  }
}

let manager

beforeEach(() => {
  vi.resetAllMocks()
  manager = new QuickWifiPairing(client)
  discoverQuickPairingDevice.mockResolvedValue(peer)
  listQuickPairingInterfaces.mockReturnValue([
    { name: local.name, address: local.address },
  ])
  readPairingIdentity.mockResolvedValue(identity)
  addDevice.mockResolvedValue({
    status: 'verified',
    devices: [destination],
  })
  sendPairingInfo.mockResolvedValue('accepted')
  readInventory.mockResolvedValue(inventory())
})

describe('eWeLink Quick Wi-Fi pairing', () => {
  it('confirms hardware, cloud registration, dispatch configuration and online readback in order', async () => {
    const selection = await manager.discover(input)
    expect(selection).toMatchObject({ deviceId: identity.deviceId, address: peer.address, mac: peer.mac })
    expect(JSON.stringify(selection)).not.toContain(identity.digest)
    expect(JSON.stringify(selection)).not.toContain(input.password)
    expect(addDevice).not.toHaveBeenCalled()
    expect(sendPairingInfo).not.toHaveBeenCalled()
    const result = await manager.bind({ ...destination, token: selection.token })
    expect(addDevice).toHaveBeenCalledWith(client, {
      kind: 'wifi',
      ...identity,
      ...destination,
    })
    expect(sendPairingInfo).toHaveBeenCalledExactlyOnceWith(peer.address, { httpHost: client.httpHost })
    expect(readPairingIdentity).toHaveBeenCalledTimes(3)
    expect(readPairingIdentity.mock.invocationCallOrder[1]).toBeLessThan(addDevice.mock.invocationCallOrder[0])
    expect(addDevice.mock.invocationCallOrder[0]).toBeLessThan(readInventory.mock.invocationCallOrder[0])
    expect(readInventory.mock.invocationCallOrder[0]).toBeLessThan(sendPairingInfo.mock.invocationCallOrder[0])
    expect(result).toMatchObject({
      status: 'verified',
      registrationStatus: 'verified',
      online: true,
      provisioning: 'accepted',
      devices: [destination],
    })
    await expect(manager.bind({ ...destination, token: selection.token })).rejects.toThrow('selection expired')
    expect(addDevice).toHaveBeenCalledTimes(1)
  })

  it('blocks a different token, device ID or replaced device', async () => {
    const selection = await manager.discover(input)
    await expect(manager.bind({ ...destination, token: 'wrong' })).rejects.toThrow('selection expired')
    await expect(manager.bind({ ...destination, token: selection.token, deviceId: 'unrelated' })).rejects.toThrow('selection expired')
    readPairingIdentity.mockResolvedValueOnce({
      ...identity,
      digest: 'd'.repeat(64),
    })
    await expect(manager.bind({ ...destination, token: selection.token })).rejects.toThrow('address changed')
    expect(addDevice).not.toHaveBeenCalled()
  })

  it('does not send dispatch when fresh cloud ownership is missing', async () => {
    const selection = await manager.discover(input)
    readInventory.mockResolvedValueOnce({
      devices: new Map(),
    })
    await expect(manager.bind({ ...destination, token: selection.token })).resolves.toMatchObject({ status: 'accepted', provisioning: 'notStarted' })
    expect(sendPairingInfo).not.toHaveBeenCalled()
  })

  it('cannot configure shared devices or those registered in another home', async () => {
    for (const existing of [
      { itemType: 2 },
      { homeId: 'other-home' },
    ]) {
      readInventory.mockResolvedValueOnce(inventory(existing))
      const selection = await manager.discover(input)
      await expect(manager.bind({ ...destination, token: selection.token })).rejects.toThrow('shared or belongs to a different home')
    }
    expect(sendPairingInfo).not.toHaveBeenCalled()
  })

  it('does not send dispatch to a replaced IP address after registration', async () => {
    const selection = await manager.discover(input)
    readPairingIdentity.mockResolvedValueOnce(identity).mockResolvedValueOnce({ ...identity, deviceId: 'other' })
    readInventory.mockResolvedValue(inventory({ online: false }))
    await expect(manager.bind({ ...destination, token: selection.token })).resolves.toMatchObject({
      status: 'accepted',
      registrationStatus: 'verified',
      provisioning: 'notStarted',
      online: false,
    })
    expect(sendPairingInfo).not.toHaveBeenCalled()
  })

  it.each([true, false])('reports uncertain dispatch according to actual online readback (%s)', async (online) => {
    sendPairingInfo.mockResolvedValue('unknown')
    readInventory.mockResolvedValue(inventory({ online }))
    const selection = await manager.discover(input)
    await expect(manager.bind({ ...destination, token: selection.token })).resolves.toMatchObject({
      status: online ? 'verified' : 'accepted',
      provisioning: 'unknown',
      online,
    })
    expect(sendPairingInfo).toHaveBeenCalledOnce()
  })
})
