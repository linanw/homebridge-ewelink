import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import lang from '../lib/utils/lang-en.js'

/**
 * Telling the cloud's stored copy of a device apart from what the device
 * itself pushes.
 *
 * A status query is answered from the stored copy, which can be stale - it gave
 * two open zbu-curt-7006 curtains a position of closed (#810). So a reply is
 * flagged, and a handler can decide whether to trust it.
 */

const sockets = []
const responses = []
const dispatches = []
const oldAuth = { httpHost: 'eu-apia.test', aToken: 'old-token', apiKey: 'old-key' }
const newAuth = { httpHost: 'as-apia.test', aToken: 'new-token', apiKey: 'new-key' }

vi.mock('websocket-as-promised', () => ({
  default: class {
    constructor() {
      this.listeners = {}
      for (const event of ['onUnpackedMessage', 'onClose', 'onError']) {
        this[event] = {
          addListener: (listener) => { this.listeners[event] = listener },
        }
      }
      sockets.push(this)
    }

    open = vi.fn().mockResolvedValue(undefined)
    close = vi.fn().mockResolvedValue(undefined)
    removeAllListeners = vi.fn()

    sendRequest = vi.fn(async (request) => {
      const response = responses.shift()
      if (response instanceof Error) {
        throw response
      }
      const reply = {
        sequence: request.sequence,
        error: 0,
        ...response,
      }
      this.listeners.onUnpackedMessage(reply)
      return reply
    })
  },
}))
vi.mock('axios', () => ({
  default: async (request) => {
    dispatches.push(request)
    return {
      data: { domain: 'pconnect.test' },
    }
  },
}))

const { default: WSClient } = await import('../lib/connection/ws.js')

let client
beforeEach(() => {
  vi.useFakeTimers()
  sockets.length = 0
  responses.length = 0
  dispatches.length = 0
})

afterEach(async () => {
  await client?.closeConnection()
  client = undefined
  vi.useRealTimers()
})

async function connect(httpClient, receiveUpdates = true) {
  const log = Object.assign(vi.fn(), {
    debug: vi.fn(),
    warn: vi.fn(),
  })
  client = new WSClient({ config: {}, lang, log, httpClient }, oldAuth)
  const received = []
  if (receiveUpdates) {
    client.receiveUpdate(update => received.push(update))
  }
  await client.login()
  return { received, log, socket: sockets[0] }
}

const PARAMS = { curPercent: 100, openPercent: 0 }

describe('a web socket message about a device', () => {
  it('is flagged as the stored state when it is the reply to a status query', async () => {
    const { received, socket } = await connect()

    socket.listeners.onUnpackedMessage({
      error: 0,
      deviceid: 'abc',
      sequence: '1',
      params: { ...PARAMS },
    })

    expect(received.at(-1).params).toMatchObject({ ...PARAMS, updateSource: 'WS', storedState: true })
  })

  it('is not flagged when the device pushed it', async () => {
    const { received, socket } = await connect()

    socket.listeners.onUnpackedMessage({
      action: 'update',
      deviceid: 'abc',
      params: { ...PARAMS },
    })

    expect(received.at(-1).params).toMatchObject({ ...PARAMS, updateSource: 'WS' })
    expect(received.at(-1).params).not.toHaveProperty('storedState')
  })
})

describe('a firmware upgrade', () => {
  const params = { model: 'MODULE', version: '2.0.0', binList: [] }
  const device = { deviceid: 'owned-device', apikey: 'device-key' }

  it('uses the existing authenticated socket and sends a dedicated upgrade action', async () => {
    const { socket } = await connect(undefined, false)
    expect(await client.sendUpgrade(device, params)).toEqual({ status: 'accepted' })
    expect(socket.sendRequest.mock.calls[1][0]).toMatchObject({
      action: 'upgrade',
      deviceid: 'owned-device',
      apikey: 'device-key',
      userAgent: 'app',
      params,
    })
  })

  it('does not resend the command when an acknowledgement times out', async () => {
    const { socket } = await connect(undefined, false)
    responses.push(new Error('Connection disconnected'))
    expect(await client.sendUpgrade(device, params)).toEqual({ status: 'unknown' })
    expect(socket.sendRequest).toHaveBeenCalledTimes(2)
  })

  it('reports an explicit negative reply and does not resend the command', async () => {
    const { socket } = await connect(undefined, false)
    responses.push({ error: 400, deviceid: 'owned-device' })
    await expect(client.sendUpgrade(device, params)).rejects.toThrow('rejected')
    expect(socket.sendRequest).toHaveBeenCalledTimes(2)
  })
})

