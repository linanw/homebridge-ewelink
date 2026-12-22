import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { metadataSource } from './matterdesk/provider.mjs'

const plugin = '@linanw/homebridge-ewelink'
const platformName = 'eWeLink'
const gestures = ['singlePress', 'doublePress', 'longPress']

function label(name, maxBytes = 32) {
  let result = ''
  for (const char of name) {
    if (Buffer.byteLength(result + char) > maxBytes) {
      break
    }
    result += char
  }
  return result
}

function reachable(hap) {
  return Boolean(hap.context.reachableWAN || hap.context.reachableLAN)
}

function find(service, definition) {
  const id = typeof definition === 'string'
    ? definition
    : definition?.UUID
  return id && service?.characteristics.find(c => c.UUID === id)
}

function scaled(characteristic, scale, known, min = -Infinity, max = Infinity) {
  const value = characteristic?.value
  return known && Number.isFinite(value) && value >= min && value <= max
    ? Math.round(value * scale)
    : null
}

// Project the services the upstream plugin actually exposes, including simulations and channels.
// Looking up existing characteristics avoids enabling optional services just by reading them.
export function mappings(platform, hap, device, cached = false) {
  const { Service, Characteristic: C } = platform.api.hap
  const types = platform.api.matter.deviceTypes
  const params = device.params ?? {}
  const batteryService = hap.getService(Service.Battery)
  const eve = platform.eveChar?.uuids ?? {}
  const results = []
  for (const [kind, type] of [
    ['Outlet', 'OnOffOutlet'],
    ['Switch', 'OnOffOutlet'],
    ['Lightbulb', 'OnOffLight'],
    ['TemperatureSensor', 'TemperatureSensor'],
    ['HumiditySensor', 'HumiditySensor'],
    ['MotionSensor', 'MotionSensor'],
    ['ContactSensor', 'ContactSensor'],
    ['LeakSensor', 'LeakSensor'],
    ['StatelessProgrammableSwitch', 'GenericSwitch'],
  ]) {
    for (const service of hap.services.filter(s => s.UUID === Service[kind]?.UUID)) {
      const seen = new Set()
      const known = (c, keys) => cached || seen.has(c) || keys.some(key => params[key] != null)
      const on = find(service, C.On)
      let deviceType = types[type]
      let snapshot
      let handlers = {}
      let event
      if (on) {
        const write = (value) => {
          if (!reachable(hap)) {
            throw new Error('eWeLink device is offline')
          }
          return on.handleSetRequest(value)
        }
        handlers = {
          onOff: {
            on: () => write(true),
            off: () => write(false),
            toggle: () => write(!on.value),
          },
        }
        const brightness = kind === 'Lightbulb' && find(service, C.Brightness)
        if (brightness) {
          deviceType = types.DimmableLight
          const toPercent = level => Math.round(level * 100 / 254)
          const setLevel = async ({ level }) => {
            if (!reachable(hap)) {
              throw new Error('eWeLink device is offline')
            }
            if (!Number.isInteger(level) || level < 0 || level > 254) {
              throw new Error('Invalid Matter light level')
            }
            await brightness.handleSetRequest(toPercent(level))
          }
          handlers.levelControl = {
            moveToLevel: setLevel,
            moveToLevelWithOnOff: async (request) => {
              if (!request.level) {
                return write(false)
              }
              if (!on.value) {
                await write(true)
              }
              return setLevel(request)
            },
            step: ({ stepMode, stepSize }) => {
              const level = Math.round(brightness.value * 254 / 100)
              return setLevel({
                level: Math.min(254, Math.max(0, level + (stepMode === 0
                  ? stepSize
                  : -stepSize))),
              })
            },
            move: () => { throw new Error('Continuous dimming is unavailable on this eWeLink light') },
            stop: async () => {},
          }
        }
        const measurements = [
          [
            'activePower',
            find(service, eve.currentConsumption),
            ['power', 'actPow_00', 'power_00'],
          ],
          [
            'voltage',
            find(service, eve.voltage),
            ['voltage', 'voltage_00', 'voltageV'],
          ],
          [
            'activeCurrent',
            find(service, eve.electricCurrent),
            ['current', 'current_00', 'currentA'],
          ],
        ].filter(([, c]) => c)
        const energy = find(service, eve.totalConsumption)
        snapshot = () => {
          const clusters = {
            onOff: {
              onOff: Boolean(on.value),
            },
          }
          if (brightness) {
            clusters.levelControl = {
              currentLevel: Math.max(1, Math.round(brightness.value * 254 / 100)),
            }
          }
          if (measurements.length) {
            clusters.electricalPowerMeasurement = Object.fromEntries(measurements.map(([key, c, keys]) =>
              [
                key,
                scaled(c, 1000, known(c, keys)),
              ]))
          }
          if (energy) {
            const reading = scaled(energy, 1_000_000, known(energy, [
              'totalPower',
              'kwh',
              'dayKwh',
              'oneKwh',
            ]), 0)
            clusters.electricalEnergyMeasurement = {
              cumulativeEnergyImported: reading === null
                ? null
                : { energy: reading },
            }
          }
          return clusters
        }
      } else if (kind === 'TemperatureSensor' || kind === 'HumiditySensor') {
        const temp = kind === 'TemperatureSensor'
        const c = find(service, temp ? C.CurrentTemperature : C.CurrentRelativeHumidity)
        if (!c) {
          continue
        }
        const keys = temp
          ? ['temperature', 'currentTemperature', 'temp']
          : ['humidity', 'currentHumidity', 'humi']
        const cluster = temp ? 'temperatureMeasurement' : 'relativeHumidityMeasurement'
        snapshot = () => ({
          [cluster]: {
            measuredValue: scaled(c, 100, known(c, keys), temp
              ? -273.15
              : 0, temp ? 327.67 : 100),
          },
        })
      } else if (kind === 'MotionSensor') {
        const c = find(service, C.MotionDetected)
        if (!c) {
          continue
        }
        snapshot = () => ({
          occupancySensing: {
            occupancy: {
              occupied: Boolean(c.value),
            },
            occupancySensorType: 0,
            occupancySensorTypeBitmap: { pir: true },
          },
        })
      } else if (kind === 'ContactSensor' || kind === 'LeakSensor') {
        const contact = kind === 'ContactSensor'
        const c = find(service, contact ? C.ContactSensorState : C.LeakDetected)
        if (!c) {
          continue
        }
        snapshot = () => ({
          booleanState: {
            stateValue: contact
              ? c.value === 0
              : c.value === 1,
          },
        })
      } else if (kind === 'StatelessProgrammableSwitch') {
        event = find(service, C.ProgrammableSwitchEvent)
        if (!event) {
          continue
        }
        snapshot = () => ({})
      } else {
        continue
      }
      const primary = results.length === 0
      const batt = primary && find(batteryService, C.BatteryLevel)
      const low = primary && find(batteryService, C.StatusLowBattery)
      results.push({
        type: deviceType,
        service,
        kind,
        event,
        primary,
        batteryService: batt ? batteryService : undefined,
        observe: c => seen.add(c),
        handlers,
        snapshot() {
          const clusters = snapshot()
          if (batt) {
            clusters.powerSource = {
              status: 1,
              order: 0,
              description: 'Battery',
              batPresent: true,
              batPercentRemaining: scaled(batt, 2, known(batt, ['battery', 'batPercent']), 0, 100),
              batChargeLevel: low?.value === 1
                ? 1
                : 0,
            }
          }
          clusters.bridgedDeviceBasicInformation = {
            reachable: reachable(hap),
          }
          return clusters
        },
      })
    }
  }
  return results
}

