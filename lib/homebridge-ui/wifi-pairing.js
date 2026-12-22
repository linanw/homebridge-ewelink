import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'

import { readInventory } from './device-management.js'
import { addDevice } from './device-pairing.js'
import {
  deviceDispatchHost,
  pairingAccessPoint,
  readPairingIdentity,
  samePairingIdentity,
  sendPairingInfo,
  validateWifiCredentials,
} from './wifi-pairing-protocol.js'

const pairingLifetime = 15 * 60_000

function pairingIntent({ name, familyId, roomId = '' }) {
  name = typeof name === 'string'
    ? name.trim()
    : ''
  if (!name || Buffer.byteLength(name) > 160 || /[\p{Cc}\p{Cs}]/u.test(name)) {
    throw new Error('Enter a valid device name (up to 160 UTF-8 bytes).')
  }
  if (typeof familyId !== 'string' || !familyId || typeof roomId !== 'string') {
    throw new Error('Select an eWeLink home.')
  }
  return { name, familyId, roomId }
}

function ensureLocation(inventory, { familyId, roomId }) {
  const home = inventory.homes.find(home => home.id === familyId)
  if (!home) {
    throw new Error('Select a home from this eWeLink account.')
  }
  if (roomId && (!Array.isArray(home.roomList) || !home.roomList.some(room => room?.id === roomId))) {
    throw new Error('Select a room in the chosen home.')
  }
}

function observedDevice(inventory, session) {
  const entry = inventory?.devices.get(session.identity.deviceId)
  const target = session.intent
  if (!entry || !target) {
    return undefined
  }
  if (entry.row.itemType !== 1 || entry.homeId !== target.familyId) {
    throw new Error('The device is already registered in another home or is shared with this account.')
  }
  const device = entry.row.itemData
  return {
    deviceId: session.identity.deviceId,
    familyId: entry.homeId,
    roomId: typeof device.family?.roomid === 'string'
      ? device.family.roomid
      : '',
    name: typeof device.name === 'string'
      ? device.name
      : '',
    online: device.online === true,
  }
}

function sessionResult(session, observed) {
  const metadataVerified = observed && observed.name === session.intent.name && observed.roomId === session.intent.roomId
  const networkSent = ['accepted', 'unknown'].includes(session.provisioning)
  const verified = networkSent && observed?.online && metadataVerified
  let message
  if (verified) {
    message = 'The device is registered, online and verified in eWeLink.'
  } else if (!observed) {
    message = session.registrationAttempted
      ? 'Account registration has not been confirmed. Check status, then detect the device again if it remains absent before retrying.'
      : 'Account registration has not been confirmed. Check status before provisioning Wi-Fi.'
  } else if (!networkSent) {
    message = 'The device is registered. Connect to its pairing Wi-Fi network to send the network configuration.'
  } else if (!observed.online) {
    message = 'The device has not reported online yet. Check status before repeating pairing.'
  } else {
    message = 'The device is online, but its selected name or room has not been verified.'
  }
  return {
    status: verified ? 'verified' : 'pending',
    registration: observed ? 'verified' : session.registration,
    provisioning: session.provisioning,
    deviceId: session.identity.deviceId,
    devices: observed
      ? [observed]
      : [],
    online: observed?.online ?? false,
    message,
  }
}

export class WifiPairing {
  constructor({ client, fetchImpl = globalThis.fetch }) {
    this.client = client
    this.fetchImpl = fetchImpl
    this.session = null
    this.busy = false
  }

  async detect() {
    if (this.busy) {
      throw new Error('A Wi-Fi pairing operation is in progress.')
    }
    if (!this.client?.aToken || !this.client.axiosClient) {
      throw new Error('Connect the configured eWeLink account before pairing devices.')
    }
    const httpHost = this.client.httpHost
    deviceDispatchHost(httpHost)
    this.busy = true
    try {
      const identity = await readPairingIdentity(pairingAccessPoint, { fetchImpl: this.fetchImpl })
      const pairingToken = randomBytes(16).toString('hex')
      const expiresAt = Date.now() + pairingLifetime
      this.session = {
        identity,
        pairingToken,
        httpHost,
        expiresAt,
        registration: 'pending',
        provisioning: 'notSent',
      }
      return {
        pairingToken,
        deviceId: identity.deviceId,
        chipId: identity.chipId,
        expiresAt,
        region: httpHost.slice(0, 2),
      }
    } finally {
      this.busy = false
    }
  }

  getSession({ pairingToken, deviceId }) {
    const session = this.session
    if (!session || session.pairingToken !== pairingToken || session.identity.deviceId !== deviceId || Date.now() >= session.expiresAt) {
      throw new Error('Detect the pairing device again before continuing.')
    }
    if (this.client.httpHost !== session.httpHost) {
      throw new Error('The eWeLink account region changed. Detect the pairing device again.')
    }
    return session
  }

  async pair(input) {
    if (this.busy) {
      throw new Error('A Wi-Fi pairing operation is in progress.')
    }
    const session = this.getSession(input)
    const intent = pairingIntent(input)
    validateWifiCredentials(input.ssid, input.password)
    if (session.intent && JSON.stringify(session.intent) !== JSON.stringify(intent)) {
      throw new Error('The pairing destination changed. Detect the device again before continuing.')
    }
    this.busy = true
    try {
      // Never send the SSID and password to a replaced AP.
      if (['notSent', 'rejected'].includes(session.provisioning)) {
        await this.verifyIdentity(session)
      }
      let inventory = await readInventory(this.client)
      ensureLocation(inventory, intent)
      session.intent = intent
      session.expiresAt = Date.now() + pairingLifetime
      let observed = observedDevice(inventory, session)
      if (!observed && !session.registrationAttempted) {
        // CoolKit's CoLink protocol requires account registration before the
        // device receives Wi-Fi and the regional dispatch location.
        session.registrationAttempted = true
        try {
          const result = await addDevice(this.client, {
            kind: 'wifi',
            ...intent,
            ...session.identity,
          })
          session.registration = result.status === 'verified' || result.status === 'alreadyRegistered'
            ? 'verified'
            : 'accepted'
        } catch {
          // A lost response can follow a successful binding. Read actual
          // membership instead of attempting another registration.
        }
        inventory = await readInventory(this.client).catch(() => null)
        observed = observedDevice(inventory, session)
      }
      if (observed && ['notSent', 'rejected'].includes(session.provisioning)) {
        await this.verifyIdentity(session)
        session.provisioning = await sendPairingInfo(pairingAccessPoint, {
          httpHost: session.httpHost,
          ssid: input.ssid,
          password: input.password,
        }, { fetchImpl: this.fetchImpl })
        if (session.provisioning === 'rejected') {
          return {
            ...sessionResult(session, observed),
            message: 'The device rejected its Wi-Fi configuration. Verify the network credentials before trying again.',
          }
        }
      }
      return this.status(input)
    } finally {
      this.busy = false
    }
  }

  async verifyIdentity(session) {
    const current = await readPairingIdentity(pairingAccessPoint, { fetchImpl: this.fetchImpl })
    if (!samePairingIdentity(session.identity, current)) {
      throw new Error('The device in pairing mode changed. Detect the intended device again.')
    }
  }

  async status(input) {
    const session = this.getSession(input)
    if (!session.intent) {
      return sessionResult(session)
    }
    const inventory = await readInventory(this.client).catch(() => null)
    const observed = observedDevice(inventory, session)
    return sessionResult(session, observed)
  }
}
