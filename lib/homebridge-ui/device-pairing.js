import { Buffer } from 'node:buffer'
import { URL } from 'node:url'

import { request } from '../matterdesk/provider.mjs'
import { readInventory } from './device-management.js'

const pending = new WeakMap()

function requiredValue(value, label) {
  if (typeof value !== 'string' || !/^[\x21-\x7E]{1,128}$/.test(value)) {
    throw new Error(`Invalid ${label}.`)
  }
  return value
}

// The eWeLink QR format permits a changing domain. Extract the opaque
// identifier locally and send it only to the logged-in account's API host.
function gsmId(value) {
  if (typeof value !== 'string' || value.length > 512) {
    throw new Error('Enter a GSM device QR code or ID.')
  }
  let id = value.trim()
  if (URL.canParse(id)) {
    const url = new URL(id)
    if (url.protocol !== 'https:' || !url.pathname.endsWith('/addGsm')
      || url.username || url.password || url.searchParams.getAll('id').length !== 1) {
      throw new Error('Invalid GSM device QR code.')
    }
    id = url.searchParams.get('id')
  }
  if (!/^[\w-]{1,128}$/.test(id)) {
    throw new Error('Invalid GSM device ID.')
  }
  return id
}

function registration(input) {
  if (!input || !['wifi', 'gsm'].includes(input.kind)) {
    throw new Error('Select Wi-Fi or GSM device registration.')
  }
  const name = typeof input.name === 'string'
    ? input.name.trim()
    : ''
  if (!name || Buffer.byteLength(name) > 160 || /[\p{Cc}\p{Cs}]/u.test(name)) {
    throw new Error('Enter a valid device name (up to 160 UTF-8 bytes).')
  }
  const body = {
    name,
    familyid: requiredValue(input.familyId, 'home'),
  }
  if (input.roomId !== undefined && input.roomId !== '') {
    body.roomid = requiredValue(input.roomId, 'room')
  }
  if (input.kind === 'gsm') {
    return {
      path: 'device/add-gsm',
      body: {
        ...body,
        id: gsmId(input.qrCode),
      },
    }
  }
  if (typeof input.digest !== 'string' || !/^[0-9a-f]{64}$/i.test(input.digest)) {
    throw new Error('Enter the 64-character SHA-256 device digest.')
  }
  return {
    path: 'device/add',
    body: {
      ...body,
      deviceid: requiredValue(input.deviceId, 'device ID'),
      chipid: requiredValue(input.chipId, 'chip ID'),
      digest: input.digest.toLowerCase(),
    },
  }
}

function projection(entry) {
  const { name, family, deviceid } = entry.row.itemData
  return {
    deviceId: deviceid,
    name: typeof name === 'string'
      ? name
      : '',
    familyId: entry.homeId,
    roomId: typeof family?.roomid === 'string'
      ? family.roomid
      : '',
  }
}

async function register(client, input) {
  const { path, body } = registration(input)
  const inventory = await readInventory(client)
  const home = inventory.homes.find(home => home.id === body.familyid)
  if (!home) {
    throw new Error('Select a home from this eWeLink account.')
  }
  if (body.roomid && (!Array.isArray(home.roomList) || !home.roomList.some(room => room?.id === body.roomid))) {
    throw new Error('Select a room in the chosen home.')
  }
  if (body.deviceid && inventory.devices.has(body.deviceid)) {
    const existing = inventory.devices.get(body.deviceid)
    return {
      status: 'alreadyRegistered',
      devices: [
        projection(existing),
      ],
      message: 'The device is already listed in this eWeLink account.',
    }
  }

  // APICenterV2 documents these endpoints for binding a provisioned Wi-Fi
  // device or a GSM device to the authenticated user's cloud account.
  // Neither endpoint provisions Wi-Fi credentials or operates a Zigbee radio.
  let result
  try {
    result = await request(client, 'POST', path, body)
  } catch {
    // A lost response could follow a successful account change. Never retry
    // registration automatically. For Wi-Fi we have the exact device ID.
    if (body.deviceid) {
      const observed = await readInventory(client).catch(() => null)
      const entry = observed?.devices.get(body.deviceid)
      if (entry?.row.itemType === 1 && entry.homeId === body.familyid) {
        const device = projection(entry)
        if (device.name === body.name && device.roomId === (body.roomid || '')) {
          return {
            status: 'verified',
            devices: [device],
          }
        }
      }
    }
    throw new Error('eWeLink could not confirm device registration. Refresh account devices before retrying.')
  }

  const rows = Array.isArray(result?.thingList)
    ? result.thingList
    : [result]
  const ids = body.deviceid
    ? [body.deviceid]
    : [
        ...new Set(rows.filter(row => row?.itemType === 1 && typeof row.itemData?.deviceid === 'string')
          .map(row => row.itemData.deviceid)),
      ]
  const observed = await readInventory(client).catch(() => null)
  const devices = ids
    .map(id => observed?.devices.get(id))
    .filter(entry => entry?.row.itemType === 1 && entry.homeId === body.familyid)
    .map(projection)
  const verified = ids.length > 0 && ids.length === devices.length
    && devices.every(device => device.roomId === (body.roomid || ''))
    && (!body.deviceid || devices[0].name === body.name)
  return verified
    ? { status: 'verified', devices }
    : {
        status: 'accepted',
        devices,
        message: 'Registration was accepted by eWeLink. Refresh the account to verify the new devices and their location.',
      }
}

// Serialize concurrent registration attempts within the account session. A
// repeated Wi-Fi registration then observes the first successful addition.
export function addDevice(client, input) {
  if (!client?.aToken || !client.axiosClient) {
    throw new Error('Connect the configured eWeLink account to register devices.')
  }
  const previous = pending.get(client) || Promise.resolve()
  const next = previous.catch(() => {}).then(() => register(client, input))
  pending.set(client, next)
  return next.finally(() => {
    if (pending.get(client) === next) {
      pending.delete(client)
    }
  })
}