describe('cloud authentication and reconnect', () => {
  it('renews an authenticated session revoked without a request sequence', async () => {
    const httpClient = {
      getAuthData: vi.fn().mockReturnValue(oldAuth),
      renewAuth: vi.fn().mockResolvedValue(newAuth),
    }
    const { socket, log, received } = await connect(httpClient)
    expect(client.wsIsConnected).toBe(true)
    socket.listeners.onUnpackedMessage({ error: 406, deviceid: 'denied-device', sequence: 'command' })
    expect(received).toHaveLength(0)
    expect(client.wsIsConnected).toBe(true)
    socket.listeners.onUnpackedMessage({ error: 406, actionName: 'userOnline' })
    expect(client.wsIsConnected).toBe(false)
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(lang.wsLogin406)
    await vi.advanceTimersByTimeAsync(30000)
    expect(httpClient.renewAuth).toHaveBeenCalledExactlyOnceWith(oldAuth.aToken)
    expect(sockets).toHaveLength(2)
    expect(client.wsIsConnected).toBe(true)
  })

  it('refreshes cloud presence after login without overriding a newer device report', async () => {
    let finish
    const getDevices = vi.fn(() => new Promise((resolve) => {
      finish = resolve
    }))
    const { received, socket, log } = await connect({ getDevices })
    client.enablePresenceRefresh()
    expect(getDevices).toHaveBeenCalledTimes(1)
    socket.listeners.onUnpackedMessage({
      action: 'sysmsg',
      deviceid: 'newer',
      params: { online: true },
    })
    finish({
      httpDeviceList: [
        { deviceid: 'restored', online: true },
        { deviceid: 'offline', online: false },
        { deviceid: 'newer', online: false },
        { deviceid: 'unknown' },
      ],
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(received).toEqual([
      {
        deviceid: 'newer',
        params: { online: true, updateSource: 'WS' },
      },
      {
        deviceid: 'restored',
        params: { online: true, updateSource: 'WS', presenceOnly: true },
      },
      {
        deviceid: 'offline',
        params: { online: false, updateSource: 'WS', presenceOnly: true },
      },
    ])
    expect(log).toHaveBeenCalledWith('%s.', lang.wsLoginSuccess)
  })

  it('suppresses the rejected auth frame and renews before reconnecting once', async () => {
    responses.push({ error: 406, apikey: 'do-not-log-api-key', reason: 'do-not-log-account' })
    const httpClient = {
      getAuthData: vi.fn().mockReturnValue(oldAuth),
      renewAuth: vi.fn().mockResolvedValue(newAuth),
    }
    const { socket, log } = await connect(httpClient)

    expect(socket.close).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(lang.wsLogin406)
    expect(client.wsIsConnected).toBe(false)

    // Stale socket events and an hourly refresh cannot race the scheduled retry.
    socket.listeners.onError(new Error('do-not-log-close-reason'))
    socket.listeners.onClose({ code: 1006 })
    await client.login()
    await vi.advanceTimersByTimeAsync(29999)
    expect(httpClient.renewAuth).not.toHaveBeenCalled()
    expect(sockets).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(httpClient.renewAuth).toHaveBeenCalledExactlyOnceWith('old-token')
    expect(sockets).toHaveLength(2)
    expect(sockets[1].sendRequest.mock.calls[0][0]).toMatchObject({
      action: 'userOnline',
      at: 'new-token',
      apikey: 'new-key',
    })
    expect(dispatches[1]).toMatchObject({
      url: 'https://as-dispa.test/dispatch/app',
      headers: { Authorization: 'Bearer new-token' },
    })
    expect(client.wsIsConnected).toBe(true)
  })

  it('backs off after a failed renewal without opening with rejected credentials', async () => {
    responses.push({ error: 406, actionName: 'userOnline' })
    const httpClient = {
      getAuthData: vi.fn().mockReturnValue(oldAuth),
      renewAuth: vi.fn()
        .mockRejectedValueOnce(new Error('do-not-log-auth-error'))
        .mockResolvedValue(newAuth),
    }
    const { log } = await connect(httpClient)

    await vi.advanceTimersByTimeAsync(30000)
    expect(httpClient.renewAuth).toHaveBeenCalledTimes(1)
    expect(sockets).toHaveLength(1)
    expect(JSON.stringify([log.warn.mock.calls, log.debug.mock.calls])).not.toContain('do-not-log')

    await vi.advanceTimersByTimeAsync(59999)
    expect(httpClient.renewAuth).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(httpClient.renewAuth).toHaveBeenCalledTimes(2)
    expect(sockets).toHaveLength(2)
    expect(client.wsIsConnected).toBe(true)
  })

  it('reuses newer HTTP auth on an ordinary reconnect and cancels a retry on shutdown', async () => {
    const httpClient = {
      getAuthData: vi.fn().mockReturnValue(oldAuth),
      renewAuth: vi.fn(),
    }
    const { socket } = await connect(httpClient)

    httpClient.getAuthData.mockReturnValue(newAuth)
    socket.listeners.onError(new Error('connection lost'))
    socket.listeners.onClose({ code: 1006 })
    await vi.advanceTimersByTimeAsync(5000)

    expect(sockets).toHaveLength(2)
    expect(socket.close).toHaveBeenCalledTimes(1)
    expect(sockets[1].sendRequest.mock.calls[0][0]).toMatchObject({ at: 'new-token' })
    expect(httpClient.renewAuth).not.toHaveBeenCalled()

    sockets[1].listeners.onClose({ code: 1006 })
    await client.closeConnection()
    await vi.advanceTimersByTimeAsync(60000)
    expect(sockets).toHaveLength(2)
  })

  it('classifies an auth timeout without logging the raw error', async () => {
    responses.push(new Error('WebSocket request was rejected by timeout (20000 ms). RequestId: do-not-log'))
    const { log, socket } = await connect()
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('%s %s.', lang.wsLoginError, lang.wsReqTimeout)
    expect(socket.close).toHaveBeenCalledTimes(1)
  })

  it('logs status only for other auth errors and sends each actuator command once', async () => {
    responses.push({ error: 403, reason: 'do-not-log-account', apikey: 'do-not-log-key' })
    const { log } = await connect()
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('%s%s.', lang.wsLoginErr, ' [403]')
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('do-not-log')

    await vi.advanceTimersByTimeAsync(5000)
    responses.push({ error: 504 })
    await expect(client.sendUpdate({
      deviceid: 'relay',
      params: { switch: 'on' },
    })).rejects.toThrow(/504/)
    expect(sockets[1].sendRequest.mock.calls.filter(([request]) => request.action === 'update')).toHaveLength(1)
  })
})
