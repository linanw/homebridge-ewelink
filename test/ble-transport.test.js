import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'

import dbus from '@particle/dbus-next'
import { describe, expect, it, vi } from 'vitest'

import { BlueZBleTransport } from '../lib/homebridge-ui/ble-transport.js'

const adapterPath = '/org/bluez/hci0'
const selectedPath = `${adapterPath}/dev_AA_BB_CC_DD_EE_FF`
const cachedPath = `${adapterPath}/dev_11_22_33_44_55_66`
const unrelatedPath = `${adapterPath}/dev_22_33_44_55_66_77`
const unobservedPath = `${adapterPath}/dev_33_44_55_66_77_88`
const owner = ':1.42'
const device = 'org.bluez.Device1'
const properties = 'org.freedesktop.DBus.Properties'
const objectManager = 'org.freedesktop.DBus.ObjectManager'
const service = 'org.bluez.GattService1'
const characteristic = 'org.bluez.GattCharacteristic1'
const selectedService = `${selectedPath}/service0001`
const selectedTx = `${selectedService}/char0002`
const selectedRx = `${selectedService}/char0003`

function variant(signature, value) {
  return new dbus.Variant(signature, value)
}

function deviceProps(name, address) {
  return {
    Name: variant('s', name),
    Address: variant('s', address),
    Adapter: variant('o', adapterPath),
    RSSI: variant('n', -45),
    Connected: variant('b', false),
    ServicesResolved: variant('b', false),
  }
}

function responseFrame(command, payload) {
  const header = Buffer.alloc(4)
  header.writeUInt16LE(command, 0)
  header.writeUInt16LE(payload.length, 2)
  return Buffer.concat([header, payload])
}

function fixture({ malformedService = false, response = true, onStart, onWrite, alreadyConnected = false } = {}) {
  const objects = {
    [adapterPath]: {
      'org.bluez.Adapter1': {
        Powered: variant('b', true),
      },
    },
    [selectedPath]: {
      [device]: deviceProps('ck_10001abcde', 'AA:BB:CC:DD:EE:FF'),
    },
    [cachedPath]: {
      [device]: deviceProps('ck_1000123456', '11:22:33:44:55:66'),
    },
    [unrelatedPath]: {
      [device]: deviceProps('Headphones', '22:33:44:55:66:77'),
    },
    [unobservedPath]: {
      [device]: deviceProps('ck_1000199999', '33:44:55:66:77:88'),
    },
  }
  const bus = new EventEmitter()
  bus.name = ':1.99'
  bus.disconnect = vi.fn()
  const writes = []
  const writeTimes = []
  const changed = (path, iface, changes, sender = owner) => bus.emit('message', {
    type: dbus.MessageType.SIGNAL,
    sender,
    path,
    interface: properties,
    member: 'PropertiesChanged',
    body: [iface, changes],
  })
  const notify = chunk => changed(selectedRx, characteristic, {
    Value: variant('ay', chunk),
  })
  bus.call = vi.fn(async (message) => {
    const reply = body => ({ body })
    switch (message.member) {
      case 'GetNameOwner': return reply([owner])
      case 'GetManagedObjects': return reply([objects])
      case 'AddMatch':
      case 'RemoveMatch':
      case 'SetDiscoveryFilter':
      case 'StopDiscovery':
      case 'StartNotify':
      case 'StopNotify':
        return reply([])
      case 'StartDiscovery': {
        changed(selectedPath, device, {
          RSSI: variant('n', -45),
        })
        changed(unrelatedPath, device, {
          RSSI: variant('n', -45),
        })
        // A cached device changing connection state is not an advertisement.
        changed(cachedPath, device, {
          Connected: variant('b', true),
        })
        changed(unobservedPath, device, {
          RSSI: variant('n', -45),
        }, ':1.12')
        bus.emit('message', {
          type: dbus.MessageType.SIGNAL,
          sender: owner,
          path: '/',
          interface: objectManager,
          member: 'InterfacesAdded',
          body: [
            unobservedPath,
            {
              [device]: {
                Name: variant('s', 'ck_1000199999'),
              },
            },
          ],
        })
        onStart?.()
        return reply([])
      }
      case 'Connect': {
        expect(message.path).toBe(selectedPath)
        if (alreadyConnected) {
          throw new dbus.DBusError('org.bluez.Error.AlreadyConnected', 'Already connected')
        }
        objects[selectedPath][device].Connected = variant('b', true)
        objects[selectedPath][device].ServicesResolved = variant('b', true)
        objects[selectedService] = {
          [service]: {
            Device: variant('o', selectedPath),
            UUID: variant('s', '6e400001-b5a3-f393-e0a9-e50e24dc4185'),
          },
        }
        objects[selectedTx] = {
          [characteristic]: {
            Service: variant('o', selectedService),
            UUID: variant('s', '0000bbb0-0000-1000-8000-00805f9b34fb'),
            Flags: variant('as', ['write-without-response']),
          },
        }
        objects[selectedRx] = {
          [characteristic]: {
            Service: variant('o', malformedService
              ? `${selectedPath}/service0009`
              : selectedService),
            UUID: variant('s', '0000bbb1-0000-1000-8000-00805f9b34fb'),
            Flags: variant('as', ['notify']),
          },
        }
        return reply([])
      }
      case 'WriteValue': {
        const [bytes, options] = message.body
        expect(message.path).toBe(selectedTx)
        expect(options.type.value).toBe('command')
        expect(bytes.length).toBeLessThanOrEqual(20)
        writes.push(Buffer.from(bytes))
        writeTimes.push(performance.now())
        onWrite?.(Buffer.from(bytes), notify)
        const packet = Buffer.concat(writes)
        if (response && packet.length >= 4 + packet.readUInt16LE(2)) {
          const notify = Buffer.concat([
            responseFrame(999, Buffer.from('unrelated frame')),
            responseFrame(0x1235, Buffer.from('verified reply')),
          ])
          // Notification boundaries do not correspond to protocol frames.
          const notifyChunks = [
            notify.subarray(0, 2),
            notify.subarray(2, 20),
            notify.subarray(20),
          ]
          for (const chunk of notifyChunks) {
            changed(selectedRx, characteristic, {
              Value: variant('ay', chunk),
            })
          }
        }
        return reply([])
      }
      case 'Disconnect': {
        objects[selectedPath][device].Connected = variant('b', false)
        return reply([])
      }
      default: throw new Error(`Unexpected test method ${message.member}`)
    }
  })
  const transport = new BlueZBleTransport({
    dbus: {
      ...dbus,
      systemBus: () => bus,
    },
  })
  const calls = member => bus.call.mock.calls.filter(([message]) => message.member === member).map(([message]) => message)
  return {
    transport,
    writes,
    writeTimes,
    calls,
    bus,
    notify,
  }
}