export class EwelinkMatter {
  constructor(platform) {
    this.platform = platform
    this.api = platform.api.matter
    this.cached = new Map()
    this.cachedHap = new Set()
    this.devices = new Map()
    this.endpoints = new Map()
    this.closed = false
  }

  warn(error) {
    this.platform.log.warn('eWeLink Matter: %s', error.message)
  }

  restore(accessory) {
    this.cached.set(accessory.UUID, accessory)
  }

  async discover(accessories, initialized, reported, authoritative) {
    this.devices = initialized
    const active = new Set()
    const tasks = []
    for (const hap of accessories.values()) {
      const device = initialized.get(hap.context.eweDeviceId)
      if (!device || hap.context.hidden || !hap.control) {
        continue
      }
      tasks.push(...this.addServices(hap, device, active))
    }
    await Promise.all(tasks)
    if (this.closed) {
      return
    }
    await this.markUnavailable(active)
    if (!authoritative) {
      return
    }
    for (const [uuid, old] of this.cached) {
      if (!old.context?.eweDeviceId || active.has(uuid)) {
        continue
      }
      if (reported.has(old.context.eweDeviceId) && !initialized.has(old.context.eweDeviceId)) {
        continue
      }
      await this.api.unregisterPlatformAccessories(plugin, platformName, [old])
      const id = old.context.metadataIdentity
      if (id && !Array.from(this.endpoints.values()).some(e => e.identity === id)) {
        const { retireMetadata } = await import('./matterdesk/cluster.mjs')
        retireMetadata(this.platform.api.user.storagePath(), 'ewelink', id)
      }
      this.cached.delete(uuid)
    }
  }

