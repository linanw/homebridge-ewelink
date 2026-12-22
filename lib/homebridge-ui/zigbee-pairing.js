import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'

import { readInventory } from './device-management.js'

const pairingWindow = 5 * 60_000
const directRadioWindow = 180_000
const panelApiRoot = '/open-api/v1/rest'

// Verified stock gateway portals. Other Zigbee bridges require a proprietary
// sub-device management protocol, which the public eWeLink API omits.
// https://sonoff.tech/blogs/news/a-bridge-that-works-without-an-app-meet-the-local-web-of-zbbridge-u
// https://sonoff.tech/blogs/news/sonoff-nspanel-pro-version-update-information-and-faq
// https://support.sonoff.tech/bridge-m-usermanual/
// https://support.sonoff.tech/bridge-mt-usermanual/
const families = {
  ultra: {
    ids: [243],
    names: [
      'zbbridgeu',
      'zigbeebridgeultra',
      'sonoffzigbeebridgeultra',
      'bridgeu',
    ],
    minimum: [1, 15, 0],
    uniqueHostMinimum: [3, 7, 0],
    host: 'zbbridgeu',
  },
  panel: {
    ids: [195, 228, 278],
    names: [
      'nspanelpro',
      'nspanelpro86',
      'nspanelpro120',
      'nspanelprogen2',
      'nspanel86pb',
      'nspanelpro86relay',
    ],
    minimum: [4, 6, 0],
    uniqueHostMinimum: [4, 6, 0],
    host: 'nspanelpro',
  },
  max: {
    // The original stock firmware includes the local browser portal. Match
    // the manufacturer's exact model rather than guessing an undocumented UIID.
    ids: [],
    names: ['bridgem', 'bridgemax'],
    host: 'bridgem',
  },
  turbo: {
    ids: [],
    names: ['bridgemt', 'bridgemaxturbo'],
    host: 'bridgemt',
  },
}
const legacyIds = [66, 168]

function normalizeModel(value) {
  return typeof value === 'string'
    ? value.toLowerCase().replace(/[^a-z0-9]/g, '')
    : ''
}

function familyOf(device) {
  const id = device.extra?.uiid
  const model = normalizeModel(device.productModel)
  const internalModel = normalizeModel(device.extra?.model)
  const brand = normalizeModel(device.brandName)
  for (const family of Object.values(families)) {
    if (family.ids.includes(id) && (brand === 'sonoff' || family.names.includes(model) || family.names.includes(internalModel))) {
      return family
    }
    if (!family.ids.length && !legacyIds.includes(id) && brand === 'sonoff' && family.names.includes(model)) {
      return family
    }
  }
  return undefined
}

function relevantGateway(device) {
  return legacyIds.includes(device.extra?.uiid) || Object.values(families).some(family => family.ids.includes(device.extra?.uiid)) || !!familyOf(device)
}

function meetsVersion(version, required) {
  const match = typeof version === 'string' && /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/.exec(version)
  if (!match) {
    return false
  }
  const actual = match.slice(1).map(Number)
  for (let index = 0; index < required.length; index += 1) {
    if (actual[index] !== required[index]) {
      return actual[index] > required[index]
    }
  }
  return true
}

function localAddress(value) {
  if (typeof value !== 'string') {
    return ''
  }
  if (isIP(value) === 4) {
    const [first, second] = value.split('.').map(Number)
    if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168) || (first === 169 && second === 254)) {
      return value
    }
  } else if (isIP(value) === 6 && /^f[cd][0-9a-f]{2}:/i.test(value)) {
    return `[${value}]`
  }
  return ''
}

function text(value) {
  return typeof value === 'string'
    ? value
    : ''
}

function macAddress(value) {
  if (typeof value !== 'string' || !/^(?:[\da-f]{12}|(?:[\da-f]{2}:){5}[\da-f]{2}|(?:[\da-f]{2}-){5}[\da-f]{2})$/i.test(value)) {
    return ''
  }
  return value.replace(/[:-]/g, '').toLowerCase()
}

function panelAddress(device, getLanAddress) {
  return localAddress(getLanAddress?.(device.deviceid)) || localAddress(device.params?.localIP)
}

function directPanel(device, getLanAddress) {
  const address = panelAddress(device, getLanAddress)
  const mac = macAddress(device.extra?.staMac)
  if (familyOf(device) === families.panel && meetsVersion(device.params?.fwVersion, [1, 7, 0]) && address && mac) {
    return { address, mac }
  }
  return undefined
}

