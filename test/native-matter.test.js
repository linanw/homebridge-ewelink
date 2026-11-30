import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

import { EwelinkMatter, mappings } from '../lib/matter.js'

function fixture() {
  const definitions = new Proxy({}, {
    get: (_, key) => ({ UUID: key }),
  })
  const types = new Proxy({}, {
    get: (_, key) => key,
  })
  const platform = {
    api: {
      hap: { Characteristic: definitions, Service: definitions },
      matter: {
        deviceTypes: types,
        uuid: {
          generate: name => name,
        },
        switch: {
          emitGesture: vi.fn(),
        },
      },
    },
    eveChar: {
      uuids: { currentConsumption: 'watts', voltage: 'volts', electricCurrent: 'amps' },
    },
  }
  const hap = {
    UUID: 'permanent',
    context: { reachableWAN: true },
    services: [],
    getService: ({ UUID }) => hap.services.find(service => service.UUID === UUID),
  }
  const service = (name, props) => {
    const result = Object.assign(new EventEmitter(), {
      UUID: name,
      characteristics: Object.entries(props).map(([UUID, value]) => ({
        UUID,
        value,
        handleSetRequest: vi.fn(),
      })),
    })
    hap.services.push(result)
    return result
  }
  return { hap, platform, service }
}

describe('native Matter projection', () => {
  it('uses the upstream relay command path and reports provider metering in Matter units', async () => {
    const { hap, platform, service } = fixture()
    const outlet = service('Switch', {
      On: true,
      watts: 5.5,
      amps: 0.12,
      volts: 230.34,
    })
    const [relay] = mappings(platform, hap, {
      params: { power: 5.5, current: 0.12, voltage: 230.34 },
    })
    expect(relay.type).toBe('OnOffOutlet')
    expect(relay.snapshot()).toMatchObject({
      onOff: { onOff: true },
      electricalPowerMeasurement: { activePower: 5500, activeCurrent: 120, voltage: 230340 },
    })
    const writer = outlet.characteristics[0].handleSetRequest
    await relay.handlers.onOff.toggle()
    expect(writer).toHaveBeenCalledExactlyOnceWith(false)
    hap.context.reachableWAN = false
    expect(relay.snapshot().bridgedDeviceBasicInformation.reachable).toBe(false)
    expect(() => relay.handlers.onOff.on()).toThrow(/offline/)
    expect(writer).toHaveBeenCalledTimes(1)
  })

  it('exposes calibrated sensor values and one primary battery, preserving an unknown measurement', () => {
    const { hap, platform, service } = fixture()
    const humidity = service('HumiditySensor', { CurrentRelativeHumidity: 0 })
    service('TemperatureSensor', { CurrentTemperature: 21.5 })
    service('Battery', { BatteryLevel: 82, StatusLowBattery: 0 })
    const [temp, hum] = mappings(platform, hap, {
      params: { temperature: 2150, battery: 82 },
    })
    expect(temp.primary).toBe(true)
    expect(temp.snapshot().temperatureMeasurement.measuredValue).toBe(2150)
    expect(temp.snapshot().powerSource.batPercentRemaining).toBe(164)
    expect(hum.primary).toBe(false)
    expect(hum.snapshot().powerSource).toBeUndefined()
    expect(hum.snapshot().relativeHumidityMeasurement.measuredValue).toBeNull()
    hum.observe(humidity.characteristics[0])
    expect(hum.snapshot().relativeHumidityMeasurement.measuredValue).toBe(0)
  })

  it('forwards each live button gesture in sequence and never replays the cached press', async () => {
    const { hap, platform, service } = fixture()
    service('Switch', { On: false })
    const button = service('StatelessProgrammableSwitch', { ProgrammableSwitchEvent: 2 })
    const bridge = new EwelinkMatter(platform)
    bridge.register = async (endpoint) => {
      endpoint.ready = true
    }
    const device = { params: {} }
    await Promise.all(bridge.addServices(hap, device))
    const endpoint = [
      ...bridge.endpoints.values(),
    ].find(e => e.mapping.event)
    expect(endpoint.identity).toBeUndefined()
    expect(platform.api.matter.switch.emitGesture).not.toHaveBeenCalled()
    for (const value of [0, 0, 1, 2]) {
      button.emit('characteristic-change', { characteristic: button.characteristics[0], newValue: value })
    }
    await endpoint.pending
    expect(platform.api.matter.switch.emitGesture.mock.calls.map(call => call[1])).toEqual([
      'singlePress',
      'singlePress',
      'doublePress',
      'longPress',
    ])
    bridge.stop()
    expect(button.listenerCount('characteristic-change')).toBe(0)
  })

  it('writes absolute and stepped brightness through the dimmable HAP service', async () => {
    const { hap, platform, service } = fixture()
    const light = service('Lightbulb', { On: false, Brightness: 50 })
    const [mapped] = mappings(platform, hap, {})
    expect(mapped.type).toBe('DimmableLight')
    expect(mapped.snapshot().levelControl.currentLevel).toBe(127)
    await mapped.handlers.levelControl.moveToLevelWithOnOff({ level: 254 })
    expect(light.characteristics[0].handleSetRequest).toHaveBeenCalledWith(true)
    expect(light.characteristics[1].handleSetRequest).toHaveBeenCalledWith(100)
    await mapped.handlers.levelControl.step({ stepMode: 1, stepSize: 127 })
    expect(light.characteristics[1].handleSetRequest).toHaveBeenCalledWith(0)
    await expect(mapped.handlers.levelControl.moveToLevel({ level: 255 })).rejects.toThrow(/level/)
  })

  it('retains cached endpoints when the account returns an incomplete device list', async () => {
    const { platform } = fixture()
    const api = platform.api.matter
    api.getAccessoryState = vi.fn().mockResolvedValue({ reachable: true })
    api.updateAccessoryState = vi.fn()
    api.unregisterPlatformAccessories = vi.fn()
    const bridge = new EwelinkMatter(platform)
    bridge.restore({
      UUID: 'restored',
      context: { eweDeviceId: 'undiscovered' },
    })
    await bridge.discover(new Map(), new Map(), new Set(), false)
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
    expect(api.updateAccessoryState).toHaveBeenCalledWith('restored', 'bridgedDeviceBasicInformation', { reachable: false })
  })
})
