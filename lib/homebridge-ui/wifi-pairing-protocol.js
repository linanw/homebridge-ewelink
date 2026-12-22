import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'

export const pairingAccessPoint = '10.10.7.1'

const accountHosts = {
  'eu-apia.coolkit.cc': 'eu-dispd.coolkit.cc',
  'us-apia.coolkit.cc': 'us-dispd.coolkit.cc',
  'as-apia.coolkit.cc': 'as-dispd.coolkit.cc',
  'cn-apia.coolkit.cn': 'cn-dispd.coolkit.cn',
}

export function deviceDispatchHost(httpHost) {
  if (!Object.hasOwn(accountHosts, httpHost)) {
    throw new Error('Connect to a supported eWeLink cloud region before pairing.')
  }
  return accountHosts[httpHost]
}

export function validateWifiCredentials(ssid, password) {
  if (typeof ssid !== 'string' || Buffer.byteLength(ssid) < 1 || Buffer.byteLength(ssid) > 32 || /[\p{Cc}\p{Cs}]/u.test(ssid)) {
    throw new Error('Enter a Wi-Fi network name from 1 to 32 UTF-8 bytes.')
  }
  if (typeof password !== 'string' || /[\p{Cc}\p{Cs}]/u.test(password)) {
    throw new Error('Enter a valid Wi-Fi password.')
  }
  const length = Buffer.byteLength(password)
  if (length !== 0 && !/^[\da-f]{64}$/i.test(password) && (length < 8 || length > 63)) {
    throw new Error('Use an 8–63 byte Wi-Fi password, 64 hexadecimal digits, or leave it empty for an open network.')
  }
}

function pairingUrl(address, path) {
  if (typeof address !== 'string' || isIP(address) !== 4) {
    throw new Error('The pairing device must have a local IPv4 address.')
  }
  const [first, second] = address.split('.').map(Number)
  if (first !== 10 && !(first === 172 && second >= 16 && second <= 31) && !(first === 192 && second === 168) && !(first === 169 && second === 254)) {
    throw new Error('The pairing device must have a private IPv4 address.')
  }
  return `http://${address}/${path}`
}

async function responseJson(response) {
  if (!response.ok || !response.body) {
    throw new Error('Invalid pairing response.')
  }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) {
        break
      }
      size += value.byteLength
      if (size > 8192) {
        await reader.cancel()
        throw new Error('Invalid pairing response.')
      }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally {
    reader.releaseLock()
  }
}

// Compatible-mode SONOFF/eWeLink devices expose their factory identity at
// /device. Never pass the raw factory API key beyond this function.
export async function readPairingIdentity(address = pairingAccessPoint, { fetchImpl = globalThis.fetch } = {}) {
  const url = pairingUrl(address, 'device')
  let data
  try {
    data = await responseJson(await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    }))
  } catch {
    throw new Error('The pairing device did not respond. Connect to its ITEAD pairing Wi-Fi network and try again.')
  }
  const { deviceid, chipid, apikey } = data ?? {}
  if (typeof deviceid !== 'string' || !/^[\da-z]{8,64}$/i.test(deviceid)
    || typeof chipid !== 'string' || !/^[\da-z]{1,64}$/i.test(chipid)
    || typeof apikey !== 'string' || !/^[\x21-\x7E]{8,128}$/.test(apikey)) {
    throw new Error('The pairing device did not expose a valid factory identity.')
  }
  return {
    deviceId: deviceid,
    chipId: chipid,
    digest: createHash('sha256').update(deviceid + apikey).digest('hex'),
  }
}

export function samePairingIdentity(a, b) {
  return a.deviceId === b.deviceId && a.chipId === b.chipId && a.digest === b.digest
}

// The device may leave its temporary AP immediately. An interrupted response
// cannot distinguish a successful write from a lost command. Never retry it
// automatically. Quick pairing already delivered the Wi-Fi credentials via
// ESPTouch, so only dispatch details are sent in that case.
export async function sendPairingInfo(address, { httpHost, ssid, password }, { fetchImpl = globalThis.fetch } = {}) {
  const url = pairingUrl(address, 'ap')
  const data = {
    version: 4,
    serverName: deviceDispatchHost(httpHost),
    port: 443,
  }
  if (ssid !== undefined || password !== undefined) {
    validateWifiCredentials(ssid, password)
    data.ssid = ssid
    data.password = password
  }
  let result
  try {
    result = await responseJson(await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    }))
  } catch {
    return 'unknown'
  }
  if (result?.error === 0) {
    return 'accepted'
  }
  return Number.isInteger(result?.error)
    ? 'rejected'
    : 'unknown'
}

// This file is also a standalone Node.js companion for installations whose
// Homebridge host lacks Wi-Fi. Download it as an .mjs file so it can execute
// without the plugin or any package installation on the pairing computer.
async function runCompanion() {
  const command = process.argv[2]
  if (command === 'inspect' && process.argv.length === 3) {
    const identity = await readPairingIdentity()
    process.stdout.write(`${JSON.stringify(identity)}\n`)
    return
  }
  if (command !== 'provision' || process.argv.length !== 3) {
    process.stdout.write('Usage: node ewelink-wifi-pairing.mjs inspect | provision\n')
    return
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('Provisioning requires an interactive terminal.')
  }
  let hidden = false
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (!hidden) {
        process.stdout.write(chunk, encoding, callback)
      } else {
        callback()
      }
    },
  })
  const terminal = createInterface({ input: process.stdin, output, terminal: true })
  try {
    process.stdout.write('Register the device in your eWeLink account using the inspect output before continuing.\n')
    let identity
    try {
      identity = JSON.parse(await terminal.question('Paste the registration JSON from inspect: '))
    } catch {
      throw new Error('Paste the complete registration JSON.')
    }
    const current = await readPairingIdentity()
    if (!identity || !samePairingIdentity(identity, current)) {
      throw new Error('The device in pairing mode no longer matches the inspected device.')
    }
    const region = (await terminal.question('Account region (eu/us/as/cn): ')).trim().toLowerCase()
    const httpHost = region === 'cn'
      ? 'cn-apia.coolkit.cn'
      : `${region}-apia.coolkit.cc`
    deviceDispatchHost(httpHost)
    const ssid = await terminal.question('Wi-Fi network name (2.4 GHz SSID): ')
    process.stdout.write('Wi-Fi password (hidden, empty for an open network): ')
    hidden = true
    const password = await terminal.question('')
    hidden = false
    process.stdout.write('\n')
    validateWifiCredentials(ssid, password)
    if (await terminal.question(`Provision device ${current.deviceId} to this network now? (yes/no): `) !== 'yes') {
      process.stdout.write('Pairing cancelled.\n')
      return
    }
    const confirmedIdentity = await readPairingIdentity()
    if (!samePairingIdentity(current, confirmedIdentity)) {
      throw new Error('The device in pairing mode changed before confirmation.')
    }
    const result = await sendPairingInfo(pairingAccessPoint, { httpHost, ssid, password })
    if (result === 'rejected') {
      throw new Error('The pairing device rejected its Wi-Fi configuration.')
    }
    process.stdout.write(result === 'accepted'
      ? 'The device accepted the Wi-Fi configuration. Reconnect to your usual network and verify online status in Homebridge.\n'
      : 'The device disconnected or did not acknowledge configuration. Reconnect to your usual network and check its online status in Homebridge before retrying.\n')
  } finally {
    hidden = false
    terminal.close()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runCompanion().catch((error) => {
    process.stderr.write(`${error instanceof Error
      ? error.message
      : 'Pairing failed.'}\n`)
    process.exitCode = 1
  })
}