// The NSPanel Pro-specific Open API documents discovery and physical token
// authorization. Resolve only the selected account gateway's known private
// address; verify its MAC before receiving a token or issuing any write.
// https://help.sonoff.tech/docs/NSPanel-Pro-API
async function panelRequest(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  try {
    const response = await fetch(`${baseUrl}${panelApiRoot}${path}`, {
      method,
      headers,
      ...(body === undefined
        ? {}
        : {
            body: JSON.stringify(body),
          }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    })
    const result = await response.json()
    if ((!response.ok && response.status !== 401) || typeof result?.error !== 'number') {
      throw new Error('Invalid response')
    }
    return result
  } catch {
    throw new Error('The NSPanel Pro local API did not provide a valid response.')
  }
}

async function verifyPanel(baseUrl, expectedMac) {
  const info = await panelRequest(baseUrl, '/bridge')
  if (info.error !== 0 || macAddress(info.data?.mac) !== expectedMac) {
    throw new Error('The local NSPanel Pro identity could not be matched to the selected eWeLink gateway.')
  }
}

async function locatePanel(target) {
  // The manufacturer documents the default HTTP port as well as 8081.
  // These probes are read-only and contain no credentials.
  for (const suffix of ['', ':8081']) {
    const baseUrl = `http://${target.address}${suffix}`
    try {
      await verifyPanel(baseUrl, target.mac)
      return baseUrl
    } catch {
      // Do not send credentials to an unmatched endpoint.
    }
  }
  throw new Error('Could not validate the NSPanel Pro local API. Use the gateway portal if available.')
}

function gatewaysFrom(inventory, getLanAddress) {
  const candidates = [
    ...inventory.devices.values(),
  ].filter(entry => relevantGateway(entry.row.itemData))
  return candidates.map(({ row, homeId }) => {
    const device = row.itemData
    const family = familyOf(device)
    const model = text(device.productModel) || text(device.extra?.model)
    const firmware = text(device.params?.fwVersion)
    const owned = row.itemType === 1
    const base = {
      id: device.deviceid,
      name: text(device.name),
      homeId,
      model,
      firmware,
      owned,
      online: device.online === true,
      supported: false,
      directAvailable: false,
      portalUrl: '',
      reason: '',
    }
    if (!owned) {
      return { ...base, reason: 'Only a gateway owned by this account can be paired.' }
    }
    if (!family) {
      return { ...base, reason: 'This gateway has no verified stock local Zigbee pairing portal. The public cloud API does not provide its pairing command.' }
    }
    base.directAvailable = !!directPanel(device, getLanAddress)
    if (family.minimum && !meetsVersion(firmware, family.minimum)) {
      return { ...base, supported: base.directAvailable, reason: `The stock local pairing portal requires firmware ${family.minimum.join('.')} or newer.` }
    }

    // Open a proved LAN address in the user's browser. The plugin never
    // connects to an arbitrary host or sends account credentials to a portal.
    const address = panelAddress(device, getLanAddress)
    if (address) {
      return { ...base, supported: true, portalUrl: `http://${address}/` }
    }
    if (family.uniqueHostMinimum && meetsVersion(firmware, family.uniqueHostMinimum) && /^[a-z0-9]{10}$/i.test(device.deviceid)) {
      return { ...base, supported: true, portalUrl: `http://${family.host}-${device.deviceid.toLowerCase()}.local/` }
    }
    const siblings = candidates.filter(candidate => family.ids.includes(candidate.row.itemData.extra?.uiid) || familyOf(candidate.row.itemData) === family)
    if (siblings.length === 1) {
      return {
        ...base,
        supported: true,
        portalUrl: `http://${family.host}.local/`,
        reason: 'Use this default address only when there is one gateway of this family on the local network. Verify the gateway identity in its portal before pairing.',
      }
    }
    return { ...base, supported: base.directAvailable, reason: 'Multiple gateways use this local portal name. A known local IP or a supported device-specific hostname is required to identify the selected gateway.' }
  })
}

// The stock gateway portal performs the radio pairing. The active eWeLink
// session verifies the new child by its actual parent ID, then imports the
// authenticated cloud inventory through the normal Homebridge refresh path.
export class ZigbeePairing {
  constructor({ client, getLanAddress, onInventory }) {
    this.client = client
    this.getLanAddress = getLanAddress
    this.onInventory = onInventory
  }

  async list() {
    const inventory = await readInventory(this.client)
    return {
      gateways: gatewaysFrom(inventory, this.getLanAddress),
      complete: inventory.complete,
    }
  }

  async start({ gatewayId, method = 'portal' }) {
    if (!['portal', 'direct'].includes(method)) {
      throw new Error('Select a Zigbee pairing method.')
    }
    if (this.session && Date.now() < this.session.expiresAt) {
      if (this.session.gatewayId === gatewayId && this.session.method === method) {
        return this.startResult(this.session)
      }
      throw new Error('Finish or cancel the current Zigbee pairing session first.')
    }
    if (this.session) {
      await this.stopDirect(this.session)
    }
    const inventory = await readInventory(this.client)
    if (!inventory.complete) {
      throw new Error('eWeLink returned a partial inventory. Refresh the account before starting Zigbee pairing.')
    }
    const gateway = gatewaysFrom(inventory, this.getLanAddress).find(candidate => candidate.id === gatewayId)
    if (!gateway?.supported || (method === 'portal' && !gateway.portalUrl)) {
      throw new Error(gateway?.reason || 'Select a gateway in this eWeLink account.')
    }
    const target = method === 'direct' && gateway.directAvailable
      ? directPanel(inventory.devices.get(gatewayId).row.itemData, this.getLanAddress)
      : undefined
    if (method === 'direct' && !target) {
      throw new Error('Direct NSPanel Pro pairing requires the selected gateway’s validated local IP and MAC address.')
    }
    this.session = {
      sessionId: randomUUID(),
      gatewayId,
      gateway,
      method,
      state: method === 'direct'
        ? 'awaiting-authorization'
        : 'awaiting-portal',
      ...(target
        ? { target, baseUrl: await locatePanel(target) }
        : {}),
      before: new Set(inventory.devices.keys()),
      expiresAt: Date.now() + pairingWindow,
      devices: new Map(),
      complete: inventory.complete,
    }
    if (method === 'direct') {
      try {
        return await this.authorize({ sessionId: this.session.sessionId })
      } catch (error) {
        await this.close()
        throw error
      }
    }
    return this.startResult(this.session)
  }

  startResult(session) {
    if (session.method === 'direct') {
      const waiting = session.state === 'awaiting-authorization'
      return {
        sessionId: session.sessionId,
        gatewayId: session.gatewayId,
        method: session.method,
        portalUrl: session.gateway.portalUrl,
        instructions: waiting
          ? [
              'On the selected NSPanel Pro, open Settings, then About, and tap the device name seven times to authorize the local API.',
              'Confirm the authorization on the panel and continue here.',
            ]
          : [
              ...(session.uncertain
                ? ['The gateway did not confirm the pairing request. Check its local display before retrying.']
                : ['The NSPanel Pro accepted the Zigbee pairing request.']),
              'Put the new Zigbee device into pairing mode and keep it close to the gateway.',
            ],
        expiresAt: session.expiresAt,
        status: session.state,
      }
    }
    return {
      sessionId: session.sessionId,
      gatewayId: session.gatewayId,
      method: session.method,
      portalUrl: session.gateway.portalUrl,
      instructions: [
        ...(session.gateway.reason
          ? [session.gateway.reason]
          : []),
        'Open the selected gateway’s local web portal and sign in with its local password.',
        'Check that it is linked to this eWeLink account. Choose Add Devices, then Zigbee Devices, and put the new device into pairing mode.',
        'Keep the device close to the gateway. Return here to check for the newly paired device in the authenticated account.',
      ],
      expiresAt: session.expiresAt,
      status: 'awaiting-portal',
    }
  }

  async authorize({ sessionId }) {
    const session = this.requireSession(sessionId)
    if (session.method !== 'direct' || Date.now() >= session.expiresAt) {
      throw new Error('The NSPanel Pro authorization session is unavailable. Start a new pairing session.')
    }
    if (session.state !== 'awaiting-authorization') {
      return this.startResult(session)
    }
    // Verify cloud ownership and the previously selected local identity before
    // asking for a token and opening the actual radio pairing window.
    const inventory = await readInventory(this.client)
    const gateway = inventory.devices.get(session.gatewayId)
    if (!inventory.complete || gateway?.row.itemType !== 1 || macAddress(gateway.row.itemData.extra?.staMac) !== session.target.mac) {
      throw new Error('Could not verify ownership of the selected NSPanel Pro. Refresh the eWeLink account.')
    }
    await verifyPanel(session.baseUrl, session.target.mac)
    const authorization = await panelRequest(session.baseUrl, '/bridge/access_token')
    if (authorization.error === 401) {
      return this.startResult(session)
    }
    if (authorization.error !== 0 || typeof authorization.data?.token !== 'string' || !/^[\w-]{1,256}$/.test(authorization.data.token)) {
      throw new Error('The NSPanel Pro did not authorize the local API.')
    }
    const token = authorization.data.token
    const local = await panelRequest(session.baseUrl, '/devices', { token })
    if (local.error !== 0 || !Array.isArray(local.data?.device_list)) {
      throw new Error('Could not verify NSPanel Pro local API access. Use the gateway portal if available.')
    }
    await verifyPanel(session.baseUrl, session.target.mac)
    session.before = new Set(inventory.devices.keys())
    session.token = token
    // Do not resend a timed-out permit request. Status tracking and explicit
    // cancellation remain available if the device received it without ACK.
    const result = await panelRequest(session.baseUrl, '/devices/discovery', {
      method: 'PUT',
      token,
      body: { enable: true, type: 'Zigbee' },
    }).catch(() => undefined)
    if (result && result.error !== 0) {
      session.token = undefined
      throw new Error('The NSPanel Pro rejected the Zigbee pairing request. Use the gateway portal if available.')
    }
    session.uncertain = !result
    session.state = 'awaiting-device'
    session.expiresAt = Date.now() + pairingWindow
    session.timer = setTimeout(() => {
      void this.stopDirect(session)
    }, directRadioWindow)
    session.timer.unref()
    return this.startResult(session)
  }

  async stopDirect(session) {
    clearTimeout(session.timer)
    if (session.stopPromise) {
      return session.stopPromise
    }
    if (!session.token) {
      return true
    }
    // Never send the token or stop command to a replacement at an old IP.
    const token = session.token
    session.token = undefined
    session.stopPromise = (async () => {
      try {
        await verifyPanel(session.baseUrl, session.target.mac)
        const result = await panelRequest(session.baseUrl, '/devices/discovery', {
          method: 'PUT',
          token,
          body: { enable: false, type: 'Zigbee' },
        })
        return result.error === 0
      } catch {
        return false
      }
    })()
    return session.stopPromise
  }

  requireSession(sessionId) {
    if (!this.session || this.session.sessionId !== sessionId) {
      throw new Error('The Zigbee pairing session is unavailable. Start a new session.')
    }
    return this.session
  }

  async status({ sessionId }) {
    const session = this.requireSession(sessionId)
    if (session.state === 'awaiting-authorization' && Date.now() < session.expiresAt) {
      return {
        ...this.startResult(session),
        devices: [],
        complete: session.complete,
      }
    }
    // Expired sessions must not claim children added in a later pairing window.
    if (Date.now() < session.expiresAt) {
      const inventory = await readInventory(this.client)
      session.complete = inventory.complete
      const gateway = inventory.devices.get(session.gatewayId)
      if (!gateway || gateway.row.itemType !== 1) {
        // Partial results do not authoritatively remove an otherwise known
        // gateway. Continue tracking until a complete inventory arrives.
        if (inventory.complete) {
          await this.stopDirect(session)
          this.session = undefined
          throw new Error('The gateway no longer belongs to this eWeLink account.')
        }
      } else {
        for (const [id, { row, homeId }] of inventory.devices) {
          const device = row.itemData
          if (!session.before.has(id) && row.itemType === 1 && device.params?.parentid === session.gatewayId) {
            session.devices.set(id, {
              id,
              name: text(device.name),
              homeId,
              roomId: text(device.family?.roomid),
              uiid: Number.isInteger(device.extra?.uiid)
                ? device.extra.uiid
                : null,
            })
          }
        }
      }
      await this.onInventory?.(inventory)
    }
    const expired = Date.now() >= session.expiresAt
    return {
      sessionId,
      gatewayId: session.gatewayId,
      status: session.devices.size
        ? 'found'
        : expired ? 'expired' : 'awaiting-device',
      devices: [
        ...session.devices.values(),
      ],
      complete: session.complete,
    }
  }

  async cancel({ sessionId }) {
    const session = this.requireSession(sessionId)
    this.session = undefined
    const stopped = await this.stopDirect(session)
    let message = 'Pairing status tracking has stopped. Close pairing mode in the gateway portal or allow its pairing window to end.'
    if (session.method === 'direct') {
      message = stopped
        ? 'NSPanel Pro pairing mode has stopped.'
        : 'Could not confirm pairing mode stopped. Close it on the NSPanel Pro or allow its pairing window to end.'
      if (session.state === 'awaiting-authorization') {
        message = 'NSPanel Pro authorization was cancelled.'
      }
    }
    return {
      sessionId,
      gatewayId: session.gatewayId,
      status: 'cancelled',
      message,
    }
  }

  async close() {
    if (this.session) {
      await this.stopDirect(this.session)
      this.session = undefined
    }
  }
}
