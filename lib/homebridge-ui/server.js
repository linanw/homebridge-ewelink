import { readFile } from 'node:fs/promises'

import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils'

import platformConsts from '../utils/constants.js'
import { readDeviceDirectory } from './device-directory.js'
import { listManagementInstances, managementRequest } from './management-transport.js'

// Which config array each device category belongs in. The platform merges
// every array into one lookup by device id, so this only decides which set of
// options the schema editor shows next to the entry; anything not listed sits
// safely in singleDevices.
const categoryToArray = {
  switchMulti: 'multiDevices',
  switchMultiPower: 'multiDevices',
  panel: 'multiDevices',
  lightDimmer: 'lightDevices',
  lightRGB: 'lightDevices',
  lightCCT: 'lightDevices',
  lightRGBCCT: 'lightDevices',
  zbLightDimmer: 'lightDevices',
  zbLightCCT: 'lightDevices',
  zbLightRGBCCT: 'lightDevices',
  sensorAmbient: 'thDevices',
  thermostat: 'thDevices',
  fan: 'fanDevices',
  fanGear: 'fanDevices',
  rfBridge: 'rfDevices',
  sensorContact: 'sensorDevices',
  sensorTempHumi: 'sensorDevices',
  sensorAirQuality: 'sensorDevices',
  zbSensorAmbient: 'sensorDevices',
  zbSensorMotion: 'sensorDevices',
  zbSensorOccupancy: 'sensorDevices',
  zbSensorContact: 'sensorDevices',
  zbSensorWater: 'sensorDevices',
  zbSensorSmoke: 'sensorDevices',
  zbSiren: 'switchDevices',
}

class PluginUiServer extends HomebridgePluginUiServer {
  constructor() {
    super()

    // Used by the My Devices tab to know which config array a device belongs
    // in, built from the same uiid lists the plugin itself uses
    this.onRequest('/getUiidMap', () => {
      const uiidToArray = {}
      Object.entries(categoryToArray).forEach(([category, arrayKey]) => {
        (platformConsts.devices[category] || []).forEach((uiid) => {
          uiidToArray[uiid] = arrayKey
        })
      })
      return uiidToArray
    })

    this.onRequest('/getCachedAccessories', async () => (await readDeviceDirectory(this.homebridgeStoragePath)).accessories)
    this.onRequest('/getDeviceDirectory', configured => readDeviceDirectory(this.homebridgeStoragePath, configured))
    this.onRequest('/getManagementInstances', () => listManagementInstances(this.homebridgeStoragePath))
    this.onRequest('/getWifiPairingHelper', async () => ({
      filename: 'ewelink-wifi-pairing.mjs',
      script: await readFile(new URL('./wifi-pairing-protocol.js', import.meta.url), 'utf8'),
    }))
    for (const route of [
      '/getPairingOptions',
      '/detectQuickWifi',
      '/pairQuickWifi',
      '/detectCompatibleWifi',
      '/pairCompatibleWifi',
      '/getCompatibleWifiStatus',
      '/registerWifiFromHelper',
      '/scanBleDevices',
      '/pairBleDevice',
      '/getBlePairingStatus',
      '/getZigbeeGateways',
      '/startZigbeePairing',
      '/authorizeZigbeePairing',
      '/getZigbeePairingStatus',
      '/cancelZigbeePairing',
      '/getManageableDevices',
      '/setDeviceMetadata',
      '/checkDeviceFirmware',
      '/upgradeDeviceFirmware',
      '/getFirmwareStatus',
      '/addDevice',
    ]) {
      this.onRequest(route, payload => managementRequest(this.homebridgeStoragePath, route, payload))
    }
    this.ready()
  }
}

(() => new PluginUiServer())()
