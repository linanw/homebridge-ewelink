# Homebridge eWeLink with Matter

This public fork of `@homebridge-plugins/homebridge-ewelink` 12.20.3 adds native Matter endpoints and a MatterDesk metadata editor to the existing eWeLink Homebridge platform. The original plugin is by bwp91 and the Homebridge Plugins maintainers. Their MIT license, credits and device integrations are included. [Upstream project](https://github.com/homebridge-plugins/homebridge-ewelink) · [Fork on npm](https://www.npmjs.com/package/@linanw/homebridge-ewelink)

## Install or migrate

Use Homebridge 2.4 or newer with Matter enabled on the bridge hosting eWeLink. Homebridge 1.x and bridges with Matter disabled can continue to use HomeKit.

1. Back up Homebridge, including configuration, cached accessories and persistent storage. Keep the `eWeLink` platform entry, child bridge username and PIN, existing ports, and storage directory.
2. With the service stopped, replace the old plugin in the same installation prefix. For an npm-managed prefix, run the following commands from that directory. Substitute `homebridge-ewelink` for the old package name if migrating an older unscoped installation.

   ```sh
   npm uninstall @homebridge-plugins/homebridge-ewelink
   npm install @linanw/homebridge-ewelink@beta
   ```

3. In Homebridge UI, enable Matter on the eWeLink child bridge, use an available Matter port and retain HomeKit on that bridge. Start Homebridge. Devices are discovered using the plugin's existing eWeLink credentials or LAN cache.
4. In MatterDesk, open the commissioning page and use the pairing code shown by that child bridge. A bridge already joined to this MatterDesk fabric can reuse its pairing. HomeKit continues under the original child identity. To roll back, stop Homebridge and swap the package back to its previous exact version in the same prefix.

## Device identifiers and network addresses

Open **Homebridge → Plugins → eWeLink → Settings → 连接信息 (Connection information)**. The table lists each eWeLink device ID once, including devices with multiple channels. It combines configured device IDs with the plugin's cached accessories and eWeLink LAN records. The IP and MAC columns show known device addresses. A dash means the address is unavailable. Expand **高级配件配置** to select individual HomeKit accessories.

## Manage eWeLink devices

Open the plugin settings, which now default to **设备管理 (Manage devices)** for configured accounts. Search by name or device ID, filter by connection state, select a device, and edit its name, room or firmware settings. A single running account loads automatically. Use **刷新设备** to reload the inventory. The account inventory includes device names, homes, rooms, online status, and reported firmware versions. Refresh imports newly discovered supported devices into Homebridge and existing Matter bridges. Devices excluded by the plugin configuration remain excluded; if initialization fails, restart the bridge after resolving the configuration issue.

Open **添加设备 (Add device)** and follow the instructions for the selected pairing method. Additional registration methods are under the expandable advanced options.

- **Bluetooth-assisted Wi-Fi (beta).** Select Bluetooth, scan for a nearby device, choose the target, and enter the 2.4 GHz Wi-Fi settings, name, home, and room. This profile supports the eWeLink WHDZ04 plug (LN-882-MPS, UIID 182). Homebridge performs Bluetooth provisioning using an enabled Linux BlueZ adapter accessible to its process over the system D-Bus. For container deployments the host must expose its Bluetooth service and grant the process access. A Bluetooth-capable Linux companion can also provide the radio through an authenticated loopback connection over an SSH tunnel. The phone only needs access to the Homebridge web interface.
- **Wi-Fi Quick Pairing.** Put the target device in Quick Pairing mode. Enter the 2.4 GHz SSID, password, and router BSSID, and select the Homebridge network interface. The plugin sends the ESPTouch v1 provisioning sequence, reads the detected device's factory identity, registers it to your account, and configures the regional cloud dispatch. The router needs to forward pairing multicast onto the 2.4 GHz network. Use a trusted network and put just one target device into pairing mode.
- **Wi-Fi Compatible Mode.** Use a separate Wi-Fi adapter connected to the device's temporary ITEAD hotspot while Homebridge retains its regular network connection. The plugin detects the device, registers it, sends the router credentials, and checks online status. If the Homebridge host cannot join the hotspot, download the standalone Node.js pairing helper from the settings page. Use `node ewelink-wifi-pairing.mjs inspect` on a nearby computer, register the resulting device information in Homebridge, and use `node ewelink-wifi-pairing.mjs provision` to finish on the same hotspot. The helper requires Node.js 22 or newer.
- **Zigbee.** An account-owned NSPanel Pro with a verified local API can open its Zigbee pairing window directly after authorization on the panel. ZBBridge-U, Bridge Max (Bridge-M), Bridge Max Turbo (Bridge-MT) with their supported local portals, and NSPanel Pro with portal firmware can pair through their own local web interface. The plugin checks the account for new child devices belonging to that gateway and imports them.
- **Other registration.** Enter a supported GSM device's QR ID or register an already provisioned Wi-Fi device with its device ID, chip ID, and digest.

- **Name and room.** Select an owned device, edit the name or choose a room in its current eWeLink home, and save. The plugin reads back each requested field. Verified device names synchronize to the Homebridge accessory cache and network table, and external provider changes are reconciled periodically. Explicit vendor channel names remain attached to their own channels. Changes are reflected in the MatterDesk source metadata. Use MatterDesk's sync editor for HomeKit-authorized name and room changes.
- **Firmware.** Check for a vendor-provided firmware update, review the reported target version and confirm the upgrade while the device is online. Keep the device powered until the status confirms the new firmware version. If the bridge restarts during an update, check the firmware again after reconnection.

The Bluetooth beta currently covers the WHDZ04 Bluetooth-assisted Wi-Fi profile. Bluetooth-only devices and older stock ZBBridge/ZBBridge-P child enrollment require additional protocol support. The device picker reports the supported routes for detected gateways.

Use **插件设置 (Plugin settings)** to edit the Homebridge configuration, including account and accessory options. Device management and pairing use the authenticated session of the running plugin. It requires saved cloud credentials and a running bridge. Firmware upgrades also require an active cloud WebSocket. Shared devices are displayed with read-only management controls. The existing cached device ID and network table remains available without a cloud query.

[Official eWeLink device management API](https://github.com/CoolKit-Technologies/eWeLink-API/blob/main/en/APICenterV2.md) · [CoLink pairing protocol](https://github.com/CoolKit-Technologies/DevDocs/tree/master/CoLink/doc) · [NSPanel Pro local API](https://help.sonoff.tech/docs/NSPanel-Pro-API) · [ZBBridge-U local web pairing](https://sonoff.tech/blogs/news/a-bridge-that-works-without-an-app-meet-the-local-web-of-zbbridge-u)

### Bluetooth radio companion

When the Homebridge host has no Bluetooth adapter, run the helper from the installed plugin package on a Bluetooth-capable Linux computer. Choose a private random shared token (for example, a 32-byte hexadecimal token), store it in an owner-only file, and launch the helper using Node.js:

```sh
EWELINK_BLE_RADIO_PORT=24179 EWELINK_BLE_RADIO_TOKEN_FILE=/path/to/private/token \
  node /path/to/homebridge-ewelink/lib/homebridge-ui/ble-radio-helper.js
ssh -NT -o ExitOnForwardFailure=yes -R 127.0.0.1:24179:127.0.0.1:24179 user@homebridge-host
```

The helper listens only on the companion's loopback interface. The reverse SSH tunnel makes the radio available to Homebridge on its own host loopback interface. For a container, make that loopback endpoint accessible inside the Homebridge container (for example, a host-networked container). Store `{"port":24179,"token":"<matching private token>"}` in `ewelink-ble-radio.json` in the Homebridge storage directory with permissions `0600`, then restart the eWeLink child bridge. Keep the companion and tunnel running while using Bluetooth pairing.

## Matter devices

| eWeLink HomeKit service | Native Matter capabilities |
| --- | --- |
| Switch or outlet | On, off and toggle. Metered devices expose reported power, voltage, current or cumulative imported energy through the matching electrical measurement clusters. |
| Lightbulb | On/off and, where brightness is available, absolute and stepped dimming. |
| Temperature and humidity | Independent endpoints in hundredths of a degree Celsius and hundredths of a percent. |
| Motion, contact and water leak | PIR occupancy, closed-contact indication and leak detection. |
| Stateless programmable switch | Single, double and long press events. A physical relay with a separate button publishes both controls. |
| Battery service | Remaining percentage and low-battery indication on the primary endpoint. |

Reachability follows the upstream LAN and cloud connection state. A device can remain visible while offline and retain its last reading. Relays reject commands when both transports are offline. Extra HomeKit services such as fans, thermostats, window coverings, valves, garage doors, color control and Eve history are outside this beta's Matter feature set. The underlying HomeKit integrations remain available. [Upstream device list](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Supported-Devices)

## Names and rooms in MatterDesk

One primary endpoint per HomeKit accessory publishes an editable metadata record. Multi-service accessories have additional sensor or button endpoints. Stable endpoint identities derive from HomeKit accessory and service UUIDs and survive a rename or a restart. eWeLink home and room IDs identify destinations even when two rooms share a display name.

On an owned, authenticated physical device, the plugin writes the requested name or selected room to eWeLink, then reads the device back to verify each requested field. Shared devices, LAN-only sessions and virtual channels have limited source permissions. The editor reports vendor and Apple outcomes separately. Apple verification requires the MatterDesk iOS companion to bind the actual HomeKit accessory and map the available rooms in the chosen Apple home. [MatterDesk plugin protocol](https://github.com/linanw/MatterDesk/blob/main/docs/PLUGIN_DEVELOPMENT.md)

The Homebridge plugin writes a private journal under `<Homebridge storage>/ewelink-metadata`. Mount only `<Homebridge storage>/ewelink-homekit` read/write into the MatterDesk exchange worker under the `ewelink` scope. Before startup, create this exchange directory with mode 0700 and the actual worker UID/GID as owner so that the root-run plugin can preserve worker access on the request and receipt files. Confirm bindings on the iOS device running the companion.

### Plugin Information

- This plugin allows you to view and control your eWeLink devices within HomeKit. The plugin:
  - requires your eWeLink credentials to download a device list
  - attempts to control your supported devices locally, reverting to cloud control if necessary
  - listens for real-time device updates when controlled externally
  - supports removing your eWeLink credentials from the configuration in certain situations, see [wiki](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Connection-Methods#lan-mode-without-ewelink-credentials)

### Prerequisites

- To use this plugin, you will need to already have:
  - [Node](https://nodejs.org): latest version of `v22`, `v24` or `v26` - any other major version is not supported.
  - [Homebridge](https://homebridge.io): `v1.6` or above - refer to link for more information and installation instructions.

### Setup

- [Installation](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Installation)
- [Configuration](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Configuration)
- [Beta Version](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Beta-Version)
- [Node Version](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Node-Version)

### Features

- [Supported Devices](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Supported-Devices)
- [Accessory Simulations](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Accessory-Simulations)
- [Connection Methods](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Connection-Methods)
- [Internal API](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Internal-API)

### Help/About

- [Common Errors](https://github.com/homebridge-plugins/homebridge-ewelink/wiki/Common-Errors)
- [Support Request](https://github.com/linanw/homebridge-ewelink/issues)
- [Changelog](https://github.com/homebridge-plugins/homebridge-ewelink/blob/latest/CHANGELOG.md)
- [About Me](https://github.com/sponsors/bwp91)

### Credits

- To the original plugin maintainer: [@gbro115](https://github.com/gbro115).
- To successive contributors: [@MrTomAsh](https://github.com/MrTomAsh) and [@howanghk](https://github.com/howanghk) for [homebridge-ewelink-max](https://github.com/howanghk/homebridge-ewelink).
- To the creators/contributors of [Homebridge](https://homebridge.io) who make this plugin possible.
- To the creators/contributors of [Fakegato](https://github.com/simont77/fakegato-history): [@simont77](https://github.com/simont77) and [@NorthernMan54](https://github.com/NorthernMan54).
- To the creator of the awesome plugin header logo: [Keryan Belahcene](https://www.instagram.com/keryan.me).
- To all users who have shared their devices to enable functionality.

### Disclaimer

- I am in no way affiliated with eWeLink nor any of the device brands (like Sonoff) and this plugin is a personal project that I maintain in my free time.
- Use this plugin entirely at your own risk - please see licence for more information.
