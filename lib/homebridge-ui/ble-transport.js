import { Buffer } from 'node:buffer'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'

// Stock eWeLink provisioning GATT service and characteristics.
const serviceUuid = '6e400001-b5a3-f393-e0a9-e50e24dc4185'
const txUuid = '0000bbb0-0000-1000-8000-00805f9b34fb'
const rxUuid = '0000bbb1-0000-1000-8000-00805f9b34fb'
const adapterInterface = 'org.bluez.Adapter1'
const deviceInterface = 'org.bluez.Device1'
const serviceInterface = 'org.bluez.GattService1'
const characteristicInterface = 'org.bluez.GattCharacteristic1'
const propertiesInterface = 'org.freedesktop.DBus.Properties'
const managerInterface = 'org.freedesktop.DBus.ObjectManager'
const busInterface = 'org.freedesktop.DBus'
const busPath = '/org/freedesktop/DBus'

const deviceName = /^ck_([a-f\d]{10})$/i
const addressPattern = /^(?:[a-f\d]{2}:){5}[a-f\d]{2}$/i
const advertisementFields = new Set([
  'RSSI',
  'ManufacturerData',
  'ServiceData',
  'AdvertisingData',
  'AdvertisingFlags',
  'TxPower',
])
const recentScanMs = 120_000
const maximumBodyLength = 65535

function value(properties, key) {
  return properties?.[key]?.value
}

function signalFor(controller, callerSignal) {
  return callerSignal
    ? AbortSignal.any([controller.signal, callerSignal])
    : controller.signal
}

function abortError() {
  return new Error('Bluetooth operation cancelled.')
}

function bounded(action, timeoutMs, signal) {
  if (signal?.aborted) {
    return Promise.reject(abortError())
  }
  return new Promise((resolve, reject) => {
    let timer
    let onAbort
    let settled = false
    const finish = (callback, result) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      callback(result)
    }
    onAbort = () => finish(reject, abortError())
    timer = setTimeout(() => finish(reject, new Error('Bluetooth operation timed out.')), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    Promise.resolve().then(() => {
      if (signal?.aborted) {
        throw abortError()
      }
      return action()
    }).then(result => finish(resolve, result), error => finish(reject, error))
  })
}

function matchesAdvertisement(properties) {
  return Object.keys(properties || {}).some(key => advertisementFields.has(key))
}

function validDevicePath(path, adapterPath) {
  return typeof path === 'string' && path.startsWith(`${adapterPath}/`) && /^\/org\/bluez\/hci\d+\/dev_(?:[\da-f]{2}_){5}[\da-f]{2}$/i.test(path)
}

function frame(command, payload) {
  if (!Number.isInteger(command) || command < 0 || command > 65535 || !(payload instanceof Uint8Array) || payload.length > maximumBodyLength) {
    throw new Error('Invalid Bluetooth provisioning message.')
  }
  const header = Buffer.alloc(4)
  header.writeUInt16LE(command, 0)
  header.writeUInt16LE(payload.length, 2)
  return Buffer.concat([
    header,
    Buffer.from(payload),
  ])
}

// BlueZ retains Device1 objects after discovery. Only paths emitting an actual
// advertising-data signal during this scan are eligible for provisioning.
// https://github.com/bluez/bluez/blob/master/doc/org.bluez.Adapter.rst
export class BlueZBleTransport {
  constructor({ dbus } = {}) {
    this.dbus = dbus
    this.scanned = new Map()
  }

  async init(signal) {
    if (!this.bus) {
      if (!this.dbus) {
        if (process.platform !== 'linux') {
          throw new Error('Bluetooth provisioning requires a Linux BlueZ host.')
        }
        this.dbus = (await import('@particle/dbus-next')).default
      }
      if (signal.aborted) {
        throw abortError()
      }
      const bus = this.dbus.systemBus({ negotiateUnixFd: false })
      this.bus = bus
      this.busFailed = false
      bus.on('error', () => {
        if (this.bus !== bus) {
          return
        }
        this.busFailed = true
        this.operationController?.abort()
        this.connection?.controller.abort()
      })
      if (!this.bus.name) {
        let onConnect
        let onError
        try {
          await bounded(() => new Promise((resolve, reject) => {
            onConnect = resolve
            onError = reject
            this.bus.once('connect', onConnect)
            this.bus.once('error', onError)
            if (this.bus.name) {
              resolve()
            }
          }), 5000, signal)
        } finally {
          if (onConnect) {
            this.bus.off('connect', onConnect)
          }
          if (onError) {
            this.bus.off('error', onError)
          }
        }
      }
    }
    const [owner] = await this.call(busPath, busInterface, 'GetNameOwner', 's', ['org.bluez'], { signal, destination: busInterface })
    if (typeof owner !== 'string' || !owner.startsWith(':')) {
      throw new Error('BlueZ service is unavailable.')
    }
    this.owner = owner
  }

