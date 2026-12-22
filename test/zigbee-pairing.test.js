import { afterEach, describe, expect, it, vi } from 'vitest'

import { ZigbeePairing } from '../lib/homebridge-ui/zigbee-pairing.js'

const ultra = '10001abcde'
const panel = '10001f0123'

function gateway(id = ultra, uiid = 243, firmware = '1.15.0', params = {}) {
  return {
    itemType: 1,
    itemData: {
      deviceid: id,
      name: 'Gateway',
      brandName: 'SONOFF',
      productModel: uiid === 243
        ? 'ZBBridge-U'
        : 'NSPanel Pro',
      extra: { uiid },
      params: { fwVersion: firmware, ...params },
      family: { familyid: 'home-a' },
      online: true,
      apikey: 'hidden-key',
      devicekey: 'hidden-device-key',
    },
  }
}

function child(id, parentid, itemType = 1) {
  return {
    itemType,
    itemData: {
      deviceid: id,
      name: `Sensor ${id}`,
      extra: { uiid: 7033 },
      family: { familyid: 'home-a', roomid: 'room-a' },
      params: { parentid, subDevId: 'hidden-radio-id' },
    },
  }
}

function fixture(rows, getLanAddress) {
  let total
  const get = vi.fn(async (url, options) => {
    expect(options.headers.Authorization).toBe('Bearer hidden-token')
    const data = url.endsWith('/family')
      ? {
          familyList: [
            { id: 'home-a', name: 'Fixture' },
          ],
        }
      : {
          thingList: [...rows],
          total: total ?? rows.length,
        }
    return {
      data: { error: 0, data },
    }
  })
  const post = vi.fn()
  const onInventory = vi.fn()
  const pairing = new ZigbeePairing({
    client: {
      aToken: 'hidden-token',
      appId: 'fixture',
      httpHost: 'fixture.invalid',
      axiosClient: { get, post },
    },
    getLanAddress,
    onInventory,
  })
  return {
    pairing,
    post,
    onInventory,
    setTotal: value => total = value,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('stock Zigbee gateway pairing', () => {
  it('exposes only safe portal details for authenticated owned gateways', async () => {
    const shared = gateway('1000100000', 195, '4.6.0')
    shared.itemType = 2
    const legacy = gateway('1000100001', 66)
    legacy.itemData.productModel = 'ZBBridge'
    const falseModel = gateway('1000100002', 128)
    const { pairing } = fixture([
      gateway(ultra, 243, '1.15.0', { localIP: '192.168.1.23' }),
      gateway(panel, 228, '4.6.0'),
      shared,
      legacy,
      falseModel,
    ])
    const { gateways, complete } = await pairing.list()
    expect(complete).toBe(true)
    expect(gateways).toHaveLength(4)
    expect(gateways[0]).toMatchObject({ id: ultra, supported: true, portalUrl: 'http://192.168.1.23/' })
    expect(gateways[1]).toMatchObject({ id: panel, supported: true, portalUrl: `http://nspanelpro-${panel}.local/` })
    expect(gateways[2]).toMatchObject({ supported: false, portalUrl: '', owned: false })
    expect(gateways[3]).toMatchObject({
      supported: false,
      portalUrl: '',
      reason: expect.stringContaining('public cloud API'),
    })
    expect(JSON.stringify(gateways)).not.toContain('hidden-')
  })

  it('checks firmware and uses a default hostname only for a single matching gateway', async () => {
    const rows = [
      gateway(ultra, 243, '1.14.0'),
    ]
    const { pairing } = fixture(rows)
    expect((await pairing.list()).gateways[0]).toMatchObject({
      supported: false,
      reason: expect.stringContaining('1.15.0'),
    })
    rows[0].itemData.params.fwVersion = '1.15.0'
    expect((await pairing.list()).gateways[0]).toMatchObject({
      supported: true,
      portalUrl: 'http://zbbridgeu.local/',
      reason: expect.stringContaining('one gateway'),
    })
    rows.push(gateway('1000100001', 243, '1.15.0'))
    expect((await pairing.list()).gateways.every(item => !item.supported)).toBe(true)
    rows[0].itemData.params.fwVersion = '3.7.0'
    expect((await pairing.list()).gateways[0]).toMatchObject({ supported: true, portalUrl: `http://zbbridgeu-${ultra}.local/` })
  })

  it('offers the official stock Bridge Max and Turbo browser portals only for exact authenticated SONOFF models', async () => {
    const max = gateway('1000100001', 901, '1.0.0')
    const turbo = gateway('1000100002', 902, '1.0.0', { localIP: '192.168.1.22' })
    const counterfeit = gateway('1000100003', 901, '1.0.0')
    const similar = gateway('1000100004', 901, '1.0.0')
    const legacy = gateway('1000100005', 66, '1.0.0')
    max.itemData.productModel = 'Bridge-M'
    turbo.itemData.productModel = 'Bridge-MT'
    counterfeit.itemData.productModel = 'Bridge-M'
    counterfeit.itemData.brandName = 'Other vendor'
    similar.itemData.productModel = 'Bridge-M compatible'
    similar.itemData.name = 'Bridge-M'
    legacy.itemData.productModel = 'Bridge-M'
    const rows = [
      max,
      turbo,
      counterfeit,
      similar,
      legacy,
    ]
    const { pairing } = fixture(rows)

    const { gateways } = await pairing.list()
    expect(gateways).toHaveLength(3)
    expect(gateways[0]).toMatchObject({
      id: '1000100001',
      supported: true,
      directAvailable: false,
      portalUrl: 'http://bridgem.local/',
    })
    expect(gateways[1]).toMatchObject({
      id: '1000100002',
      supported: true,
      directAvailable: false,
      portalUrl: 'http://192.168.1.22/',
    })
    expect(gateways[2]).toMatchObject({ id: '1000100005', supported: false })
    await expect(pairing.start({ gatewayId: '1000100001', method: 'direct' })).rejects.toThrow('Direct NSPanel Pro pairing requires')
    const session = await pairing.start({ gatewayId: '1000100001', method: 'portal' })
    expect(session).toMatchObject({ portalUrl: 'http://bridgem.local/', status: 'awaiting-portal' })
    rows.push(child('max-child', '1000100001'), child('turbo-child', '1000100002'))
    expect(await pairing.status(session)).toMatchObject({
      status: 'found',
      devices: [
        { id: 'max-child' },
      ],
    })
  })

  it('requires a known local address when multiple same-family Max gateways share a default hostname', async () => {
    const first = gateway('1000100001', 901, '1.0.0')
    const second = gateway('1000100002', 901, '1.0.0', { localIP: '192.168.1.23' })
    const turbo = gateway('1000100003', 902, '1.0.0', { localIP: '8.8.8.8' })
    first.itemData.productModel = 'Bridge-M'
    second.itemData.productModel = 'Bridge-M'
    turbo.itemData.productModel = 'Bridge-MT'
    const { pairing } = fixture([first, second, turbo])
    const { gateways } = await pairing.list()
    expect(gateways[0]).toMatchObject({
      supported: false,
      portalUrl: '',
      reason: expect.stringContaining('Multiple gateways'),
    })
    expect(gateways[1]).toMatchObject({ supported: true, portalUrl: 'http://192.168.1.23/' })
    expect(gateways[2]).toMatchObject({ supported: true, portalUrl: 'http://bridgemt.local/' })
  })

  it('prefers a validated live LAN address and rejects arbitrary public or malformed addresses', async () => {
    const rows = [
      gateway(ultra, 243, '1.15.0', { localIP: 'http://evil.example' }),
    ]
    let lanIP = '8.8.8.8'
    const { pairing } = fixture(rows, () => lanIP)
    expect((await pairing.list()).gateways[0].portalUrl).toBe('http://zbbridgeu.local/')
    lanIP = '127.0.0.1'
    expect((await pairing.list()).gateways[0].portalUrl).toBe('http://zbbridgeu.local/')
    lanIP = 'fd00::abcd'
    expect((await pairing.list()).gateways[0].portalUrl).toBe('http://[fd00::abcd]/')
    lanIP = '10.0.0.25'
    expect((await pairing.list()).gateways[0].portalUrl).toBe('http://10.0.0.25/')
  })

  it('only verifies new owned cloud children reporting the selected gateway as their parent', async () => {
    const rows = [
      gateway(),
      child('existing', ultra),
    ]
    const { pairing, post, onInventory } = fixture(rows)
    const result = await pairing.start({ gatewayId: ultra })
    expect(result).toMatchObject({ gatewayId: ultra, status: 'awaiting-portal', portalUrl: 'http://zbbridgeu.local/' })
    expect((await pairing.status(result)).status).toBe('awaiting-device')
    rows.push(child('new-child', ultra), child('other-gateway', 'another'), child('shared', ultra, 2), child('unknown-parent', undefined))
    expect(await pairing.status(result)).toMatchObject({
      status: 'found',
      complete: true,
      devices: [
        {
          id: 'new-child',
          name: 'Sensor new-child',
          homeId: 'home-a',
          roomId: 'room-a',
          uiid: 7033,
        },
      ],
    })
    expect(post).not.toHaveBeenCalled()
    expect(onInventory).toHaveBeenCalledTimes(2)
  })

  it('requires a complete baseline, refuses concurrent gateway selection and detects expired sessions', async () => {
    const rows = [
      gateway(),
      gateway(panel, 195, '4.6.0'),
    ]
    const { pairing, setTotal, onInventory } = fixture(rows)
    setTotal(3)
    await expect(pairing.start({ gatewayId: ultra })).rejects.toThrow('partial inventory')
    setTotal(2)
    const first = await pairing.start({ gatewayId: ultra })
    expect(await pairing.start({ gatewayId: ultra })).toEqual(first)
    await expect(pairing.start({ gatewayId: panel })).rejects.toThrow('current Zigbee pairing')
    vi.spyOn(Date, 'now').mockReturnValue(first.expiresAt + 1)
    rows.push(child('late-child', ultra))
    setTotal(3)
    expect(await pairing.status(first)).toMatchObject({ status: 'expired', devices: [] })
    expect(onInventory).not.toHaveBeenCalled()
    const second = await pairing.start({ gatewayId: panel })
    expect(await pairing.cancel(second)).toMatchObject({ status: 'cancelled', gatewayId: panel })
    await expect(pairing.status(second)).rejects.toThrow('unavailable')
  })

  it('does not treat a gateway missing from a partial cloud inventory as removed', async () => {
    const rows = [
      gateway(),
    ]
    const { pairing, setTotal } = fixture(rows)
    const session = await pairing.start({ gatewayId: ultra })
    rows.splice(0, 1)
    setTotal(1)
    expect(await pairing.status(session)).toMatchObject({ status: 'awaiting-device', complete: false, devices: [] })
    setTotal(0)
    await expect(pairing.status(session)).rejects.toThrow('no longer belongs')
  })
})

describe('nSPanel Pro direct pairing over the official local API', () => {
  function panelFixture() {
    const panelRow = gateway(panel, 195, '3.12.0', { localIP: '192.168.1.50' })
    panelRow.itemData.extra.staMac = 'AABBCCDDEEFF'
    return panelRow
  }

  function localApi({ mac = 'aa:bb:cc:dd:ee:ff', permitTimeout = false } = {}) {
    let approved = false
    const fetchLocal = vi.fn(async (url, options) => {
      expect(url.startsWith('http://192.168.1.50')).toBe(true)
      const wrap = data => ({
        ok: true,
        status: 200,
        json: async () => data,
      })
      if (url.endsWith('/rest/bridge')) {
        expect(options.headers.Authorization).toBeUndefined()
        return wrap({
          error: 0,
          data: { mac },
        })
      }
      if (url.endsWith('/bridge/access_token')) {
        return wrap(approved
          ? {
              error: 0,
              data: { token: 'private-local-token' },
            }
          : { error: 401, data: {} })
      }
      expect(options.headers.Authorization).toBe('Bearer private-local-token')
      if (url.endsWith('/rest/devices')) {
        return wrap({
          error: 0,
          data: { device_list: [] },
        })
      }
      expect(url.endsWith('/rest/devices/discovery')).toBe(true)
      expect(options.method).toBe('PUT')
      if (permitTimeout && JSON.parse(options.body).enable) {
        throw new Error('An ambiguous transport failure')
      }
      return wrap({ error: 0, data: {} })
    })
    vi.stubGlobal('fetch', fetchLocal)
    return {
      fetchLocal,
      approve: () => approved = true,
    }
  }

  it('prompts physical authorization, verifies local MAC, enables radio joining, and confirms account children', async () => {
    const rows = [
      panelFixture(),
    ]
    const { pairing } = fixture(rows)
    const { fetchLocal, approve } = localApi()
    expect((await pairing.list()).gateways[0]).toMatchObject({ supported: true, directAvailable: true, portalUrl: '' })
    const result = await pairing.start({ gatewayId: panel, method: 'direct' })
    expect(result).toMatchObject({ status: 'awaiting-authorization', method: 'direct' })
    expect(fetchLocal.mock.calls.some(([url]) => url.endsWith('/discovery'))).toBe(false)
    expect(await pairing.authorize(result)).toMatchObject({ status: 'awaiting-authorization' })
    approve()
    const enabled = await pairing.authorize(result)
    expect(enabled).toMatchObject({ status: 'awaiting-device', method: 'direct' })
    expect(JSON.stringify(enabled)).not.toContain('private-local-token')
    expect(fetchLocal.mock.calls.filter(([url]) => url.endsWith('/discovery')).map(([, options]) => JSON.parse(options.body))).toEqual([
      { enable: true, type: 'Zigbee' },
    ])
    rows.push(child('new-panel-sensor', panel), child('wrong-gateway', ultra))
    expect(await pairing.status(result)).toMatchObject({
      status: 'found',
      devices: [
        { id: 'new-panel-sensor' },
      ],
    })
    expect(await pairing.cancel(result)).toMatchObject({ status: 'cancelled', message: 'NSPanel Pro pairing mode has stopped.' })
    expect(fetchLocal.mock.calls.filter(([url]) => url.endsWith('/discovery')).map(([, options]) => JSON.parse(options.body))).toEqual([
      { enable: true, type: 'Zigbee' },
      { enable: false, type: 'Zigbee' },
    ])
  })

  it('refuses to obtain a token or open pairing if the known address has a different gateway MAC', async () => {
    const { pairing } = fixture([
      panelFixture(),
    ])
    const { fetchLocal } = localApi({ mac: '11:22:33:44:55:66' })
    await expect(pairing.start({ gatewayId: panel, method: 'direct' })).rejects.toThrow('Could not validate')
    expect(fetchLocal.mock.calls.every(([url, options]) => url.endsWith('/rest/bridge') && options.method === 'GET')).toBe(true)
  })

  it('does not repeat an ambiguous permit join request and can close it explicitly', async () => {
    const { pairing } = fixture([
      panelFixture(),
    ])
    const { fetchLocal, approve } = localApi({ permitTimeout: true })
    approve()
    const result = await pairing.start({ gatewayId: panel, method: 'direct' })
    expect(result.status).toBe('awaiting-device')
    expect(result.instructions[0]).toContain('did not confirm')
    await pairing.authorize(result)
    expect(fetchLocal.mock.calls.filter(([url]) => url.endsWith('/discovery')).map(([, options]) => JSON.parse(options.body))).toEqual([
      { enable: true, type: 'Zigbee' },
    ])
    await pairing.cancel(result)
    expect(fetchLocal.mock.calls.filter(([url]) => url.endsWith('/discovery')).map(([, options]) => JSON.parse(options.body))).toEqual([
      { enable: true, type: 'Zigbee' },
      { enable: false, type: 'Zigbee' },
    ])
  })
})
