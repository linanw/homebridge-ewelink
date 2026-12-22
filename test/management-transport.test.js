import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import HttpClient from '../lib/connection/http.js'
import { listManagementInstances, managementRequest, startManagementServer } from '../lib/homebridge-ui/management-transport.js'
import Platform from '../lib/platform.js'

let storage
let servers

beforeEach(async () => {
  storage = await mkdtemp(join(tmpdir(), 'ewelink-management-test-'))
  servers = []
})

afterEach(async () => {
  await Promise.all(servers.map(server => server.close()))
  await rm(storage, { force: true, recursive: true })
})

async function start(label, handler) {
  const server = await startManagementServer(storage, label, { '/getManageableDevices': handler })
  servers.push(server)
  const instance = (await listManagementInstances(storage)).find(instance => instance.label === label)
  const directory = join(storage, 'ewelink-management')
  const path = join(directory, `${instance.bridgeKey}.json`)
  const record = JSON.parse(await readFile(path, 'utf8'))
  return {
    instance,
    directory,
    path,
    record,
    server,
  }
}

describe('homebridge eWeLink device management transport', () => {
  it('routes each instance to its own handler and keeps its bearer token out of the instance list', async () => {
    const first = vi.fn(payload => ({ id: 'first-account', payload }))
    const second = vi.fn(payload => ({ id: 'second-account', payload }))
    const a = await start('First bridge', first)
    const b = await start('Second bridge', second)
    expect(a.instance).not.toEqual(b.instance)
    expect(await listManagementInstances(storage)).toEqual(expect.arrayContaining([a.instance, b.instance]))
    expect(Object.keys(a.instance).sort()).toEqual(['bridgeKey', 'label'])
    expect(JSON.stringify(await listManagementInstances(storage))).not.toContain(a.record.token)
    expect(JSON.stringify(await listManagementInstances(storage))).not.toContain(b.record.token)
    expect((await stat(a.directory)).mode & 0o777).toBe(0o700)
    expect((await stat(a.path)).mode & 0o777).toBe(0o600)
    await expect(managementRequest(storage, '/getManageableDevices', { bridgeKey: a.instance.bridgeKey, x: true })).resolves.toEqual({
      id: 'first-account',
      payload: { x: true },
    })
    await expect(managementRequest(storage, '/getManageableDevices', { bridgeKey: b.instance.bridgeKey })).resolves.toEqual({
      id: 'second-account',
      payload: {},
    })
    expect(first).toHaveBeenCalledExactlyOnceWith({ x: true })
    expect(second).toHaveBeenCalledExactlyOnceWith({})
  })

  it('rejects missing or wrong bearer tokens, unknown routes and invalid payloads', async () => {
    const handler = vi.fn(() => ({}))
    const { record } = await start('Bridge', handler)
    const base = `http://127.0.0.1:${record.port}`
    const route = `${base}/getManageableDevices`
    const request = (url, body, token = record.token) => fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body,
    })
    expect((await request(route, '{}', 'wrong')).status).toBe(403)
    expect((await fetch(route)).status).toBe(403)
    expect((await request(`${base}/unexpected-route`, '{}')).status).toBe(404)
    expect((await request(route, '[1]')).status).toBe(400)
    expect((await request(route, '{')).status).toBe(400)
    expect((await request(route, JSON.stringify({
      data: 'x'.repeat(17000),
    }))).status).toBe(400)
    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects a stale or invalid bridge key and removes registration on shutdown', async () => {
    const active = await start('Running bridge', () => ({}))
    const fakeKey = 'f'.repeat(32)
    await writeFile(join(active.directory, `${fakeKey}.json`), JSON.stringify({
      ...active.record,
      token: 'b'.repeat(64),
      label: 'Stale bridge',
    }))
    expect(await listManagementInstances(storage)).toEqual([active.instance])
    await expect(managementRequest(storage, '/getManageableDevices', { bridgeKey: '../../config' })).rejects.toThrow('unavailable')
    await active.server.close()
    await expect(managementRequest(storage, '/getManageableDevices', { bridgeKey: active.instance.bridgeKey })).rejects.toThrow('unavailable')
    expect(await listManagementInstances(storage)).toEqual([])
  })

  it('supports an empty or absent runtime directory', async () => {
    expect(await listManagementInstances(storage)).toEqual([])
    await mkdir(join(storage, 'ewelink-management'))
    expect(await listManagementInstances(storage)).toEqual([])
  })
})

describe('live device discovery from the management account inventory', () => {
  it('reuses the normal device classifier and initializes each supported new device once', async () => {
    const platform = Object.create(Platform.prototype)
    const known = { deviceid: 'known', params: {} }
    const imported = new Map([
      ['known', known],
    ])
    const ignoredDevices = ['ignored']
    platform.initializedDevices = imported
    platform.ignoredDevices = ignoredDevices
    platform.config = { mode: 'auto' }
    platform.httpClient = {
      classifyDevices: HttpClient.prototype.classifyDevices,
      ignoredDevices,
      mode: 'auto',
      obstructSwitches: {},
      sensorSwitches: [],
    }
    platform.initialiseDevice = vi.fn().mockResolvedValue(true)
    platform.updateManagementFirmware = vi.fn()

    const makeEntry = (id, uiid) => [
      id,
      {
        homeId: 'home',
        row: {
          itemType: 1,
          itemData: {
            deviceid: id,
            extra: { uiid },
            params: { fwVersion: '1.0.0' },
          },
        },
      },
    ]
    const inventory = {
      homes: [
        { id: 'home', name: 'Home', roomList: [] },
      ],
      devices: new Map([
        makeEntry('known', 1),
        makeEntry('ignored', 1),
        makeEntry('unsupported', 999999),
        makeEntry('new-sensor', 3026),
        makeEntry('new-switch', 1),
      ]),
      complete: false,
    }
    await platform.importManagementDevices(inventory)
    expect(platform.initialiseDevice.mock.calls.map(([device]) => device.deviceid)).toEqual(['new-switch', 'new-sensor'])
    expect(imported.get('new-switch')).toMatchObject({ matterFamilyId: 'home', matterItemType: 1 })
    expect(imported.has('ignored')).toBe(false)
    expect(imported.has('unsupported')).toBe(false)
    expect(platform.updateManagementFirmware).toHaveBeenCalledWith('known', '1.0.0')
    expect(platform.httpClient.homeList).toEqual(['home'])
    await platform.importManagementDevices(inventory)
    expect(platform.initialiseDevice).toHaveBeenCalledTimes(2)
  })
})
