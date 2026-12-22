import { Buffer } from 'node:buffer'

import { request } from '../matterdesk/provider.mjs'

const upgradeTimeout = 15 * 60_000

function validText(value, maxBytes = 160) {
  return typeof value === 'string' && !!value.trim() && Buffer.byteLength(value) <= maxBytes && !/[\p{Cc}\p{Cs}]/u.test(value)
}

function text(value) {
  return typeof value === 'string'
    ? value
    : ''
}

// Read fresh membership before a write. Accessory caches can include removed
// devices or devices shared by another account.
export async function readInventory(client) {
  if (!client?.aToken || !client.axiosClient) {
    throw new Error('eWeLink cloud login is unavailable')
  }
  const result = await request(client, 'GET', 'family')
  if (!Array.isArray(result?.familyList)) {
    throw new TypeError('Invalid eWeLink home catalog')
  }
  const homes = result.familyList.filter(home => validText(home?.id) && !client.ignoredHomes?.includes(home.id))
  const devices = new Map()
  const ambiguous = new Set()
  let complete = true
  for (const home of homes) {
    const data = await request(client, 'GET', 'device/thing', { familyid: home.id, num: 0 })
    if (!Array.isArray(data?.thingList)) {
      throw new TypeError('Invalid eWeLink device inventory')
    }
    if (Number(data.total) > data.thingList.length) {
      complete = false
    }
    for (const row of data.thingList) {
      const device = row?.itemData
      if (![1, 2].includes(row?.itemType) || !validText(device?.deviceid) || ambiguous.has(device.deviceid)) {
        continue
      }
      // Some models omit familyid. Their membership in the authenticated
      // list establishes the association in that case.
      if (device.family?.familyid && device.family.familyid !== home.id) {
        continue
      }
      const previous = devices.get(device.deviceid)
      if (previous && previous.homeId !== home.id) {
        // Prefer a confirmed family over a list-only association. If neither
        // list can establish unique membership, do not guess which room to edit.
        const oldFamily = previous.row.itemData.family?.familyid
        const newFamily = device.family?.familyid
        if (oldFamily && !newFamily) {
          continue
        }
        if (!newFamily || oldFamily) {
          devices.delete(device.deviceid)
          ambiguous.add(device.deviceid)
          complete = false
          continue
        }
      }
      devices.set(device.deviceid, { row, homeId: home.id })
    }
  }
  return { homes, devices, complete }
}

function projectHome(home) {
  return {
    id: home.id,
    name: text(home.name),
    rooms: (Array.isArray(home.roomList)
      ? home.roomList
      : [])
      .filter(room => validText(room?.id) && validText(room.name))
      .map(room => ({ id: room.id, name: room.name })),
  }
}

function firmwareDetails(device) {
  return {
    model: text(device.extra?.model),
    currentVersion: text(device.params?.fwVersion),
  }
}

function projectDevice(entry, homes, canSendUpgrade) {
  const { row, homeId } = entry
  const device = row.itemData
  const { currentVersion, model } = firmwareDetails(device)
  const owned = row.itemType === 1
  return {
    id: device.deviceid,
    name: text(device.name),
    homeId,
    roomId: text(device.family?.roomid),
    uiid: Number.isInteger(device.extra?.uiid)
      ? device.extra.uiid
      : null,
    model: text(device.productModel) || model,
    online: device.online === true,
    owned,
    firmware: currentVersion,
    canRename: owned,
    canMove: owned && homes.some(home => home.id === homeId && projectHome(home).rooms.length > 0),
    canUpgrade: owned && canSendUpgrade && !!model && !!currentVersion,
  }
}

function getDevice(inventory, id) {
  if (!validText(id) || !inventory.devices.has(id)) {
    throw new Error('Device is unavailable in this eWeLink account')
  }
  return inventory.devices.get(id)
}