  async call(path, iface, member, signature = '', body = [], { signal, timeoutMs = 5000, destination = this.owner } = {}) {
    const reply = await bounded(() => this.bus.call(new this.dbus.Message({
      destination,
      path,
      interface: iface,
      member,
      signature,
      body,
    })), timeoutMs, signal)
    return reply.body
  }

  async managed(signal) {
    const [objects] = await this.call('/', managerInterface, 'GetManagedObjects', '', [], { signal })
    if (!objects || typeof objects !== 'object') {
      throw new Error('BlueZ returned an invalid device inventory.')
    }
    return objects
  }

  async match(rule, signal) {
    await this.call(busPath, busInterface, 'AddMatch', 's', [rule], { signal, destination: busInterface })
  }

  async removeMatch(rule) {
    await this.call(busPath, busInterface, 'RemoveMatch', 's', [rule], { timeoutMs: 2000, destination: busInterface }).catch(() => undefined)
  }

  async operation(action, callerSignal) {
    if (this.closed || this.operationPromise || this.connection) {
      throw new Error('Another Bluetooth operation is active or the session is closed.')
    }
    this.operationController = new AbortController()
    const signal = signalFor(this.operationController, callerSignal)
    this.operationPromise = Promise.resolve().then(() => action(signal))
    try {
      return await this.operationPromise
    } finally {
      this.operationPromise = undefined
      this.operationController = undefined
      if (this.busFailed && !this.connection) {
        this.bus?.disconnect()
        this.bus = undefined
        this.owner = undefined
      }
    }
  }

  async scan({ durationMs = 8000, signal } = {}) {
    if (!Number.isInteger(durationMs) || durationMs < 250 || durationMs > 30000) {
      throw new Error('Bluetooth scan duration must be between 250 and 30000 milliseconds.')
    }
    return this.operation(activeSignal => this.scanDevices(durationMs, activeSignal), signal)
  }

