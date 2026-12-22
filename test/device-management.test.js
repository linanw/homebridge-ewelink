import { describe, expect, it, vi } from 'vitest'

import { DeviceManagement } from '../lib/homebridge-ui/device-management.js'

function fixture() {
  const homes = [
    {
      id: 'home-a',
      name: 'Home A',
      secret: 'hidden-home-value',
      roomList: [
        { id: 'room-a', name: 'Office' },
        { id: 'room-b', name: 'Office' },
      ],
    },
    {
      id: 'home-b',
      name: 'Home B',
      roomList: [
        { id: 'room-c', name: 'Office' },
      ],
    },
    { id: 'ignored', name: 'Ignored' },
  ]
  const row = {
    itemType: 1,
    itemData: {
      deviceid: 'device-a',
      name: 'Lamp',
      family: { familyid: 'home-a', roomid: 'room-a' },
      apikey: 'hidden-key',
      devicekey: 'hidden-device-key',
      extra: { uiid: 1, model: 'MODULE' },
      params: { fwVersion: '1.0.0', password: 'hidden-password' },
      productModel: 'Lamp model',
      online: true,
    },
  }
  const shared = {
    itemType: 2,
    itemData: { ...row.itemData, deviceid: 'shared', name: 'Shared lamp' },
  }
  const binList = [
    {
      name: 'firmware.bin',
      downloadUrl: 'https://firmware.example/file.bin',
      digest: 'a'.repeat(64),
    },
  ]
  const updates = [
    { deviceid: row.itemData.deviceid, version: '2.0.0', binList },
  ]
  const wrap = data => ({
    data: { error: 0, data },
  })
  const get = vi.fn(async (url, opts) => {
    expect(opts.headers.Authorization).toBe('Bearer hidden-token')
    if (url.endsWith('/family')) {
      return wrap({ familyList: homes })
    }
    if (opts.params.familyid === 'home-a') {
      return wrap({
        thingList: [row, shared],
        total: 2,
      })
    }
    expect(opts.params.familyid).toBe('home-b')
    return wrap({ thingList: [], total: 0 })
  })
  const post = vi.fn(async (url, body) => {
    if (url.endsWith('/device/update-info')) {
      if (body.name !== undefined) {
        row.itemData.name = body.name
      }
      if (body.roomid !== undefined) {
        row.itemData.family.roomid = body.roomid
      }
      return wrap({})
    }
    if (url.endsWith('/device/ota/query')) {
      expect(body.deviceInfoList).toEqual([
        { deviceid: 'device-a', model: 'MODULE', version: row.itemData.params.fwVersion },
      ])
      return wrap({ otaInfoList: updates })
    }
    expect(body).toEqual({
      thingList: [
        { id: row.itemData.deviceid, itemType: 1 },
      ],
    })
    return wrap({
      thingList: [row],
    })
  })
  const client = {
    aToken: 'hidden-token',
    appId: 'fixture',
    httpHost: 'fixture.invalid',
    ignoredHomes: ['ignored'],
    axiosClient: { get, post },
  }
  const sendUpgrade = vi.fn().mockResolvedValue({ status: 'accepted' })
  const onInventory = vi.fn()
  return {
    manager: new DeviceManagement({ client, sendUpgrade, onInventory }),
    row,
    shared,
    get,
    post,
    updates,
    binList,
    sendUpgrade,
    onInventory,
  }
}

