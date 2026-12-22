import { randomBytes } from 'node:crypto'

import { readInventory } from './device-management.js'
import { addDevice } from './device-pairing.js'
import { discoverQuickPairingDevice, isQuickPairingPeer, listQuickPairingInterfaces } from './esptouch.js'
import { deviceDispatchHost, readPairingIdentity, samePairingIdentity, sendPairingInfo } from './wifi-pairing-protocol.js'

const selectionTime = 180000

function accountDevice(entry) {
  const { deviceid, name, family } = entry.row.itemData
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

async function readQuickIdentity(address) {
  try {
    return await readPairingIdentity(address)
  } catch {
    throw new Error('The discovered device did not expose its pairing identity. Put it in quick pairing mode and try again.')
  }
}

// Quick pairing first joins a device to a Wi-Fi network using ESPTouch. The
// cloud registration and dispatch configuration then follow CoLink's documented
// ordering. Only a freshly discovered identity may receive either mutation.
export class QuickWifiPairing {
  constructor(client) {
    this.client = client
  }

  interfaces() {
    return listQuickPairingInterfaces()
  }

  async discover(input) {
    this.candidate = undefined
    if (!this.client?.aToken || !this.client.axiosClient) {
      throw new Error('Connect the configured eWeLink account before pairing devices.')
    }
    const httpHost = this.client.httpHost
    deviceDispatchHost(httpHost)
    const { address, mac, local } = await discoverQuickPairingDevice(input)
    const identity = await readQuickIdentity(address)
    const token = randomBytes(24).toString('hex')
    const expiresAt = Date.now() + selectionTime
    this.candidate = {
      identity,
      token,
      expiresAt,
      address,
      local,
      httpHost,
    }
    return {
      token,
      expiresAt,
      address,
      mac,
      deviceId: identity.deviceId,
    }
  }

  async bind({ token, deviceId, name, familyId, roomId } = {}) {
    const candidate = this.candidate
    if (!candidate || token !== candidate.token || deviceId !== candidate.identity.deviceId || Date.now() >= candidate.expiresAt) {
      throw new Error('The quick pairing selection expired or no longer matches. Discover the device again.')
    }
    // Consume the token synchronously so concurrent or retried requests cannot
    // repeat the registration or final configuration mutation.
    this.candidate = undefined
    if (!this.interfaces().some(entry => entry.address === candidate.local.address) || !isQuickPairingPeer(candidate.address, candidate.local)) {
      throw new Error('The selected network interface changed. Discover your device again.')
    }
    if (this.client.httpHost !== candidate.httpHost) {
      throw new Error('The eWeLink account region changed. Discover your device again.')
    }
    deviceDispatchHost(candidate.httpHost)
    const identity = await readQuickIdentity(candidate.address)
    if (!samePairingIdentity(identity, candidate.identity)) {
      throw new Error('The device at the discovered address changed. Discover it again.')
    }
    const registration = await addDevice(this.client, {
      kind: 'wifi',
      ...identity,
      name,
      familyId,
      roomId,
    })
    const registeredInventory = await readInventory(this.client).catch(() => undefined)
    const registeredDevice = registeredInventory?.devices.get(deviceId)
    if (registeredDevice && (registeredDevice.row.itemType !== 1 || registeredDevice.homeId !== familyId)) {
      throw new Error('The discovered device is shared or belongs to a different home. Choose its owning account and current home.')
    }
    if (!registeredDevice || this.client.httpHost !== candidate.httpHost) {
      return {
        status: 'accepted',
        registrationStatus: registration.status,
        provisioning: 'notStarted',
        online: false,
        devices: registration.devices,
        message: 'Account registration or region could not be confirmed. Refresh the account before trying again.',
      }
    }

    // Recheck after the cloud call, since the pairing endpoint may disappear
    // or its IP may be reassigned before the dispatch details can be delivered.
    let provisioning = 'notStarted'
    try {
      const current = await readQuickIdentity(candidate.address)
      if (samePairingIdentity(identity, current)) {
        provisioning = await sendPairingInfo(candidate.address, { httpHost: candidate.httpHost })
      }
    } catch {
      // Registration may already have succeeded. Expose that separately.
    }
    const fresh = await readInventory(this.client).catch(() => undefined)
    const entry = fresh?.devices.get(deviceId)
    const owned = entry?.row.itemType === 1 && entry.homeId === familyId
    const online = owned && entry.row.itemData.online === true
    const devices = owned
      ? [
          accountDevice(entry),
        ]
      : registration.devices
    const registered = owned && (registration.status === 'alreadyRegistered'
      || (entry.row.itemData.name === name.trim() && (entry.row.itemData.family?.roomid || '') === (roomId || '')))
    const verified = online && registered && ['accepted', 'unknown'].includes(provisioning)
    const status = verified ? 'verified' : 'accepted'
    const messages = {
      notStarted: 'Account registration was attempted, but the local pairing identity could not be confirmed before device configuration. Refresh the account before trying again.',
      rejected: 'The account registration succeeded, but the device rejected its server configuration. Refresh the account before trying again.',
      unknown: 'The device did not acknowledge its server configuration. Refresh the account and check whether the device comes online before retrying.',
      accepted: 'The device accepted its server configuration. Refresh the account until the device appears online.',
    }
    return {
      status,
      registrationStatus: registration.status,
      provisioning,
      online,
      devices,
      message: verified ? 'The device is online in your eWeLink account.' : messages[provisioning],
    }
  }

  clear() {
    this.candidate = undefined
  }
}