function otaFiles(info) {
  if (!Array.isArray(info.binList) || info.binList.length === 0) {
    throw new Error('eWeLink returned incomplete firmware information')
  }
  return info.binList.map((file) => {
    if (!validText(file?.name) || typeof file.downloadUrl !== 'string' || !URL.canParse(file.downloadUrl)) {
      throw new Error('eWeLink returned invalid firmware information')
    }
    const url = new URL(file.downloadUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('eWeLink returned invalid firmware information')
    }
    if (file.digest && !/^[\da-f]{64}$/i.test(file.digest)) {
      throw new Error('eWeLink returned an invalid firmware digest')
    }
    return {
      name: file.name,
      downloadUrl: file.downloadUrl,
      ...(file.digest
        ? { digest: file.digest }
        : {}),
    }
  })
}

async function queryFirmware(client, entry) {
  const device = entry.row.itemData
  const { model, currentVersion } = firmwareDetails(device)
  const base = {
    id: device.deviceid,
    currentVersion,
    latestVersion: '',
    available: false,
    online: device.online === true,
  }
  if (entry.row.itemType !== 1 || !validText(model) || !validText(currentVersion, 64)) {
    return {
      result: { ...base, status: 'unsupported' },
    }
  }
  const data = await request(client, 'POST', 'device/ota/query', {
    deviceInfoList: [
      { deviceid: device.deviceid, model, version: currentVersion },
    ],
  })
  if (!Array.isArray(data?.otaInfoList)) {
    throw new TypeError('Invalid eWeLink firmware query response')
  }
  const info = data.otaInfoList.find(info => info?.deviceid === device.deviceid)
  if (!info || info.version === currentVersion) {
    return {
      result: { ...base, latestVersion: currentVersion, status: 'current' },
    }
  }
  if (!validText(info.version, 64)) {
    throw new Error('Invalid eWeLink firmware version')
  }
  const params = {
    model,
    version: info.version,
    binList: otaFiles(info),
  }
  return {
    result: {
      ...base,
      latestVersion: info.version,
      available: true,
      status: 'available',
    },
    params,
  }
}

// Provider credentials, API keys and firmware URLs stay in this process. All
// public methods return only explicit display fields.
export class DeviceManagement {
  constructor({ client, sendUpgrade, onInventory }) {
    this.client = client
    this.sendUpgrade = sendUpgrade
    this.onInventory = onInventory
    this.upgrades = new Map()
    this.writes = new Set()
  }

  async list() {
    const inventory = await readInventory(this.client)
    await this.onInventory?.(inventory)
    const { homes, devices, complete } = inventory
    return {
      homes: homes.map(projectHome),
      devices: [
        ...devices.values(),
      ].map(entry => projectDevice(entry, homes, !!this.sendUpgrade)),
      complete,
    }
  }

  async withWrite(id, operation) {
    if (this.writes.has(id)) {
      throw new Error('A change is already in progress for this device')
    }
    this.writes.add(id)
    try {
      return await operation()
    } finally {
      this.writes.delete(id)
    }
  }

  async edit({ id, name, roomId }) {
    return this.withWrite(id, async () => {
      const inventory = await readInventory(this.client)
      const entry = getDevice(inventory, id)
      if (entry.row.itemType !== 1) {
        throw new Error('Shared eWeLink devices are read-only')
      }
      const previous = projectDevice(entry, inventory.homes, !!this.sendUpgrade)
      const patch = { deviceid: id }
      const desired = {}
      if (name !== undefined) {
        if (!validText(name)) {
          throw new Error('Invalid device name')
        }
        desired.name = name.trim()
        if (desired.name !== previous.name) {
          patch.name = desired.name
        }
      }
      if (roomId !== undefined) {
        const home = inventory.homes.find(home => home.id === entry.homeId)
        if (!home || !projectHome(home).rooms.some(room => room.id === roomId)) {
          throw new Error('Choose a room in the device’s current eWeLink home')
        }
        desired.roomId = roomId
        if (desired.roomId !== previous.roomId) {
          patch.roomid = desired.roomId
        }
      }
      const fields = Object.keys(desired)
      if (!fields.length) {
        throw new Error('No device changes requested')
      }
      let device = previous
      let observed = inventory
      if (Object.keys(patch).length > 1) {
        // A lost reply can follow a successful write. Verify what the provider
        // actually retained before offering the caller another attempt.
        try {
          await request(this.client, 'POST', 'device/update-info', patch)
        } catch {
          // Readback determines the outcome for each field independently.
        }
        try {
          const fresh = await readInventory(this.client)
          device = projectDevice(getDevice(fresh, id), fresh.homes, !!this.sendUpgrade)
          observed = fresh
        } catch {
          throw new Error('Device changes could not be verified. Refresh before trying again.')
        }
      }
      const outcomes = Object.fromEntries(fields.map(field => [
        field,
        device[field] === desired[field] && (field !== 'roomId' || device.homeId === previous.homeId)
          ? 'verified'
          : 'failed',
      ]))
      const verified = Object.values(outcomes).filter(status => status === 'verified').length
      await this.onInventory?.(observed)
      return {
        device,
        outcomes,
        status: verified === fields.length
          ? 'verified'
          : verified ? 'partial' : 'failed',
      }
    })
  }

