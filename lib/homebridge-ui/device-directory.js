import { readdir, readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'

const owners = new Set(['@linanw/homebridge-ewelink', '@homebridge-plugins/homebridge-ewelink', 'homebridge-ewelink'])

async function cacheFiles(directory, pattern) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  })
  return Promise.all(entries.filter(entry => entry.isFile() && pattern.test(entry.name)).map(async (entry) => {
    try {
      return JSON.parse(await readFile(join(directory, entry.name), 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) {
        return null
      }
      throw error
    }
  }))
}

function ip(value) {
  return typeof value === 'string' && isIP(value)
    ? value
    : ''
}

function mac(value) {
  if (typeof value !== 'string' || !/^(?:[\da-f]{12}|(?:[\da-f]{2}:){5}[\da-f]{2}|(?:[\da-f]{2}-){5}[\da-f]{2})$/i.test(value)) {
    return ''
  }
  return value.replace(/[:-]/g, '').toUpperCase().match(/../g).join(':')
}

function logo(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) {
    return ''
  }
  const url = new URL(value)
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
    ? url.href
    : ''
}

export async function readDeviceDirectory(storage, configured = []) {
  const [caches, reports] = await Promise.all([
    cacheFiles(join(storage, 'accessories'), /^cachedAccessories(?:\.[\da-f]{12})?$/i),
    cacheFiles(join(storage, 'homebridge-ewelink'), /^[\da-f]{32,64}$/i),
  ])
  const devices = new Map()
  for (const item of Array.isArray(configured)
    ? configured
    : []) {
    if (typeof item?.id === 'string' && item.id.trim()) {
      const id = item.id.toLowerCase().replace(/[^a-z0-9]+/g, '')
      if (id) {
        devices.set(id, {
          id: item.id,
          name: typeof item.name === 'string'
            ? item.name
            : '',
          ip: ip(item.ip),
          mac: '',
        })
      }
    }
  }
  for (const entry of reports) {
    const device = entry?.value
    if (typeof device?.deviceid !== 'string' || !device.deviceid || device.deviceid !== entry.key) {
      continue
    }
    devices.set(device.deviceid, {
      id: device.deviceid,
      name: device.name || devices.get(device.deviceid)?.name || '',
      ip: ip(device.params?.localIP) || devices.get(device.deviceid)?.ip || '',
      mac: mac(device.extra?.staMac),
    })
  }
  const accessories = []
  for (const accessory of caches.filter(Array.isArray).flat()) {
    const info = accessory?.context
    if (!owners.has(accessory?.plugin) || accessory.platform !== 'eWeLink' || !info?.eweDeviceId || !info.hbDeviceId) {
      continue
    }
    const id = info.eweDeviceId
    const address = ip(info.ip) || ip(info.reachableLAN)
    const hardware = mac(info.macAddress)
    const row = devices.get(id) ?? { id, name: '', ip: '', mac: '' }
    // Every channel stores its physical device's canonical provider name.
    // This takes precedence over an older LAN report or configuration label.
    if (typeof info.eweDeviceName === 'string' && info.eweDeviceName.trim()) {
      row.name = info.eweDeviceName
    } else {
      row.name ||= accessory.displayName
    }
    row.ip = info.eweUIID === 5000
      ? ''
      : address || row.ip
    row.mac = info.eweUIID === 5000
      ? ''
      : hardware || row.mac
    devices.set(id, row)
    // These are the only accessory fields the existing configuration picker uses.
    // HAP contexts also carry eWeLink authentication and LAN encryption keys.
    accessories.push({
      displayName: accessory.displayName,
      context: {
        eweDeviceId: id,
        hbDeviceId: info.hbDeviceId,
        eweUIID: info.eweUIID,
        reachableWAN: Boolean(info.reachableWAN),
        reachableLAN: Boolean(info.reachableLAN),
        eweBrandName: info.eweBrandName,
        eweModel: info.eweModel,
        firmware: info.firmware,
        eweShared: Boolean(info.eweShared),
        ip: address,
        macAddress: hardware,
        eweBrandLogo: logo(info.eweBrandLogo),
      },
    })
  }
  return {
    accessories,
    devices: [
      ...devices.values(),
    ],
  }
}
