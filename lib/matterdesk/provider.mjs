import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'

const catalogs = new WeakMap()
const queues = new WeakMap()
const refreshInterval = 10 * 60_000

export async function request(client, method, path, data) {
  const headers = {
    'Authorization': `Bearer ${client.aToken}`,
    'X-CK-Appid': client.appId,
    'X-CK-Nonce': randomBytes(4).toString('hex'),
  }
  const url = `https://${client.httpHost}/v2/${path}`
  let result
  try {
    result = method === 'GET'
      ? await client.axiosClient.get(url, { headers, params: data })
      : await client.axiosClient.post(url, data, { headers })
  } catch {
    // Axios errors can contain authentication headers and provider data.
    throw new Error('eWeLink metadata request failed')
  }
  if (result.data?.error !== 0) {
    throw new Error('eWeLink metadata request failed')
  }
  return result.data.data
}

// Room IDs belong to a particular home. The same room name, or even the same
// opaque ID from another home, must never select a different vendor destination.
function keyFor(home, room) {
  return createHash('sha256')
    .update(JSON.stringify([home, room]))
    .digest('hex')
}

function currentHomes(client) {
  const cached = catalogs.get(client)
  if (cached && Date.now() < cached.until) {
    return cached.value
  }
  const value = request(client, 'GET', 'family')
    .then((result) => {
      if (!Array.isArray(result?.familyList)) {
        throw new TypeError('Invalid eWeLink home catalog')
      }
      return result.familyList
    })
    .catch((error) => {
      catalogs.delete(client)
      throw error
    })
  catalogs.set(client, { until: Date.now() + refreshInterval, value })
  return value
}

// Get Specified Things accepts up to ten devices. Coalesce simultaneous reads
// from the individual endpoints without polling power or sensor state.
function readThing(client, id, itemType) {
  let queue = queues.get(client)
  if (!queue) {
    queue = []
    queues.set(client, queue)
    setImmediate(async () => {
      queues.delete(client)
      while (queue.length) {
        const batch = queue.splice(0, 10)
        try {
          const result = await request(client, 'POST', 'device/thing', {
            thingList: batch.map(({ id, itemType }) => ({ id, itemType })),
          })
          for (const job of batch) {
            const row = result?.thingList?.find(
              row =>
                row.itemData?.deviceid === job.id
                && [1, 2].includes(row.itemType),
            )
            if (row) {
              job.resolve(row)
            } else {
              job.reject(new Error('eWeLink device unavailable'))
            }
          }
        } catch (error) {
          for (const job of batch) job.reject(error)
        }
      }
    })
  }
  return new Promise((resolve, reject) =>
    queue.push({ id, itemType, resolve, reject }),
  )
}

export function metadataSource(platform, device, { primaryName, homes }) {
  const client = platform.httpClient
  const connected = !!client?.aToken && !!client.axiosClient
  const initialHomes = typeof homes === 'function'
    ? homes()
    : homes
  const deviceId = device.deviceid
  let itemType = device.matterItemType
  let mappedRooms = new Map()

  function snapshot(row, families, type) {
    const family = row.family?.familyid ?? row.matterFamilyId
    const associated = Array.isArray(families)
      ? families.find(h => h.id === family)
      : undefined
    const rooms = new Map()
    for (const room of associated?.roomList ?? []) {
      if (
        typeof room.id === 'string'
        && room.id
        && typeof room.name === 'string'
        && room.name.trim()
        && !/[\p{Cc}\p{Cs}]/u.test(room.name)
        && Buffer.byteLength(room.name) <= 160
      ) {
        rooms.set(keyFor(family, room.id), { id: room.id, label: room.name })
      }
    }
    mappedRooms = rooms
    const key = row.family?.roomid
      ? keyFor(family, row.family.roomid)
      : ''
    // The wire contract can carry at most 256 rooms, including the assigned room.
    const catalog = [...rooms].sort(([a], [b]) => a.localeCompare(b)).slice(0, 256)
    if (rooms.has(key) && !catalog.some(([id]) => id === key)) {
      catalog[catalog.length - 1] = [
        key,
        rooms.get(key),
      ]
    }
    const canEdit = connected && primaryName && type === 1
    return {
      home: family ?? '',
      caps: { name: canEdit, roomKey: canEdit && !!associated },
      name: primaryName ? row.name : undefined,
      rooms: Array.isArray(families)
        ? catalog.map(([key, room]) => ({ key, label: room.label }))
        : undefined,
      roomKey: Array.isArray(families)
        ? rooms.has(key)
          ? key
          : ''
        : undefined,
    }
  }

  const initial = snapshot(device, initialHomes, itemType)
  if (connected && Array.isArray(initialHomes) && !catalogs.has(client)) {
    catalogs.set(client, { until: Date.now() + refreshInterval, value: initialHomes })
  }
  return {
    initial,
    // A synthetic channel or group cannot write metadata for its physical parent.
    canRead: !!(connected && primaryName && [1, 2].includes(itemType)),
    async read() {
      const [row, families] = await Promise.all([
        readThing(client, deviceId, itemType),
        currentHomes(client),
      ])
      itemType = row.itemType
      if (!row.itemData.family?.familyid && device.matterFamilyId) {
        // Some models omit their home in the individual response. Verify
        // membership in the discovered home before offering its rooms.
        const list = await request(client, 'GET', 'device/thing', { familyid: device.matterFamilyId, num: 0 })
        const member = list?.thingList?.find(entry => entry.itemData?.deviceid === deviceId && entry.itemType === itemType)
        if (member) {
          const observed = { ...member.itemData, matterFamilyId: device.matterFamilyId }
          await platform.syncProviderDeviceMetadata?.(observed, false)
          return snapshot(observed, families, itemType)
        }
      }
      await platform.syncProviderDeviceMetadata?.(row.itemData, false)
      return snapshot(row.itemData, families, itemType)
    },
    async write(patch) {
      if (!primaryName || itemType !== 1) {
        throw new Error('Vendor metadata is read-only')
      }
      const body = { deviceid: deviceId }
      if (patch.name !== undefined) {
        body.name = patch.name
      }
      if (patch.roomKey !== undefined) {
        const room = mappedRooms.get(patch.roomKey)
        if (!room) {
          throw new Error('Unknown eWeLink room')
        }
        body.roomid = room.id
      }
      await request(client, 'POST', 'device/update-info', body)
    },
  }
}
