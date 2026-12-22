export function providerName(device) {
  return typeof device?.name === 'string' && device.name.trim()
    ? device.name
    : undefined
}

// The parent device name and explicitly named switch channels are distinct
// vendor fields. Keep generated names consistent for both new and cached
// accessories, while retaining independently named RF sub-devices.
export function accessoryName(device, { switchNumber, subType, name }) {
  if (subType && typeof name === 'string' && name.trim()) {
    return name
  }
  const base = providerName(device)
  if (base && ['1', '2', '3', '4'].includes(switchNumber)) {
    return device.tags?.ck_channel_name?.[Number.parseInt(switchNumber, 10) - 1] || `${base} SW${switchNumber}`
  }
  return base
}
