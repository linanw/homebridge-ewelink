import { expect, it } from 'vitest'

import { accessoryName } from '../lib/homebridge-ui/device-names.js'

it('uses the physical provider name without losing explicit channel and RF names', () => {
  const device = {
    name: 'New name',
    tags: {
      ck_channel_name: ['Kitchen'],
    },
  }
  expect(accessoryName(device, { switchNumber: 'X' })).toBe('New name')
  expect(accessoryName(device, { switchNumber: '0' })).toBe('New name')
  expect(accessoryName(device, { switchNumber: '1' })).toBe('Kitchen')
  expect(accessoryName(device, { switchNumber: '2' })).toBe('New name SW2')
  expect(accessoryName(device, { switchNumber: '1', subType: 'sensor', name: 'RF remote' })).toBe('RF remote')
})