  async scanDevices(durationMs, signal) {
    this.scanned.clear()
    let adapterPath
    let discoveryRequested = false
    let filterRequested = false
    let collecting = false
    const seen = new Set()
    const matchRules = [
      `type='signal',sender='org.bluez',interface='${managerInterface}',member='InterfacesAdded'`,
      `type='signal',sender='org.bluez',interface='${propertiesInterface}',member='PropertiesChanged',arg0='${deviceInterface}',path_namespace='/org/bluez'`,
    ]
    const installedRules = []
    const onMessage = (message) => {
      if (!collecting || message.sender !== this.owner || message.type !== this.dbus.MessageType.SIGNAL) {
        return
      }
      if (message.interface === managerInterface && message.member === 'InterfacesAdded' && Array.isArray(message.body)) {
        const [path, interfaces] = message.body
        if (validDevicePath(path, adapterPath) && matchesAdvertisement(interfaces?.[deviceInterface])) {
          seen.add(path)
        }
      } else if (message.interface === propertiesInterface && message.member === 'PropertiesChanged' && message.body?.[0] === deviceInterface) {
        if (validDevicePath(message.path, adapterPath) && matchesAdvertisement(message.body[1])) {
          seen.add(message.path)
        }
      }
    }
    try {
      await this.init(signal)
      const objects = await this.managed(signal)
      adapterPath = Object.keys(objects).sort().find(path => /^\/org\/bluez\/hci\d+$/.test(path) && value(objects[path][adapterInterface], 'Powered') === true)
      if (!adapterPath) {
        throw new Error('No powered Bluetooth LE adapter was found on the Homebridge host.')
      }
      this.bus.on('message', onMessage)
      for (const rule of matchRules) {
        installedRules.push(rule)
        await this.match(rule, signal)
      }
      const filter = {
        Transport: new this.dbus.Variant('s', 'le'),
        DuplicateData: new this.dbus.Variant('b', true),
        Pattern: new this.dbus.Variant('s', 'ck_'),
      }
      filterRequested = true
      try {
        await this.call(adapterPath, adapterInterface, 'SetDiscoveryFilter', 'a{sv}', [filter], { signal })
      } catch (error) {
        // Older BlueZ versions may not implement Pattern. Local filtering is
        // mandatory in either case because other clients' filters can merge.
        if (!['org.bluez.Error.InvalidArguments', 'org.bluez.Error.NotSupported', 'org.freedesktop.DBus.Error.InvalidArgs'].includes(error.type)) {
          throw error
        }
        delete filter.Pattern
        await this.call(adapterPath, adapterInterface, 'SetDiscoveryFilter', 'a{sv}', [filter], { signal })
      }
      discoveryRequested = true
      collecting = true
      await this.call(adapterPath, adapterInterface, 'StartDiscovery', '', [], { signal })
      await delay(durationMs, undefined, { signal })
      // Read current properties for only freshly observed advertisements; a
      // cached object by itself is never a scan result.
      const updated = await this.managed(signal)
      const selected = []
      for (const path of seen) {
        const device = updated[path]?.[deviceInterface]
        const name = value(device, 'Name')
        const match = typeof name === 'string' && deviceName.exec(name)
        const address = value(device, 'Address')
        if (!match || typeof address !== 'string' || !addressPattern.test(address) || value(device, 'Adapter') !== adapterPath) {
          continue
        }
        const id = match[1].toLowerCase()
        const display = {
          id,
          address: address.toUpperCase(),
          name,
        }
        const rssi = value(device, 'RSSI')
        if (typeof rssi === 'number' && Number.isFinite(rssi)) {
          display.rssi = rssi
        }
        this.scanned.set(display.address, {
          ...display,
          path,
          adapterPath,
          expires: Date.now() + recentScanMs,
        })
        selected.push(display)
      }
      return selected
    } catch (error) {
      this.scanned.clear()
      if (this.busFailed) {
        throw new Error('The Bluetooth system bus is unavailable. Check Linux BlueZ and Homebridge system bus access.')
      }
      if (signal.aborted) {
        throw abortError()
      }
      if (error.message.includes('No powered Bluetooth')) {
        throw error
      }
      throw new Error('Bluetooth scan failed. Check the Homebridge host Bluetooth adapter and BlueZ system bus access.')
    } finally {
      collecting = false
      this.bus?.off('message', onMessage)
      if (discoveryRequested) {
        await this.call(adapterPath, adapterInterface, 'StopDiscovery', '', [], { timeoutMs: 2000 }).catch(() => undefined)
      }
      if (filterRequested) {
        await this.call(adapterPath, adapterInterface, 'SetDiscoveryFilter', 'a{sv}', [{}], { timeoutMs: 2000 }).catch(() => undefined)
      }
      for (const rule of installedRules) await this.removeMatch(rule)
    }
  }

  async connect({ id, address, signal } = {}) {
    if (typeof id !== 'string' || !/^[\da-f]{10}$/i.test(id) || typeof address !== 'string' || !addressPattern.test(address)) {
      throw new Error('Select a nearby Bluetooth provisioning device.')
    }
    const result = this.scanned.get(address.toUpperCase())
    if (!result || result.id !== id.toLowerCase() || Date.now() >= result.expires) {
      throw new Error('The selected Bluetooth device is no longer in the current scan. Scan again.')
    }
    return this.operation(activeSignal => this.connectDevice(result, activeSignal), signal)
  }

