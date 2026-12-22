import { Buffer } from 'node:buffer'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'

import { BlueZBleTransport } from './ble-transport.js'

const maxBody = 96 * 1024
const idleTimeout = 180_000
const scanLifetime = 120_000
const tokenPattern = /^[\w-]{32,128}$/
const idPattern = /^[\da-f]{10}$/
const addressPattern = /^(?:[\dA-F]{2}:){5}[\dA-F]{2}$/
const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/

class RadioError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function validateToken(token) {
  if (typeof token !== 'string' || !tokenPattern.test(token)) {
    throw new Error('Configure a Bluetooth radio token containing at least 32 URL-safe characters.')
  }
}

function validPort(port, allowZero = false) {
  return Number.isInteger(port) && port >= (allowZero ? 0 : 1) && port <= 65535
}

function matchesSecret(actual, expected) {
  if (typeof actual !== 'string') {
    return false
  }
  const value = Buffer.from(actual)
  const secret = Buffer.from(expected)
  return value.length === secret.length && timingSafeEqual(value, secret)
}

function validSelection({ id, address } = {}) {
  return typeof id === 'string' && idPattern.test(id)
    && typeof address === 'string' && addressPattern.test(address)
}

function scanResults(devices) {
  if (!Array.isArray(devices)) {
    throw new TypeError('Invalid Bluetooth radio scan result.')
  }
  return devices.filter(device => device && validSelection(device) && typeof device.name === 'string' && device.name.toLowerCase() === `ck_${device.id}`).map(({ id, address, name, rssi }) => ({
    id,
    address,
    name,
    ...(Number.isFinite(rssi)
      ? { rssi }
      : {}),
  }))
}

function validateDuration(durationMs) {
  if (!Number.isInteger(durationMs) || durationMs < 250 || durationMs > 30000) {
    throw new RadioError(400, 'Invalid Bluetooth scan duration.')
  }
}

function validateExchange(command, payload, responseCmd, timeoutMs) {
  if (![command, responseCmd].every(value => Number.isInteger(value) && value >= 0 && value <= 65535)
    || !(payload instanceof Uint8Array) || payload.length > 65535
    || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw new RadioError(400, 'Invalid Bluetooth provisioning message.')
  }
}

function decodePayload(value) {
  if (typeof value !== 'string' || value.length > 87384 || !/^[\da-z+/]*={0,2}$/i.test(value)) {
    throw new RadioError(400, 'Invalid Bluetooth provisioning message.')
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length > 65535 || decoded.toString('base64') !== value) {
    throw new RadioError(400, 'Invalid Bluetooth provisioning message.')
  }
  return decoded
}

function reply(res, status, body) {
  if (!res.destroyed && !res.writableEnded) {
    let content = JSON.stringify(body)
    if (Buffer.byteLength(content) > maxBody) {
      status = 502
      content = JSON.stringify({ error: 'Bluetooth radio response exceeded the size limit.' })
    }
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(content),
      'Cache-Control': 'no-store',
      'Connection': 'close',
    })
    res.end(content)
  }
}

async function readBody(req) {
  if (req.headers['content-type'] !== 'application/json' || Number(req.headers['content-length']) > maxBody) {
    throw new RadioError(400, 'Invalid Bluetooth radio request.')
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > maxBody) {
      throw new RadioError(400, 'Invalid Bluetooth radio request.')
    }
    chunks.push(chunk)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid body')
    }
    return data
  } catch {
    throw new RadioError(400, 'Invalid Bluetooth radio request.')
  }
}

// Use a one-shot direct HTTP connection, independent of any environmental
// HTTP proxy or globally configured HTTP dispatcher.
function loopbackRequest(port, path, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const content = JSON.stringify(body)
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': Buffer.byteLength(content),
      },
      agent: false,
      signal,
      maxHeaderSize: 4096,
    }, async (res) => {
      try {
        if (Number(res.headers['content-length']) > maxBody) {
          res.destroy()
          throw new Error('Invalid radio response')
        }
        const chunks = []
        let bytes = 0
        for await (const chunk of res) {
          bytes += chunk.length
          if (bytes > maxBody) {
            throw new Error('Invalid radio response')
          }
          chunks.push(chunk)
        }
        resolve({
          status: res.statusCode,
          result: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        })
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
    req.end(content)
  })
}

