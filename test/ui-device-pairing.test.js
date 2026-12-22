import { beforeEach, describe, expect, it, vi } from 'vitest'

import { readInventory } from '../lib/homebridge-ui/device-management.js'
import { addDevice } from '../lib/homebridge-ui/device-pairing.js'
import { request } from '../lib/matterdesk/provider.mjs'

vi.mock('../lib/homebridge-ui/device-management.js', () => ({
  readInventory: vi.fn(),
}))
vi.mock('../lib/matterdesk/provider.mjs', () => ({
  request: vi.fn(),
}))

const client = { aToken: 'access-token', axiosClient: {} }
const wifi = {
  kind: 'wifi',
  name: 'New switch',
  familyId: 'home-one',
  roomId: 'room-one',
  deviceId: '1000000001',
  chipId: 'chip123',
  digest: 'A'.repeat(64),
}
const gsm = {
  kind: 'gsm',
  name: 'New modem',
  familyId: 'home-one',
  qrCode: 'https://api.coolkit.cc:8080/api/user/device/addGsm?id=348512d49379bb0acace4598e14fc450',
}

function inventory(devices = []) {
  return {
    homes: [
      {
        id: 'home-one',
        roomList: [
          { id: 'room-one' },
        ],
      },
      {
        id: 'home-two',
        roomList: [
          { id: 'room-two' },
        ],
      },
    ],
    devices: new Map(devices.map((device) => {
      const row = {
        itemType: device.itemType || 1,
        itemData: {
          deviceid: device.deviceId,
          apikey: 'private-canary',
          params: { private: 'private-canary' },
          name: device.name,
          family: { roomid: device.roomId, familyid: device.familyId },
        },
      }
      return [
        device.deviceId,
        { row, homeId: device.familyId },
      ]
    })),
  }
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('registering devices in the eWeLink account', () => {
  it('registers a provisioned Wi-Fi device with the documented vendor request and verifies readback', async () => {
    readInventory.mockResolvedValueOnce(inventory())
    request.mockResolvedValueOnce({
      itemType: 1,
      itemData: { deviceid: wifi.deviceId },
    })
    readInventory.mockResolvedValueOnce(inventory([wifi]))
    const result = await addDevice(client, wifi)
    expect(request).toHaveBeenCalledExactlyOnceWith(client, 'POST', 'device/add', {
      name: wifi.name,
      familyid: wifi.familyId,
      roomid: wifi.roomId,
      deviceid: wifi.deviceId,
      chipid: wifi.chipId,
      digest: wifi.digest.toLowerCase(),
    })
    expect(result).toEqual({
      status: 'verified',
      devices: [
        {
          deviceId: wifi.deviceId,
          name: wifi.name,
          familyId: wifi.familyId,
          roomId: wifi.roomId,
        },
      ],
    })
    expect(JSON.stringify(result)).not.toContain('private-canary')
  })

  it('accepts the documented GSM QR format and reads all registered devices', async () => {
    readInventory.mockResolvedValueOnce(inventory())
    request.mockResolvedValueOnce({
      thingList: [
        {
          itemType: 1,
          itemData: { deviceid: 'm1' },
        },
        {
          itemType: 1,
          itemData: { deviceid: 'm2' },
        },
      ],
    })
    readInventory.mockResolvedValueOnce(inventory([
      { ...gsm, deviceId: 'm1', name: 'Modem 1' },
      { ...gsm, deviceId: 'm2', name: 'Modem 2' },
    ]))
    const result = await addDevice(client, gsm)
    expect(request).toHaveBeenCalledExactlyOnceWith(client, 'POST', 'device/add-gsm', {
      name: gsm.name,
      familyid: gsm.familyId,
      id: '348512d49379bb0acace4598e14fc450',
    })
    expect(result.status).toBe('verified')
    expect(result.devices.map(device => device.deviceId)).toEqual(['m1', 'm2'])
  })

  it('rejects a room belonging to a different home before the vendor mutation', async () => {
    readInventory.mockResolvedValueOnce(inventory())
    await expect(addDevice(client, { ...wifi, roomId: 'room-two' })).rejects.toThrow('Select a room in the chosen home')
    expect(request).not.toHaveBeenCalled()
  })

  it('rejects invalid provisioning credentials and QR URLs', async () => {
    await expect(addDevice(client, { ...wifi, digest: 'invalid' })).rejects.toThrow('device digest')
    await expect(addDevice(client, { ...gsm, qrCode: 'https://example.invalid/?id=1234' })).rejects.toThrow('GSM device QR code')
    expect(readInventory).not.toHaveBeenCalled()
    expect(request).not.toHaveBeenCalled()
  })

  it('preserves existing registrations without sending a repeated command', async () => {
    readInventory.mockResolvedValueOnce(inventory([wifi]))
    await expect(addDevice(client, wifi)).resolves.toMatchObject({ status: 'alreadyRegistered' })
    expect(request).not.toHaveBeenCalled()
  })

  it('reports accepted registration separately when readback has not confirmed it', async () => {
    readInventory.mockResolvedValueOnce(inventory())
    request.mockResolvedValueOnce({
      itemType: 1,
      itemData: { deviceid: wifi.deviceId },
    })
    readInventory.mockResolvedValueOnce(inventory([
      { ...wifi, roomId: '' },
    ]))
    await expect(addDevice(client, wifi)).resolves.toMatchObject({
      status: 'accepted',
      devices: [
        { roomId: '' },
      ],
    })
  })

  it('recovers a lost Wi-Fi registration response from a fresh inventory without retrying', async () => {
    readInventory.mockResolvedValueOnce(inventory())
    request.mockRejectedValueOnce(new Error('private-canary'))
    readInventory.mockResolvedValueOnce(inventory([wifi]))
    await expect(addDevice(client, wifi)).resolves.toMatchObject({ status: 'verified' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('keeps provider error payloads out of errors if a lost response cannot be verified', async () => {
    readInventory.mockResolvedValueOnce(inventory())
    request.mockRejectedValueOnce(new Error('private-canary'))
    readInventory.mockResolvedValueOnce(inventory())
    await expect(addDevice(client, wifi)).rejects.toThrow('Refresh account devices before retrying')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('serializes concurrent Wi-Fi registration attempts', async () => {
    readInventory.mockResolvedValueOnce(inventory()).mockResolvedValue(inventory([wifi]))
    request.mockResolvedValueOnce({
      itemType: 1,
      itemData: { deviceid: wifi.deviceId },
    })
    const [first, second] = await Promise.all([
      addDevice(client, wifi),
      addDevice(client, wifi),
    ])
    expect(first.status).toBe('verified')
    expect(second.status).toBe('alreadyRegistered')
    expect(request).toHaveBeenCalledTimes(1)
  })
})