  async connectDevice(result, signal) {
    let connectionRequested = false
    let connection
    try {
      await this.init(signal)
      const objects = await this.managed(signal)
      const properties = objects[result.path]?.[deviceInterface]
      const address = value(properties, 'Address')
      const name = value(properties, 'Name')
      if (typeof address !== 'string' || address.toUpperCase() !== result.address || typeof name !== 'string' || name.toLowerCase() !== result.name.toLowerCase() || value(properties, 'Adapter') !== result.adapterPath) {
        throw new Error('The selected Bluetooth device identity has changed. Scan again.')
      }
      if (value(properties, 'Connected')) {
        throw new Error('The selected Bluetooth device already has an active connection.')
      }
      connectionRequested = true
      try {
        await this.call(result.path, deviceInterface, 'Connect', '', [], { signal, timeoutMs: 15000 })
      } catch (error) {
        if (['org.bluez.Error.AlreadyConnected', 'org.bluez.Error.InProgress'].includes(error.type)) {
          connectionRequested = false
          throw new Error('The selected Bluetooth device already has an active connection.')
        }
        throw error
      }
      const deadline = Date.now() + 15000
      let resolved
      while (Date.now() < deadline) {
        const current = await this.managed(signal)
        const device = current[result.path]?.[deviceInterface]
        if (value(device, 'Connected') && value(device, 'ServicesResolved')) {
          resolved = current
          break
        }
        await delay(250, undefined, { signal })
      }
      if (!resolved) {
        throw new Error('Bluetooth GATT service discovery timed out.')
      }
      const services = Object.entries(resolved).filter(([, interfaces]) => {
        const service = interfaces[serviceInterface]
        return value(service, 'Device') === result.path && value(service, 'UUID')?.toLowerCase() === serviceUuid
      })
      if (services.length !== 1) {
        throw new Error('The selected device does not expose the expected eWeLink GATT service.')
      }
      const servicePath = services[0][0]
      const chars = Object.entries(resolved).filter(([, interfaces]) => value(interfaces[characteristicInterface], 'Service') === servicePath)
      const tx = chars.filter(([, interfaces]) => {
        const characteristic = interfaces[characteristicInterface]
        return value(characteristic, 'UUID')?.toLowerCase() === txUuid && value(characteristic, 'Flags')?.includes('write-without-response')
      })
      const rx = chars.filter(([, interfaces]) => {
        const characteristic = interfaces[characteristicInterface]
        return value(characteristic, 'UUID')?.toLowerCase() === rxUuid && value(characteristic, 'Flags')?.includes('notify')
      })
      if (tx.length !== 1 || rx.length !== 1) {
        throw new Error('The selected device does not expose the expected eWeLink BLE characteristics.')
      }
      connection = new BlueZBleConnection(this, result.path, tx[0][0], rx[0][0])
      await connection.prepare(signal)
      this.connection = connection
      return connection
    } catch (error) {
      if (connection) {
        await connection.close()
      } else if (connectionRequested) {
        await this.call(result.path, deviceInterface, 'Disconnect', '', [], { timeoutMs: 3000 }).catch(() => undefined)
      }
      if (this.busFailed) {
        throw new Error('The Bluetooth system bus became unavailable during connection.')
      }
      if (signal.aborted) {
        throw abortError()
      }
      if (error.message.startsWith('The selected Bluetooth device') || error.message.startsWith('The selected device does not expose') || error.message.includes('GATT service discovery')) {
        throw error
      }
      throw new Error('Could not open the selected eWeLink Bluetooth connection.')
    }
  }

  async close() {
    this.closed = true
    this.operationController?.abort()
    await this.operationPromise?.catch(() => undefined)
    await this.connection?.close()
    this.scanned.clear()
    if (this.bus) {
      this.bus.disconnect()
      this.bus = undefined
    }
  }
}

class BlueZBleConnection {
  constructor(transport, devicePath, txPath, rxPath) {
    this.transport = transport
    this.devicePath = devicePath
    this.txPath = txPath
    this.rxPath = rxPath
    this.controller = new AbortController()
    this.received = Buffer.alloc(0)
    this.matchRule = `type='signal',sender='org.bluez',interface='${propertiesInterface}',member='PropertiesChanged',path='${rxPath}',arg0='${characteristicInterface}'`
    this.onMessage = (message) => {
      if (message.sender === transport.owner && message.type === transport.dbus.MessageType.SIGNAL && message.path === this.rxPath && message.interface === propertiesInterface && message.member === 'PropertiesChanged' && message.body?.[0] === characteristicInterface) {
        this.receive(value(message.body[1], 'Value'))
      }
    }
  }

  async prepare(signal) {
    this.transport.bus.on('message', this.onMessage)
    this.matchInstalled = true
    await this.transport.match(this.matchRule, signal)
    // Flag before invoking StartNotify so an ambiguous timeout is cleaned up.
    this.notifyRequested = true
    await this.transport.call(this.rxPath, characteristicInterface, 'StartNotify', '', [], { signal })
  }