  async markUnavailable(active = new Set()) {
    for (const uuid of this.cached.keys()) {
      if (active.has(uuid)) {
        continue
      }
      if (await this.api.getAccessoryState(uuid, 'bridgedDeviceBasicInformation')) {
        await this.api.updateAccessoryState(uuid, 'bridgedDeviceBasicInformation', { reachable: false })
      }
    }
  }

  serviceAdded(hap) {
    const device = this.devices.get(hap.context.eweDeviceId)
    if (device && !this.closed) {
      this.addServices(hap, device)
    }
  }

  addServices(hap, device, active) {
    const tasks = []
    for (const mapping of mappings(this.platform, hap, device, this.cachedHap.has(hap.UUID))) {
      const { service } = mapping
      const uuid = this.api.uuid.generate(`ewelink/${hap.UUID}/${service.UUID}/${service.subtype ?? ''}`)
      active?.add(uuid)
      if (this.endpoints.has(uuid)) {
        continue
      }
      const endpoint = {
        hap,
        uuid,
        mapping,
        identity: mapping.primary ? hap.UUID : undefined,
        sent: new Map(),
        pending: Promise.resolve(),
      }
      this.endpoints.set(uuid, endpoint)
      const change = ({ characteristic, newValue }) => {
        mapping.observe(characteristic)
        if (characteristic === mapping.event && gestures[newValue]) {
          this.enqueue(endpoint, () => this.api.switch.emitGesture(uuid, gestures[newValue]))
        } else {
          this.enqueue(endpoint, () => this.sync(endpoint))
        }
      }
      service.on('characteristic-change', change)
      mapping.batteryService?.on('characteristic-change', change)
      endpoint.remove = () => {
        service.removeListener('characteristic-change', change)
        mapping.batteryService?.removeListener('characteristic-change', change)
        endpoint.metadata?.stop()
      }
      endpoint.pending = this.register(endpoint, device).catch((error) => {
        endpoint.remove()
        this.endpoints.delete(uuid)
        this.warn(error)
      })
      tasks.push(endpoint.pending)
    }
    return tasks
  }

