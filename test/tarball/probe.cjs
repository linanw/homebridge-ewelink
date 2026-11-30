// Companion plugin reads the running Homebridge Matter server. The cache gives
// endpoint UUIDs, but its saved cluster state can predate the current process.
const fs = require('node:fs')
const path = require('node:path')
const process = require('node:process')
const { setTimeout: delay } = require('node:timers/promises')

module.exports = api => api.on('didFinishLaunching', async () => {
  const storage = api.user.storagePath()
  const directory = path.join(storage, 'matter/F22031405268')
  const expectedSwitch = process.env.EWELINK_TEST_SWITCH === 'on'
  for (let attempt = 0; attempt < 240; attempt++) {
    await delay(150)
    try {
      const rows = JSON.parse(fs.readFileSync(path.join(directory, 'accessories.json')))
      if (rows.length !== 7) {
        continue
      }
      const summary = {}
      for (const { uuid, clusters, plugin, deviceType } of rows) {
        if (plugin !== '@linanw/homebridge-ewelink') {
          throw new Error('Unexpected plugin')
        }
        const basic = await api.matter.getAccessoryState(uuid, 'bridgedDeviceBasicInformation')
        if (!basic?.uniqueId) {
          throw new Error('Missing live identity')
        }
        const record = { uniqueId: basic.uniqueId, reachable: basic.reachable, type: deviceType.name }
        if (clusters.matterDeskPluginMetadata) {
          const metadata = await api.matter.getAccessoryState(uuid, 'matterDeskPluginMetadata')
          if (!metadata?.state?.identity || metadata.state.writeMask !== 1 || !metadata.state.roomKey) {
            throw new Error('Missing live metadata')
          }
          record.identity = metadata.state.identity
          const inventory = JSON.parse(fs.readFileSync(path.join(storage, 'ewelink-homekit', record.identity, 'inventory.json')))
          if (inventory.rooms.length !== 2) {
            throw new Error('Provider room choices are missing')
          }
        }
        for (const [cluster, key] of [
          ['onOff', 'onOff'],
          ['switch', 'numberOfPositions'],
          ['powerSource', 'batPercentRemaining'],
          ['temperatureMeasurement', 'measuredValue'],
          ['relativeHumidityMeasurement', 'measuredValue'],
        ]) {
          if (clusters[cluster]) {
            record[cluster] = (await api.matter.getAccessoryState(uuid, cluster))?.[key]
          }
        }
        if (clusters.electricalPowerMeasurement) {
          const power = await api.matter.getAccessoryState(uuid, 'electricalPowerMeasurement')
          record.meter = [
            Number(power?.activePower),
            Number(power?.voltage),
            Number(power?.activeCurrent),
          ]
        }
        summary[uuid] = record
      }
      const values = Object.values(summary)
      if (values.filter(row => row.identity).length !== 5
        || !values.some(row => row.onOff === expectedSwitch && JSON.stringify(row.meter) === '[5500,230000,120]')
        || values.filter(row => row.type === 'GenericSwitch' && row.switch === 2).length !== 2
        || !values.some(row => row.powerSource === 150)
        || !values.some(row => row.temperatureMeasurement === 2150) || !values.some(row => row.relativeHumidityMeasurement === 4800)
        || values.filter(row => row.reachable === false).length !== 1) {
        if (attempt === 239) {
          process.stderr.write(`Fixture probe failed live state checks: ${JSON.stringify(values)}\n`)
        }
        continue
      }
      fs.writeFileSync(path.join(storage, 'live-qa.json'), JSON.stringify(summary))
      return
    } catch (error) {
      // The accessory cache and individual endpoints become ready independently.
      if (attempt === 239) {
        process.stderr.write(`Fixture endpoint probe failed: ${error.message}\n`)
      }
    }
  }
})