  async checkFirmware({ id }) {
    const attempt = this.upgrades.get(id)
    if (attempt) {
      const status = await this.firmwareStatus({ id, version: attempt.version })
      if (status.status === 'pending') {
        return status
      }
    }
    const inventory = await readInventory(this.client)
    const { result } = await queryFirmware(this.client, getDevice(inventory, id))
    return result
  }

  async upgradeFirmware({ id, version }) {
    return this.withWrite(id, async () => {
      if (!this.sendUpgrade || !validText(version, 64)) {
        throw new Error('Firmware upgrade is unavailable')
      }
      const previous = this.upgrades.get(id)
      if (previous) {
        const status = await this.firmwareStatus({ id, version: previous.version })
        if (status.status === 'pending' || (status.status === 'verified' && version === previous.version)) {
          return status
        }
      }
      const inventory = await readInventory(this.client)
      const entry = getDevice(inventory, id)
      const { result, params } = await queryFirmware(this.client, entry)
      if (!result.available || result.latestVersion !== version || !params) {
        throw new Error('The requested firmware is no longer available. Check for updates again.')
      }
      if (!result.online) {
        throw new Error('The device must be online to upgrade its firmware')
      }
      const attempt = {
        version,
        currentVersion: result.currentVersion,
        started: Date.now(),
        itemType: entry.row.itemType,
      }
      this.upgrades.set(id, attempt)
      try {
        // Only the current provider-supplied model and firmware manifest can be
        // sent to a device. Never accept binary URLs or digests from the UI.
        await this.sendUpgrade(entry.row.itemData, params)
      } catch {
        this.upgrades.delete(id)
        throw new Error('The eWeLink firmware upgrade request was rejected')
      }
      return { ...result, available: false, status: 'pending' }
    })
  }

  async firmwareStatus({ id, version }) {
    const attempt = this.upgrades.get(id)
    if (!attempt || attempt.version !== version) {
      throw new Error('No matching firmware upgrade is being tracked. Check the current firmware version.')
    }
    // Read the actual provider-reported firmware after the device reboots. No
    // progress percentage or successful result can be inferred from a WS ACK.
    let device
    try {
      const result = await request(this.client, 'POST', 'device/thing', {
        thingList: [
          { id, itemType: attempt.itemType },
        ],
      })
      const row = result?.thingList?.find(row => row?.itemType === attempt.itemType && row.itemData?.deviceid === id)
      device = row?.itemData
    } catch {
      // Devices may disappear during reboot or eWeLink can be temporarily
      // unreachable. Keep the attempt in progress until a valid read or expiry.
    }
    const currentVersion = text(device?.params?.fwVersion)
    const verified = !!currentVersion && currentVersion === attempt.version && device.online === true
    const expired = Date.now() - attempt.started >= upgradeTimeout
    return {
      id,
      currentVersion: currentVersion || attempt.currentVersion,
      latestVersion: attempt.version,
      available: false,
      online: device?.online === true,
      status: verified
        ? 'verified'
        : expired ? 'timeout' : 'pending',
    }
  }
}