  async register(endpoint, device) {
    const { mapping, uuid, hap, identity } = endpoint
    const { attachMetadata, preserveBridgedIdentity } = await import('./matterdesk/cluster.mjs')
    if (this.closed) {
      return
    }
    const role = mapping.kind === 'StatelessProgrammableSwitch'
      ? 'button'
      : mapping.kind.replace(/Sensor$/, '').toLowerCase()
    const name = mapping.primary
      ? hap.displayName
      : `${label(hap.displayName, 31 - Buffer.byteLength(role))} ${role}`
    const uniqueId = createHash('sha256').update(`ewelink/${identity || uuid}`).digest('hex').slice(0, 32)
    const accessory = {
      UUID: uuid,
      displayName: label(name),
      deviceType: mapping.type,
      manufacturer: label(device.brandName || 'eWeLink'),
      model: label(device.productModel || 'eWeLink'),
      serialNumber: uniqueId,
      context: { eweDeviceId: device.deviceid, metadataIdentity: identity },
      clusters: mapping.snapshot(),
      handlers: mapping.handlers,
    }
    if (mapping.event) {
      accessory.clusters.switch = { currentPosition: 0, numberOfPositions: 2, multiPressMax: 2 }
    }
    const update = (cluster, attrs) => this.api.updateAccessoryState(uuid, cluster, attrs)
    if (identity) {
      endpoint.metadata = attachMetadata(accessory, {
        directory: this.platform.api.user.storagePath(),
        namespace: 'ewelink',
        identity,
        name,
        source: metadataSource(this.platform, device, {
          primaryName: hap.context.switchNumber === 'X' && device.extra.uiid !== 5000,
          homes: () => this.platform.httpClient?.families,
        }),
        label,
        update,
        warn: error => this.warn(error),
      })
    } else {
      preserveBridgedIdentity(accessory, uniqueId)
    }
    await this.api.registerPlatformAccessories(plugin, platformName, [accessory])
    const deadline = Date.now() + 20000
    while (!this.closed) {
      const state = await this.api.getAccessoryState(uuid, identity ? 'matterDeskPluginMetadata' : 'bridgedDeviceBasicInformation')
      if (identity
        ? state?.state?.identity === identity
        : state?.uniqueId === uniqueId) {
        break
      }
      if (Date.now() > deadline) {
        throw new Error(`Timed out registering ${mapping.kind}`)
      }
      await delay(100)
    }
    if (this.closed) {
      return
    }
    endpoint.ready = true
    await this.sync(endpoint)
    await endpoint.metadata?.start()
  }

  async sync(endpoint) {
    for (const [cluster, attrs] of Object.entries(endpoint.mapping.snapshot())) {
      const serialized = JSON.stringify(attrs)
      if (endpoint.sent.get(cluster) === serialized) {
        continue
      }
      await this.api.updateAccessoryState(endpoint.uuid, cluster, attrs)
      endpoint.sent.set(cluster, serialized)
    }
  }

  enqueue(endpoint, action) {
    endpoint.pending = endpoint.pending.then(() => {
      if (!this.closed && endpoint.ready) {
        return action()
      }
    }).catch(error => this.warn(error))
  }

  changed(hap) {
    for (const endpoint of this.endpoints.values()) {
      if (endpoint.hap === hap) {
        this.enqueue(endpoint, () => this.sync(endpoint))
      }
    }
  }

  refreshDeviceMetadata(deviceId, refreshProvider = true) {
    for (const endpoint of this.endpoints.values()) {
      if (endpoint.hap.context.eweDeviceId !== deviceId) {
        continue
      }
      if (endpoint.metadata) {
        void endpoint.metadata.refresh(endpoint.hap.displayName, refreshProvider)
      } else {
        const role = endpoint.mapping.kind === 'StatelessProgrammableSwitch'
          ? 'button'
          : endpoint.mapping.kind.replace(/Sensor$/, '').toLowerCase()
        const name = `${label(endpoint.hap.displayName, 31 - Buffer.byteLength(role))} ${role}`
        this.enqueue(endpoint, () => this.api.updateAccessoryState(endpoint.uuid, 'bridgedDeviceBasicInformation', {
          nodeLabel: label(name),
        }))
      }
    }
  }

  stop() {
    this.closed = true
    for (const endpoint of this.endpoints.values()) endpoint.remove()
  }
}
