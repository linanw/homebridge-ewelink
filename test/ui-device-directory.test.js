import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { readDeviceDirectory } from '../lib/homebridge-ui/device-directory.js'

it('lists physical IDs across current bridge caches and keeps configuration secrets out of UI responses', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'ewelink-directory-'))
  try {
    const accessories = join(storage, 'accessories')
    await mkdir(accessories)
    const channel = suffix => ({
      plugin: '@linanw/homebridge-ewelink',
      platform: 'eWeLink',
      displayName: 'Meter',
      context: {
        eweDeviceId: '1000000001',
        hbDeviceId: `1000000001SW${suffix}`,
        eweUIID: 182,
        ip: '192.0.2.2',
        macAddress: 'AABBCCDDEEFF',
        lanKey: 'private-canary',
        eweApiKey: 'private-canary',
        eweBrandLogo: 'https://user:private-canary@example.invalid/logo',
      },
    })
    const group = channel('X')
    group.context.eweDeviceId = 'scene'
    group.context.eweUIID = 5000
    await writeFile(join(accessories, 'cachedAccessories.001122AABBCC'), JSON.stringify([
      channel(1),
      channel(2),
      group,
    ]))
    await writeFile(join(accessories, '.cachedAccessories.bak'), JSON.stringify([
      channel(3),
    ]))
    const report = await readDeviceDirectory(storage, [
      { id: '1000000002', name: 'Offline fixture', ip: '2001:db8::2' },
    ])
    expect(report.accessories).toHaveLength(3)
    expect(report.devices).toEqual([
      {
        id: '1000000002',
        name: 'Offline fixture',
        ip: '2001:db8::2',
        mac: '',
      },
      {
        id: '1000000001',
        name: 'Meter',
        ip: '192.0.2.2',
        mac: 'AA:BB:CC:DD:EE:FF',
      },
      {
        id: 'scene',
        name: 'Meter',
        ip: '',
        mac: '',
      },
    ])
    expect(JSON.stringify(report)).not.toContain('private-canary')
  } finally {
    await rm(storage, { recursive: true, force: true })
  }
})

it('uses the current physical account name instead of an older LAN report or channel label', async () => {
  const storage = await mkdtemp(join(tmpdir(), 'ewelink-directory-name-'))
  try {
    await mkdir(join(storage, 'accessories'))
    await mkdir(join(storage, 'homebridge-ewelink'))
    const id = '1000000001'
    await writeFile(join(storage, 'homebridge-ewelink', 'a'.repeat(32)), JSON.stringify({
      key: id,
      value: {
        deviceid: id,
        name: 'Old name',
        params: { localIP: '192.0.2.3' },
      },
    }))
    const accessory = {
      plugin: '@linanw/homebridge-ewelink',
      platform: 'eWeLink',
      displayName: 'Kitchen circuit',
      context: {
        eweDeviceId: id,
        eweDeviceName: 'New account name',
        hbDeviceId: `${id}SW1`,
        eweUIID: 2,
      },
    }
    await writeFile(join(storage, 'accessories', 'cachedAccessories'), JSON.stringify([accessory]))
    const report = await readDeviceDirectory(storage, [
      { id, name: 'Configured label' },
    ])
    expect(report.devices).toEqual([
      {
        id,
        name: 'New account name',
        ip: '192.0.2.3',
        mac: '',
      },
    ])
    expect(report.accessories[0].displayName).toBe('Kitchen circuit')
  } finally {
    await rm(storage, { recursive: true, force: true })
  }
})