  receive(data) {
    if (data === undefined || this.closed) {
      return
    }
    const pending = this.pending
    if (!Buffer.isBuffer(data) && !(data instanceof Uint8Array) && !(Array.isArray(data) && data.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255))) {
      this.tainted = true
      if (pending && !pending.settled) {
        pending.reject(new Error('Invalid Bluetooth notification.'))
      }
      return
    }
    if (!this.received.length) {
      this.framePending = pending
    }
    this.received = Buffer.concat([
      this.received,
      Buffer.from(data),
    ])
    while (this.received.length >= 4) {
      const command = this.received.readUInt16LE(0)
      const length = this.received.readUInt16LE(2)
      if (this.received.length < 4 + length) {
        return
      }
      const body = this.received.subarray(4, 4 + length)
      this.received = this.received.subarray(4 + length)
      // A frame that started before this exchange, including an unsolicited
      // fragment left after the previous response, cannot complete it.
      const recipient = this.framePending
      if (recipient && recipient === pending && !recipient.settled && command === recipient.command) {
        recipient.resolve(Buffer.from(body))
      }
      // Continue parsing any trailing frames and retain an incomplete one
      // across notifications and exchanges to preserve the stream alignment.
      this.framePending = this.received.length ? pending : undefined
    }
  }

  async exchange(command, payload, { responseCmd = command, timeoutMs = 12000, signal } = {}) {
    if (this.closed || this.tainted || this.exchangePromise) {
      throw new Error('The Bluetooth connection is unavailable or another exchange is active.')
    }
    if (!Number.isInteger(responseCmd) || responseCmd < 0 || responseCmd > 65535 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
      throw new Error('Invalid Bluetooth exchange options.')
    }
    const message = frame(command, payload)
    const exchangeSignal = AbortSignal.any([
      signalFor(this.controller, signal),
      AbortSignal.timeout(timeoutMs),
    ])
    this.exchangePromise = this.sendAndReceive(message, responseCmd, exchangeSignal)
    try {
      return await this.exchangePromise
    } catch (error) {
      // A late reply can have the same opcode as a future exchange. Never
      // reuse a connection after an ambiguous write or timeout.
      this.tainted = true
      if (this.transport.busFailed) {
        throw new Error('The Bluetooth system bus became unavailable during provisioning.')
      }
      if (exchangeSignal.aborted) {
        throw new Error('Bluetooth provisioning exchange timed out or was cancelled.')
      }
      throw new Error('Bluetooth provisioning exchange failed.')
    } finally {
      this.exchangePromise = undefined
    }
  }

  async sendAndReceive(message, command, signal) {
    let onAbort
    const pending = {
      command,
      settled: false,
    }
    const response = new Promise((resolve, reject) => {
      pending.resolve = (body) => {
        pending.settled = true
        resolve(body)
      }
      pending.reject = (error) => {
        pending.settled = true
        reject(error)
      }
      onAbort = () => pending.reject(abortError())
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) {
        onAbort()
      }
    })
    // Notification and timeout handling begins before the first write.
    response.catch(() => undefined)
    this.pending = pending
    try {
      for (let offset = 0; offset < message.length; offset += 20) {
        const bytes = [
          ...message.subarray(offset, offset + 20),
        ]
        const options = {
          type: new this.transport.dbus.Variant('s', 'command'),
        }
        await this.transport.call(this.txPath, characteristicInterface, 'WriteValue', 'aya{sv}', [bytes, options], { signal })
        // Provisioning firmware needs time to consume each unacknowledged
        // 20-byte write, including the final chunk of the message.
        await delay(60, undefined, { signal })
      }
      return await response
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (!pending.settled) {
        pending.reject(new Error('Bluetooth provisioning exchange ended.'))
      }
      this.pending = undefined
    }
  }

  async close() {
    if (this.closePromise) {
      return this.closePromise
    }
    this.closed = true
    this.controller.abort()
    this.closePromise = (async () => {
      await this.exchangePromise?.catch(() => undefined)
      this.transport.bus?.off('message', this.onMessage)
      this.received = Buffer.alloc(0)
      this.framePending = undefined
      if (this.notifyRequested) {
        await this.transport.call(this.rxPath, characteristicInterface, 'StopNotify', '', [], { timeoutMs: 2000 }).catch(() => undefined)
      }
      if (this.matchInstalled) {
        await this.transport.removeMatch(this.matchRule)
      }
      await this.transport.call(this.devicePath, deviceInterface, 'Disconnect', '', [], { timeoutMs: 3000 }).catch(() => undefined)
      if (this.transport.connection === this) {
        this.transport.connection = undefined
      }
    })()
    return this.closePromise
  }
}
