import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'

const directoryName = 'ewelink-management'
const keyPattern = /^[a-f\d]{32}$/
const tokenPattern = /^[a-f\d]{64}$/

async function readInstance(storagePath, key) {
  if (typeof key !== 'string' || !keyPattern.test(key)) {
    throw new Error('Select a running eWeLink instance.')
  }
  const record = JSON.parse(await readFile(join(storagePath, directoryName, `${key}.json`), 'utf8'))
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65535 || !tokenPattern.test(record.token) || typeof record.label !== 'string') {
    throw new Error('Invalid eWeLink instance.')
  }
  return record
}

async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 16384) {
      throw new Error('Request is too large.')
    }
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Reuse the running platform's authenticated session across child processes.
// The bearer token stays in the owner's Homebridge storage directory.
export async function startManagementServer(storagePath, label, handlers) {
  const directory = join(storagePath, directoryName)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  const key = randomBytes(16).toString('hex')
  const token = randomBytes(32).toString('hex')
  const path = join(directory, `${key}.json`)
  const server = createServer(async (req, res) => {
    const respond = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${token}`) {
      respond(403, { message: 'Access denied.' })
      return
    }
    if (req.url === '/health') {
      respond(200, { ok: true })
      return
    }
    if (!Object.hasOwn(handlers, req.url)) {
      respond(404, { message: 'Unknown request.' })
      return
    }
    let payload
    try {
      payload = await readBody(req)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Invalid request.')
      }
    } catch {
      respond(400, { message: 'Invalid request.' })
      return
    }
    try {
      respond(200, await handlers[req.url](payload))
    } catch (error) {
      respond(400, {
        message: error instanceof Error
          ? error.message
          : 'eWeLink request failed.',
      })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    await writeFile(path, JSON.stringify({ port: server.address().port, token, label }), { mode: 0o600, flag: 'wx' })
  } catch (error) {
    server.close()
    throw error
  }
  return {
    async close() {
      await unlink(path).catch(() => undefined)
      server.close()
      server.closeAllConnections()
    },
  }
}

async function call(record, route, payload, timeout) {
  let response
  try {
    response = await fetch(`http://127.0.0.1:${record.port}${route}`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${record.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeout),
    })
  } catch {
    throw new Error('The eWeLink request could not be completed. Refresh the device status before trying again.')
  }
  const result = await response.json().catch(() => undefined)
  if (!response.ok || !result) {
    throw new Error(typeof result?.message === 'string'
      ? result.message
      : 'eWeLink request failed.')
  }
  return result
}

export async function listManagementInstances(storagePath) {
  const entries = await readdir(join(storagePath, directoryName)).catch(() => [])
  const instances = await Promise.all(entries.filter(name => name.endsWith('.json') && keyPattern.test(name.slice(0, -5))).map(async (name) => {
    const key = name.slice(0, -5)
    try {
      const record = await readInstance(storagePath, key)
      await call(record, '/health', {}, 1000)
      return { bridgeKey: key, label: record.label }
    } catch {
      return null
    }
  }))
  return instances.filter(Boolean)
}

export async function managementRequest(storagePath, route, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Select a running eWeLink instance.')
  }
  const { bridgeKey, ...body } = payload
  const record = await readInstance(storagePath, bridgeKey).catch(() => {
    throw new Error('This eWeLink instance is unavailable. Refresh the instances list.')
  })
  return call(record, route, body, 120000)
}