describe('blueZ BLE provisioning transport', () => {
  it('returns only matching devices freshly advertising during this LE scan', async () => {
    const { transport, calls } = fixture()
    try {
      expect(await transport.scan({ durationMs: 250 })).toEqual([
        {
          id: '10001abcde',
          address: 'AA:BB:CC:DD:EE:FF',
          name: 'ck_10001abcde',
          rssi: -45,
        },
      ])
      expect(calls('SetDiscoveryFilter')[0].body[0].Transport.value).toBe('le')
      expect(calls('SetDiscoveryFilter')[0].body[0].Pattern.value).toBe('ck_')
      expect(calls('StopDiscovery')).toHaveLength(1)
      expect(calls('RemoveMatch')).toHaveLength(2)
      await expect(transport.connect({ id: '1000123456', address: '11:22:33:44:55:66' })).rejects.toThrow('current scan')
      await expect(transport.connect({ id: '1000100000', address: 'AA:BB:CC:DD:EE:FF' })).rejects.toThrow('current scan')
      expect(calls('Connect')).toHaveLength(0)
    } finally {
      await transport.close()
    }
  })

  it('rejects unrelated GATT services and releases the selected connection', async () => {
    const { transport, calls } = fixture({ malformedService: true })
    try {
      const [selected] = await transport.scan({ durationMs: 250 })
      await expect(transport.connect(selected)).rejects.toThrow('expected eWeLink BLE characteristics')
      expect(calls('StartNotify')).toHaveLength(0)
      expect(calls('Disconnect')).toHaveLength(1)
    } finally {
      await transport.close()
    }
  })

  it('frames little-endian writes in <=20-byte chunks and reconstructs only the matching fragmented response', async () => {
    const { transport, writes, writeTimes, calls, bus } = fixture()
    try {
      const [selected] = await transport.scan({ durationMs: 250 })
      const connection = await transport.connect(selected)
      const payload = Buffer.alloc(45, 7)
      const reply = await connection.exchange(0x1234, payload, { responseCmd: 0x1235 })
      expect(reply.toString()).toBe('verified reply')
      expect(writes.map(chunk => chunk.length)).toEqual([20, 20, 9])
      expect(writeTimes[1] - writeTimes[0]).toBeGreaterThanOrEqual(55)
      expect(writeTimes[2] - writeTimes[1]).toBeGreaterThanOrEqual(55)
      expect(performance.now() - writeTimes[2]).toBeGreaterThanOrEqual(55)
      expect(Buffer.concat(writes)).toEqual(responseFrame(0x1234, payload))
      expect(calls('Connect')[0].path).toBe(selectedPath)
      expect(calls('StartNotify')[0].path).toBe(selectedRx)
      await connection.close()
      expect(calls('StopNotify')).toHaveLength(1)
      expect(calls('Disconnect')).toHaveLength(1)
      expect(bus.listenerCount('message')).toBe(0)
    } finally {
      await transport.close()
    }
    expect(bus.disconnect).toHaveBeenCalledOnce()
  })

  it('retains trailing notification fragments between commands without accepting stale or unsolicited replies', async () => {
    const staleResponse = responseFrame(4, Buffer.from('stale response'))
    const unsolicited = responseFrame(99, Buffer.from('unsolicited'))
    const { transport, notify } = fixture({
      response: false,
      onWrite(bytes, notify) {
        if (bytes.readUInt16LE(0) === 1) {
          notify(Buffer.concat([
            responseFrame(2, Buffer.from('first reply')),
            unsolicited,
            staleResponse.subarray(0, 3),
          ]))
        } else {
          notify(Buffer.concat([
            staleResponse.subarray(5),
            responseFrame(4, Buffer.from('second reply')),
          ]))
        }
      },
    })
    try {
      const [selected] = await transport.scan({ durationMs: 250 })
      const connection = await transport.connect(selected)
      expect((await connection.exchange(1, Buffer.alloc(0), { responseCmd: 2 })).toString()).toBe('first reply')
      // The unsolicited frame continues outside the first exchange, then its
      // final fragment shares a notification with the actual second response.
      notify(staleResponse.subarray(3, 5))
      expect((await connection.exchange(3, Buffer.alloc(0), { responseCmd: 4 })).toString()).toBe('second reply')
    } finally {
      await transport.close()
    }
  })

  it('does not disconnect an existing connection when BlueZ reports a simultaneous connect', async () => {
    const { transport, calls } = fixture({ alreadyConnected: true })
    try {
      const [selected] = await transport.scan({ durationMs: 250 })
      await expect(transport.connect(selected)).rejects.toThrow('already has an active connection')
      expect(calls('Disconnect')).toHaveLength(0)
    } finally {
      await transport.close()
    }
  })

  it('cleans up its discovery session on cancellation', async () => {
    const controller = new AbortController()
    const { transport, calls } = fixture({
      onStart: () => controller.abort(),
    })
    try {
      await expect(transport.scan({ durationMs: 8000, signal: controller.signal })).rejects.toThrow('cancelled')
      expect(calls('StopDiscovery')).toHaveLength(1)
      expect(calls('RemoveMatch')).toHaveLength(2)
    } finally {
      await transport.close()
    }
  })

  it('rejects a timed-out exchange and never replays a command on the same connection', async () => {
    const { transport, writes, calls } = fixture({ response: false })
    try {
      const [selected] = await transport.scan({ durationMs: 250 })
      const connection = await transport.connect(selected)
      await expect(connection.exchange(0x1234, Buffer.alloc(0), { responseCmd: 0x1235, timeoutMs: 20 })).rejects.toThrow('timed out')
      await expect(connection.exchange(0x1234, Buffer.alloc(0))).rejects.toThrow('unavailable')
      expect(writes).toHaveLength(1)
      await connection.close()
      expect(calls('StopNotify')).toHaveLength(1)
      expect(calls('Disconnect')).toHaveLength(1)
    } finally {
      await transport.close()
    }
  })
})