// The credential is only sent over a loopback connection. For a separate radio
// host, forward the port over SSH and keep both ends bound to loopback.
export async function startBleRadioProxy({ token, port = 0, transport = () => new BlueZBleTransport() } = {}) {
  validateToken(token)
  if (!validPort(port, true)) {
    throw new Error('Invalid Bluetooth radio port.')
  }
  let session
  let stopping = false

  function renewIdle(current) {
    clearTimeout(current.timer)
    current.timer = setTimeout(() => {
      void release(current)
    }, idleTimeout)
    current.timer.unref()
  }

  async function run(current, signal, action) {
    if (current.operation || current.releasing) {
      throw new RadioError(409, 'The Bluetooth radio is busy.')
    }
    clearTimeout(current.timer)
    const controller = current.operationController = new AbortController()
    current.operation = Promise.resolve().then(() => action(AbortSignal.any([
      signal,
      controller.signal,
      AbortSignal.timeout(75000),
    ])))
    try {
      return await current.operation
    } finally {
      current.operation = null
      current.operationController = null
      if (!current.releasing) {
        renewIdle(current)
      }
    }
  }

  async function disconnect(current) {
    const connection = current.connection
    current.connection = null
    current.connectionId = null
    if (connection) {
      await connection.close()
    }
  }

  function release(current) {
    if (current.releasing) {
      return current.releasing
    }
    clearTimeout(current.timer)
    current.operationController?.abort()
    current.releasing = Promise.resolve().then(async () => {
      await current.operation?.catch(() => {})
      await disconnect(current).catch(() => {})
      await current.transport.close().catch(() => {})
    }).finally(() => {
      if (session === current) {
        session = null
      }
    })
    return current.releasing
  }

  async function dispatch(req, data, signal) {
    if (stopping) {
      throw new RadioError(503, 'The Bluetooth radio is shutting down.')
    }
    const clientId = req.headers['x-ble-client']
    if (typeof clientId !== 'string' || !uuidPattern.test(clientId)) {
      throw new RadioError(400, 'Invalid Bluetooth radio client.')
    }
    if (req.url === '/open') {
      if (session && (session.clientId !== clientId || session.releasing)) {
        throw new RadioError(409, 'The Bluetooth radio is in use by another client.')
      }
      if (!session) {
        session = {
          clientId,
          key: randomBytes(32).toString('hex'),
          transport: typeof transport === 'function'
            ? transport()
            : transport,
          devices: [],
        }
      }
      if (!session.operation) {
        renewIdle(session)
      }
      return { session: session.key }
    }
    const current = session
    if (!current || current.clientId !== clientId || !matchesSecret(req.headers['x-ble-session'], current.key)) {
      throw new RadioError(401, 'The Bluetooth radio session has expired. Scan again.')
    }
    if (req.url === '/release') {
      await release(current)
      return {}
    }
    return run(current, signal, async (operationSignal) => {
      if (req.url === '/scan') {
        const { durationMs } = data
        validateDuration(durationMs)
        if (current.connection) {
          throw new RadioError(409, 'The Bluetooth radio has an active connection.')
        }
        current.devices = []
        const devices = scanResults(await current.transport.scan({ durationMs, signal: operationSignal }))
        operationSignal.throwIfAborted()
        current.devices = devices
        current.expiresAt = Date.now() + scanLifetime
        return { devices }
      }
      if (req.url === '/connect') {
        if (current.connection) {
          throw new RadioError(409, 'The Bluetooth radio has an active connection.')
        }
        if (!validSelection(data) || current.expiresAt <= Date.now()
          || !current.devices.some(device => device.id === data.id && device.address === data.address)) {
          throw new RadioError(400, 'Scan for the selected Bluetooth device again.')
        }
        const { id, address } = data
        current.connection = await current.transport.connect({ id, address, signal: operationSignal })
        if (operationSignal.aborted) {
          await disconnect(current)
          operationSignal.throwIfAborted()
        }
        current.connectionId = randomUUID()
        return { connectionId: current.connectionId }
      }
      if (!current.connection || data.connectionId !== current.connectionId) {
        throw new RadioError(400, 'The Bluetooth radio connection has closed.')
      }
      if (req.url === '/exchange') {
        const { command, responseCmd, timeoutMs } = data
        const payload = decodePayload(data.payload)
        validateExchange(command, payload, responseCmd, timeoutMs)
        try {
          const response = await current.connection.exchange(command, payload, { responseCmd, timeoutMs, signal: operationSignal })
          operationSignal.throwIfAborted()
          if (!(response instanceof Uint8Array) || response.length > 65535) {
            throw new Error('Invalid Bluetooth response.')
          }
          return {
            payload: Buffer.from(response).toString('base64'),
          }
        } catch (error) {
          await disconnect(current).catch(() => {})
          throw error
        }
      }
      if (req.url === '/disconnect') {
        await disconnect(current)
        return {}
      }
      throw new RadioError(404, 'Unknown Bluetooth radio request.')
    })
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 4096 }, async (req, res) => {
    const controller = new AbortController()
    req.on('aborted', () => controller.abort())
    res.on('close', () => {
      if (!res.writableEnded) {
        controller.abort()
      }
    })
    try {
      if (req.socket.remoteAddress !== '127.0.0.1' || !matchesSecret(req.headers.authorization, `Bearer ${token}`)) {
        throw new RadioError(401, 'Bluetooth radio authentication failed.')
      }
      if (req.method !== 'POST' || ![
        '/open',
        '/scan',
        '/connect',
        '/exchange',
        '/disconnect',
        '/release',
      ].includes(req.url)) {
        throw new RadioError(404, 'Unknown Bluetooth radio request.')
      }
      const result = await dispatch(req, await readBody(req), controller.signal)
      reply(res, 200, result)
    } catch (error) {
      // Underlying radio errors can contain protocol material. Keep it local
      // and return only the sanitized proxy errors to the other host.
      reply(res, error instanceof RadioError
        ? error.status
        : 502, {
        error: error instanceof RadioError
          ? error.message
          : 'Bluetooth radio operation failed.',
      })
    }
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  let closed
  return {
    port: server.address().port,
    close() {
      if (!closed) {
        stopping = true
        const listenerClosed = new Promise(resolve => server.close(resolve))
        server.closeAllConnections()
        closed = Promise.all([listenerClosed, session && release(session)]).then(() => {})
      }
      return closed
    },
  }
}

export class RemoteBleTransport {
  #token
  #session

  constructor({ port, token } = {}) {
    validateToken(token)
    if (!validPort(port)) {
      throw new Error('Invalid Bluetooth radio port.')
    }
    this.port = port
    this.#token = token
    this.clientId = randomUUID()
    this.controller = new AbortController()
  }

  async request(path, body, timeoutMs, signal, cleanup = false) {
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${this.#token}`,
      'X-Ble-Client': this.clientId,
      ...(this.#session
        ? { 'X-Ble-Session': this.#session }
        : {}),
    }
    const signals = [
      AbortSignal.timeout(timeoutMs),
    ]
    if (!cleanup) {
      signals.push(this.controller.signal)
    }
    if (signal) {
      signals.push(signal)
    }
    let response
    try {
      response = await loopbackRequest(this.port, path, headers, body, AbortSignal.any(signals))
    } catch {
      throw new Error(signal?.aborted || this.controller.signal.aborted
        ? 'Bluetooth radio operation cancelled.'
        : 'Unable to contact the Bluetooth radio helper.')
    }
    if (response.status !== 200) {
      if (response.status === 401 && path !== '/open') {
        this.#session = null
      }
      const messages = {
        400: 'Scan for the selected Bluetooth device again.',
        401: 'Bluetooth radio authentication or session expired. Check the helper configuration and scan again.',
        409: 'The Bluetooth radio is busy.',
        502: 'Bluetooth radio operation failed.',
        503: 'The Bluetooth radio is shutting down.',
      }
      throw new Error(messages[response.status] || 'Bluetooth radio request failed.')
    }
    return response.result
  }

  async scan({ durationMs = 8000, signal } = {}) {
    validateDuration(durationMs)
    const result = await this.request('/open', {}, 10000, signal)
    if (typeof result.session !== 'string' || !/^[\da-f]{64}$/.test(result.session)) {
      throw new Error('Invalid Bluetooth radio session.')
    }
    this.#session = result.session
    return scanResults((await this.request('/scan', { durationMs }, durationMs + 30000, signal)).devices)
  }

  async connect({ id, address, signal } = {}) {
    if (!this.#session || !validSelection({ id, address })) {
      throw new Error('Scan for the selected Bluetooth device again.')
    }
    let result
    try {
      result = await this.request('/connect', { id, address }, 60000, signal)
    } catch (error) {
      if (this.#session) {
        await this.request('/release', {}, 30000, undefined, true).catch(() => {})
        this.#session = null
      }
      throw error
    }
    if (typeof result.connectionId !== 'string' || !uuidPattern.test(result.connectionId)) {
      throw new Error('Invalid Bluetooth radio connection.')
    }
    const connectionId = result.connectionId
    const session = this.#session
    const release = async () => {
      if (this.#session === session) {
        await this.request('/release', {}, 30000, undefined, true).catch(() => {})
        this.#session = null
      }
    }
    let closed = false
    return {
      exchange: async (command, payload, { responseCmd = command, timeoutMs = 12000, signal } = {}) => {
        if (closed || this.#session !== session) {
          throw new Error('The Bluetooth radio connection has closed.')
        }
        validateExchange(command, payload, responseCmd, timeoutMs)
        try {
          const result = await this.request('/exchange', {
            connectionId,
            command,
            responseCmd,
            timeoutMs,
            payload: Buffer.from(payload).toString('base64'),
          }, timeoutMs + 15000, signal)
          return decodePayload(result.payload)
        } catch (error) {
          // A reply may have been lost after the peripheral acted on the write.
          // Treat the connection as unusable and avoid automatically retrying.
          closed = true
          await release()
          throw error
        }
      },
      close: async () => {
        if (!closed) {
          closed = true
          await release()
        }
      },
    }
  }

  async close() {
    this.controller.abort()
    if (this.#session) {
      try {
        await this.request('/release', {}, 30000, undefined, true)
      } catch {
        // An idle session at the helper will be released automatically.
      } finally {
        this.#session = null
      }
    }
  }
}
