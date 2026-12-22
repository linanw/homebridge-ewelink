import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import process from 'node:process'

import { startBleRadioProxy } from './ble-radio-proxy.js'

async function readToken() {
  if (!process.env.EWELINK_BLE_RADIO_TOKEN_FILE) {
    return process.env.EWELINK_BLE_RADIO_TOKEN
  }
  const file = await open(process.env.EWELINK_BLE_RADIO_TOKEN_FILE, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid() || stat.size > 256) {
      throw new Error('Invalid Bluetooth radio token file.')
    }
    return (await file.readFile('utf8')).trim()
  } finally {
    await file.close()
  }
}

async function main() {
  const proxy = await startBleRadioProxy({
    token: await readToken(),
    port: Number(process.env.EWELINK_BLE_RADIO_PORT || '0'),
  })
  process.stdout.write(`Bluetooth radio helper listening on 127.0.0.1:${proxy.port}\n`)
  process.once('SIGINT', () => void proxy.close())
  process.once('SIGTERM', () => void proxy.close())
}

main().catch(() => {
  console.error('Could not start the Bluetooth radio helper. Check the port and token configuration.')
  process.exitCode = 1
})
