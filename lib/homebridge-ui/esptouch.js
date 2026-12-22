import { Buffer } from 'node:buffer'
import { createSocket } from 'node:dgram'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

import { validateWifiCredentials } from './wifi-pairing-protocol.js'

const guideCode = [515, 514, 513, 512]
const interval = 8
const sendingTime = 45000
const listeningTime = 60000
const destinationPort = 7001
const responsePort = 18266

function privateIPv4(address) {
  if (!isIPv4(address)) {
    return false
  }
  const [first, second] = address.split('.').map(Number)
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)
}

function interfaceEntries() {
  return Object.entries(networkInterfaces()).flatMap(([name, interfaces]) => (interfaces || [])
    .filter(entry => !entry.internal && privateIPv4(entry.address) && isIPv4(entry.netmask))
    .map(({ address, netmask }) => ({ name, address, netmask })))
}

export function listQuickPairingInterfaces() {
  return interfaceEntries().map(({ name, address }) => ({ name, address }))
}

function ipv4Number(address) {
  return address.split('.').reduce((result, part) => (result * 256) + Number(part), 0) >>> 0
}

export function isQuickPairingPeer(address, local) {
  if (!privateIPv4(address) || !privateIPv4(local?.address) || !isIPv4(local?.netmask) || address === local.address) {
    return false
  }
  const mask = ipv4Number(local.netmask)
  const network = (ipv4Number(local.address) & mask) >>> 0
  const end = (network | ~mask) >>> 0
  const destination = ipv4Number(address)
  return destination > network && destination < end
}

function wifiBytes(ssid, password, bssid) {
  validateWifiCredentials(ssid, password)
  if (typeof bssid !== 'string' || !/^(?:[\da-f]{12}|[\da-f]{2}(?::[\da-f]{2}){5}|[\da-f]{2}(?:-[\da-f]{2}){5})$/i.test(bssid)) {
    throw new Error('Enter the target access point BSSID (six hexadecimal MAC octets).')
  }
  const mac = Buffer.from(bssid.replace(/[:-]/g, ''), 'hex')
  if (mac[0] & 1 || mac.every(byte => byte === 0)) {
    throw new Error('Enter a valid unicast access point BSSID.')
  }
  return {
    ssid: Buffer.from(ssid),
    password: Buffer.from(password),
    bssid: mac,
  }
}

// ESPTouch v1 wire protocol, as defined by Espressif's Android DataCode,
// DatumCode and CRC8 reference. The CRC is reflected CRC-8/MAXIM (0x8c).
function crc8(bytes) {
  let value = 0
  for (const byte of bytes) {
    value ^= byte
    for (let bit = 0; bit < 8; bit++) {
      value = (value >>> 1) ^ (value & 1
        ? 0x8C
        : 0)
    }
  }
  return value
}

function datumLengths(byte, index) {
  const crc = crc8([byte, index])
  return [
    40 + (crc & 0xF0) + (byte >>> 4),
    40 + 0x100 + index,
    40 + ((crc & 0xF) << 4) + (byte & 0xF),
  ]
}

export function encodeEspTouch({ ssid, password, bssid, localAddress }) {
  const data = wifiBytes(ssid, password, bssid)
  if (!privateIPv4(localAddress)) {
    throw new Error('Select a private IPv4 interface connected to the target network.')
  }
  const address = localAddress.split('.').map(Number)
  // The total length excludes the AP BSSID, which is inserted after the
  // indexed payload. The XOR covers the header and all payload bytes.
  const totalLength = 9 + data.password.length + data.ssid.length
  const bytes = [
    totalLength,
    data.password.length,
    crc8(data.ssid),
    crc8(data.bssid),
    0,
    ...address,
    ...data.password,
    ...data.ssid,
  ]
  bytes[4] = bytes.reduce((xor, byte) => xor ^ byte, 0)
  const datum = bytes.map((byte, index) => datumLengths(byte, index))
  for (const [index, byte] of data.bssid.entries()) {
    datum.splice(5 + (index * 4), 0, datumLengths(byte, totalLength + index))
  }
  return {
    guide: [...guideCode],
    datum,
    totalLength,
  }
}

// ESPTouch acknowledges with the total-length byte, the device's MAC and its
// IPv4 address. Only accept the actual sender on the selected interface subnet.
export function parseEspTouchResponse(message, sourceAddress, totalLength, local) {
  if (!Buffer.isBuffer(message) || message.length !== 11 || message[0] !== totalLength) {
    return undefined
  }
  const macBytes = message.subarray(1, 7)
  const address = [
    ...message.subarray(7),
  ].join('.')
  if ((macBytes[0] & 1) || macBytes.every(byte => byte === 0) || address !== sourceAddress || !isQuickPairingPeer(address, local)) {
    return undefined
  }
  return {
    address,
    mac: [...macBytes].map(byte => byte.toString(16).padStart(2, '0')).join(':'),
  }
}

export async function discoverQuickPairingDevice(input) {
  const local = interfaceEntries().find(entry => entry.address === input?.localAddress)
  if (!local) {
    throw new Error('Select a private IPv4 interface on the target network.')
  }
  const { guide, datum, totalLength } = encodeEspTouch(input)
  const receiver = createSocket('udp4')
  const sender = createSocket('udp4')

  return new Promise((resolve, reject) => {
    let complete = false
    let timer
    let group = 0

    function finish(error, result) {
      if (complete) {
        return
      }
      complete = true
      clearTimeout(timer)
      for (const socket of [receiver, sender]) {
        try {
          socket.close()
        } catch {
          // The other socket may not have been bound yet.
        }
      }
      if (error) {
        reject(error)
      } else {
        resolve(result)
      }
    }

    async function send(lengths) {
      // Use one of the 100 ESPTouch multicast groups per guide or datum group.
      group = (group % 100) + 1
      const destination = `234.${group}.${group}.${group}`
      for (const length of lengths) {
        if (complete) {
          return
        }
        await new Promise((done, failed) => {
          sender.send(Buffer.alloc(length), destinationPort, destination, error => error
            ? failed(error)
            : done())
        })
        await delay(interval)
      }
    }

    async function transmit() {
      const deadline = Date.now() + sendingTime
      let index = 0
      while (Date.now() < deadline) {
        if (complete) {
          return
        }
        const guideUntil = Math.min(Date.now() + 2000, deadline)
        while (Date.now() < guideUntil) {
          if (complete) {
            return
          }
          await send(guide)
        }
        const datumUntil = Math.min(guideUntil + 4000, deadline)
        while (Date.now() < datumUntil) {
          if (complete) {
            return
          }
          await send(datum[index])
          index = (index + 1) % datum.length
        }
      }
    }

    const transportError = () => finish(new Error('Quick pairing could not use the selected network interface or UDP ports.'))
    receiver.on('error', transportError)
    sender.on('error', transportError)
    receiver.on('message', (message, { address }) => {
      const device = parseEspTouchResponse(message, address, totalLength, local)
      if (device) {
        finish(null, { ...device, local })
      }
    })
    timer = setTimeout(() => finish(new Error('No ESPTouch device responded. Confirm its quick pairing mode and that the router forwards the provisioning traffic to the target 2.4 GHz Wi-Fi.')), listeningTime)
    receiver.bind(responsePort, '0.0.0.0', () => {
      if (complete) {
        return
      }
      sender.bind(0, local.address, () => {
        if (complete) {
          return
        }
        try {
          sender.setMulticastInterface(local.address)
          sender.setMulticastTTL(1)
          sender.setMulticastLoopback(false)
          void transmit().catch(transportError)
        } catch {
          transportError()
        }
      })
    })
  })
}