describe('authenticated cloud device management', () => {
  it('returns display fields only and keeps shared devices read-only', async () => {
    const { manager, onInventory } = fixture()
    const result = await manager.list()
    expect(result.homes.map(home => home.id)).toEqual(['home-a', 'home-b'])
    expect(result.devices[0]).toMatchObject({
      id: 'device-a',
      owned: true,
      canRename: true,
      canMove: true,
      canUpgrade: true,
      firmware: '1.0.0',
    })
    expect(result.devices[1]).toMatchObject({
      id: 'shared',
      owned: false,
      canRename: false,
      canMove: false,
      canUpgrade: false,
    })
    expect(JSON.stringify(result)).not.toContain('hidden-')
    expect(onInventory).toHaveBeenCalledOnce()
  })

  it('validates home membership and ownership before updating only changed fields', async () => {
    const { manager, post } = fixture()
    await expect(manager.edit({ id: 'shared', name: 'Rename' })).rejects.toThrow('read-only')
    await expect(manager.edit({ id: 'device-a', roomId: 'room-c' })).rejects.toThrow('current eWeLink home')
    await expect(manager.edit({ id: 'unlisted', name: 'Rename' })).rejects.toThrow('unavailable')
    expect(post).not.toHaveBeenCalled()
    const result = await manager.edit({ id: 'device-a', name: 'Lamp', roomId: 'room-b' })
    expect(post).toHaveBeenCalledTimes(1)
    expect(post.mock.calls[0][1]).toEqual({ deviceid: 'device-a', roomid: 'room-b' })
    expect(result).toMatchObject({
      status: 'verified',
      device: { roomId: 'room-b', name: 'Lamp' },
    })
  })

  it('reads back each field after a partial update or lost acknowledgement', async () => {
    const { manager, row, post } = fixture()
    post.mockImplementationOnce(async () => {
      row.itemData.name = 'Renamed'
      throw new Error('hidden-transport-secret')
    })
    const result = await manager.edit({ id: 'device-a', name: 'Renamed', roomId: 'room-b' })
    expect(result).toMatchObject({
      status: 'partial',
      outcomes: { name: 'verified', roomId: 'failed' },
      device: { name: 'Renamed', roomId: 'room-a' },
    })
  })

  it('uses only freshly offered firmware, hides the manifest, and verifies after reboot', async () => {
    const { manager, row, sendUpgrade, binList } = fixture()
    const checked = await manager.checkFirmware({ id: 'device-a' })
    expect(checked).toMatchObject({
      currentVersion: '1.0.0',
      latestVersion: '2.0.0',
      available: true,
      status: 'available',
    })
    expect(JSON.stringify(checked)).not.toContain('firmware.example')
    await expect(manager.upgradeFirmware({ id: 'device-a', version: '3.0.0' })).rejects.toThrow('no longer available')
    expect(sendUpgrade).not.toHaveBeenCalled()
    const result = await manager.upgradeFirmware({
      id: 'device-a',
      version: '2.0.0',
      binList: [
        { downloadUrl: 'https://untrusted.example' },
      ],
    })
    expect(sendUpgrade).toHaveBeenCalledWith(row.itemData, { model: 'MODULE', version: '2.0.0', binList })
    expect(result.status).toBe('pending')
    expect((await manager.upgradeFirmware({ id: 'device-a', version: '2.0.0' })).status).toBe('pending')
    expect(sendUpgrade).toHaveBeenCalledTimes(1)
    row.itemData.online = false
    row.itemData.params.fwVersion = '2.0.0'
    expect((await manager.firmwareStatus({ id: 'device-a', version: '2.0.0' })).status).toBe('pending')
    row.itemData.online = true
    expect((await manager.firmwareStatus({ id: 'device-a', version: '2.0.0' })).status).toBe('verified')
  })

  it('rejects an unavailable firmware manifest and offline or shared device upgrades', async () => {
    const { manager, row, sendUpgrade, updates } = fixture()
    const shared = await manager.checkFirmware({ id: 'shared' })
    expect(shared.status).toBe('unsupported')
    row.itemData.online = false
    await expect(manager.upgradeFirmware({ id: 'device-a', version: '2.0.0' })).rejects.toThrow('must be online')
    row.itemData.online = true
    updates[0].binList[0].downloadUrl = 'file:///tmp/firmware'
    await expect(manager.upgradeFirmware({ id: 'device-a', version: '2.0.0' })).rejects.toThrow('invalid firmware information')
    expect(sendUpgrade).not.toHaveBeenCalled()
  })
})
