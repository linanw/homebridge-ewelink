import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { describe, expect, it, vi } from 'vitest'

import { RemoteBleTransport, startBleRadioProxy } from '../lib/homebridge-ui/ble-radio-proxy.js'

const token = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const selected = {
  id: '1000000001',
  address: 'AA:BB:CC:DD:EE:FF',
  name: 'ck_1000000001',
  rssi: -80,
}

function fakeRadio() {
  const connection = {
    exchange: vi.fn(async (command, payload) => Buffer.concat([
      Buffer.from([command]),
      payload,
    ])),
    close: vi.fn(async () => {}),
  }
  const radio = {
    scan: vi.fn(async () => [
      selected,
      { id: 'bad', name: 'other' },
    ]),
    connect: vi.fn(async () => connection),
    close: vi.fn(async () => {}),
  }
  return { radio, connection }
}

function client(proxy, secret = token) {
  return new RemoteBleTransport({ port: proxy.port, token: secret })
}

async function raw(proxy, path, clientId, data = {}, session) {
  return fetch(`http://127.0.0.1:${proxy.port}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      'X-Ble-Client': clientId,
      ...(session
        ? { 'X-Ble-Session': session }
        : {}),
    },
    body: JSON.stringify(data),
  })
}

describe('loopback Bluetooth radio helper', () => {
  it('streams provisioning commands through the selected radio, and releases resources', async () => {
    const { radio, connection } = fakeRadio()
    const proxy = await startBleRadioProxy({
      token,
      transport: () => radio,
    })
    const remote = client(proxy)
    try {
      expect(await remote.scan({ durationMs: 250 })).toEqual([selected])
      expect(radio.scan).toHaveBeenCalledWith(expect.objectContaining({
        durationMs: 250,
        signal: expect.any(AbortSignal),
      }))
      const actual = await remote.connect(selected)
      const payload = Buffer.from([0, 255, 13])
      expect(await actual.exchange(13, payload, { responseCmd: 14, timeoutMs: 35000 })).toEqual(Buffer.from([13, 0, 255, 13]))
      expect(connection.exchange).toHaveBeenCalledWith(13, payload, expect.objectContaining({ responseCmd: 14, timeoutMs: 35000 }))
      await actual.close()
      expect(connection.close).toHaveBeenCalledTimes(1)
    } finally {
      await remote.close()
      await proxy.close()
    }
    expect(radio.close).toHaveBeenCalledTimes(1)
  })

  it('authenticates callers and reserves the radio for one client session', async () => {
    const first = fakeRadio()
    const second = fakeRadio()
    const transport = vi.fn().mockReturnValueOnce(first.radio).mockReturnValueOnce(second.radio)
    const proxy = await startBleRadioProxy({ token, transport })
    const a = client(proxy)
    const b = client(proxy)
    const unauthorized = client(proxy, 'f'.repeat(64))
    try {
      await expect(unauthorized.scan({ durationMs: 250 })).rejects.toThrow(/authentication/i)
      expect(transport).not.toHaveBeenCalled()
      await a.scan({ durationMs: 250 })
      await expect(b.scan({ durationMs: 250 })).rejects.toThrow(/busy/i)
      expect(transport).toHaveBeenCalledTimes(1)
      await a.close()
      await b.scan({ durationMs: 250 })
      expect(transport).toHaveBeenCalledTimes(2)
    } finally {
      await Promise.all([
        a.close(),
        b.close(),
        unauthorized.close(),
      ])
      await proxy.close()
    }
    expect(first.radio.close).toHaveBeenCalledTimes(1)
    expect(second.radio.close).toHaveBeenCalledTimes(1)
  })

  it('requires the scanned identity, correct session owner and correct connection identifier', async () => {
    const { radio, connection } = fakeRadio()
    const proxy = await startBleRadioProxy({
      token,
      transport: () => radio,
    })
    const owner = randomUUID()
    try {
      const { session } = await (await raw(proxy, '/open', owner)).json()
      expect((await raw(proxy, '/scan', randomUUID(), { durationMs: 250 }, session)).status).toBe(401)
      expect((await raw(proxy, '/connect', owner, selected, session)).status).toBe(400)
      expect((await raw(proxy, '/scan', owner, { durationMs: 250 }, session)).status).toBe(200)
      expect((await raw(proxy, '/connect', owner, { ...selected, address: 'FF:BB:CC:DD:EE:FF' }, session)).status).toBe(400)
      const { connectionId } = await (await raw(proxy, '/connect', owner, selected, session)).json()
      expect(radio.connect).toHaveBeenCalledTimes(1)
      const message = {
        command: 13,
        responseCmd: 14,
        timeoutMs: 500,
        payload: 'AQI=',
      }
      expect((await raw(proxy, '/exchange', owner, {
        ...message,
        connectionId: randomUUID(),
      }, session)).status).toBe(400)
      expect((await raw(proxy, '/exchange', owner, { ...message, payload: 'not base64', connectionId }, session)).status).toBe(400)
      expect((await raw(proxy, '/exchange', owner, {
        ...message,
        payload: 'A'.repeat(100000),
        connectionId,
      }, session)).status).toBe(400)
      expect(connection.exchange).not.toHaveBeenCalled()
    } finally {
      await proxy.close()
    }
    expect(connection.close).toHaveBeenCalledTimes(1)
    expect(radio.close).toHaveBeenCalledTimes(1)
  })

  it('cancels an active operation on shutdown and does not disclose radio errors', async () => {
    const { radio, connection } = fakeRadio()
    const proxy = await startBleRadioProxy({
      token,
      transport: () => radio,
    })
    const remote = client(proxy)
    let inFlight
    try {
      await remote.scan({ durationMs: 250 })
      const actual = await remote.connect(selected)
      connection.exchange.mockImplementationOnce(async () => {
        throw new Error('private device key')
      })
      await expect(actual.exchange(13, Buffer.from([1]))).rejects.toThrow(/^Bluetooth radio operation failed\.$/)
      expect(connection.close).toHaveBeenCalledTimes(1)
      expect(radio.close).toHaveBeenCalledTimes(1)
      await remote.scan({ durationMs: 250 })
      const next = await remote.connect(selected)
      connection.exchange.mockImplementationOnce(async (command, payload, { signal }) => {
        await delay(30000, undefined, { signal })
        return Buffer.from([0])
      })
      inFlight = next.exchange(13, Buffer.from([2])).catch(error => error)
      await vi.waitFor(() => expect(connection.exchange).toHaveBeenCalledTimes(2))
      await proxy.close()
      expect(await inFlight).toBeInstanceOf(Error)
    } finally {
      await remote.close()
      await proxy.close()
      await inFlight
    }
    expect(connection.close).toHaveBeenCalledTimes(2)
    expect(radio.close).toHaveBeenCalledTimes(2)
  })
})
