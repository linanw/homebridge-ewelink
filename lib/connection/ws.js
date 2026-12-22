import { randomBytes } from 'node:crypto'
import events from 'node:events'

import axios from 'axios'
import wsp from 'websocket-as-promised'
import ws from 'ws'

import platformConsts from '../utils/constants.js'
import { hasProperty, parseError, sleep } from '../utils/functions.js'

const emitter = new events()

export default class {
  constructor(platform, authData) {
    // Set up variables from the platform
    this.appId = platform.config.appId || platformConsts.appId
    this.appSecret = platform.config.appSecret || platformConsts.appSecret
    this.lang = platform.lang
    this.log = platform.log
    this.httpClient = platform.httpClient

    this.setAuthData(authData)
    this.wsIsConnected = false
    this.reconnectAttempts = 0
  }

  setAuthData(authData) {
    this.httpHost = authData.httpHost
    this.aToken = authData.aToken
    this.apiKey = authData.apiKey
  }

  nextSequence() {
    this.lastSequence = Math.max(Date.now(), (this.lastSequence || 0) + 1)
    return String(this.lastSequence)
  }

  async getHost(attempt = 0) {
    // Used to get the web socket host
    try {
      // Send the HTTP request to get the web socket host
      const res = await axios({
        method: 'post',
        url: `https://${this.httpHost.replace('-api', '-disp')}/dispatch/app`,
        headers: {
          'Authorization': `Bearer ${this.aToken}`,
          'Content-Type': 'application/json',
        },
        data: {
          appid: this.appId,
          nonce: randomBytes(4).toString('hex'),
          ts: Math.floor(Date.now() / 1000),
          version: 8,
        },
        timeout: 6000,
      })

      // Parse the response
      const body = res.data

      // Check for any reason a host wasn't received
      if (!body.domain) {
        throw new Error(this.lang.noWSHost)
      }

      // Log the received host if appropriate
      this.log.debug('%s [%s].', this.lang.wsHostRec, body.domain)

      // Return the received web socket host
      return body.domain
    } catch (err) {
      // Check to see if it's a eWeLink server problem, and we can retry
      if (err.code && platformConsts.httpRetryCodes.includes(err.code) && attempt < 3) {
        this.log.warn('%s [getHost() - %s].', this.lang.httpRetry, err.code)
        await sleep(30000)
        return this.getHost(attempt + 1)
      }

      // Fall back to static pconnect hosts
      const region = this.httpHost.split('-')[0]
      const suffix = region === 'cn'
        ? 'coolkit.cn'
        : 'coolkit.cc'
      const fallback = `${region}-pconnect3.${suffix}`
      this.log.warn('%s [%s].', this.lang.errGetHost, fallback)
      return fallback
    }
  }

  async login() {
    if (this.stopped || this.authenticating || this.reconnectTimer) {
      return
    }
    this.connecting ??= this.openConnection().finally(() => {
      this.connecting = undefined
    })
    return this.connecting
  }

  async openConnection() {
    try {
      await this.disconnect()
      if (this.stopped) {
        return
      }

      // HTTP can already have replaced the token while the WebSocket was open.
      if (this.rejectedToken !== undefined) {
        this.setAuthData(await this.httpClient.renewAuth(this.rejectedToken))
        this.rejectedToken = undefined
      } else {
        const authData = this.httpClient?.getAuthData?.()
        if (authData) {
          this.setAuthData(authData)
        }
      }
      if (this.stopped) {
        return
      }

      const wsHost = await this.getHost()
      if (this.stopped) {
        return
      }

      const client = new wsp(`wss://${wsHost}:8080/api/ws`, {
        createWebSocket: url => new ws(url),
        extractMessageData: event => event,
        attachRequestId: (data, requestId) => ({ sequence: requestId, ...data }),
        extractRequestId: data => data?.sequence == null
          ? undefined
          : String(data.sequence),
        packMessage: data => JSON.stringify(data),
        unpackMessage: (data) => {
          data = data.toString()
          return data === 'pong'
            ? data
            : JSON.parse(data)
        },
        timeout: 20000,
      })

      this.wsClient = client
      const sequence = this.nextSequence()

      client.onUnpackedMessage.addListener((msg) => {
        // The WebSocket wrapper also emits responses that sendRequest handles.
        if (this.wsClient !== client || !msg || msg === 'pong') {
          return
        }
        if (msg.error === 406) {
          // A session can be revoked after a successful login, or rejected
          // without the login request's sequence. A device-specific denial
          // is not an online/offline report or a reason to resend a command.
          if (!msg.deviceid && (this.wsIsConnected || String(msg.sequence) !== sequence)) {
            void this.rejectAuth(client, this.aToken)
          }
          return
        }
        if (msg.action === 'userOnline' || msg.actionName === 'userOnline'
          || (!msg.deviceid && String(msg.sequence) === sequence)) {
          return
        }

        // Set a device online flag now which we can change later
        let onlineStatus = true

        // A reply to a request (such as a status query) carries an error code,
        // which an update the device pushes does not
        let isReply = false

        // Set up a params object if one didn't already come within the message
        if (!msg.params) {
          msg.params = {}
        }

        // We received a device on/offline or error notification
        if (msg.deviceid && hasProperty(msg, 'error')) {
          msg.action = 'update'
          // Set the online status of the device
          onlineStatus = msg.error === 0
          isReply = true
        }

        // Normally the WS messages comes with an action
        if (msg.action) {
          // Check which action the WS message includes
          switch (msg.action) {
            case 'update':
            case 'sysmsg': {
              if (msg.action === 'sysmsg' && hasProperty(msg.params, 'online')) {
                // Update the online/offline status provided in the message
                onlineStatus = msg.params.online
              }

              // Skip updates that only contain subDevRssi (stale Zigbee data)
              const paramKeys = Object.keys(msg.params).filter(k => k !== 'online')
              if (paramKeys.length === 1 && paramKeys[0] === 'subDevRssi') {
                break
              }

              // Loop through the device parameters received
              Object.keys(msg.params).forEach((param) => {
                // Remove any params that the plugin doesn't need
                // Check the raw name first as some params contain digits (e.g. co2),
                // then the digit-stripped name for numbered params (e.g. channel0)
                if (
                  !platformConsts.paramsToKeep.includes(param)
                  && !platformConsts.paramsToKeep.includes(param.replace(/\d/g, ''))
                ) {
                  delete msg.params[param]
                }
              })

              if (Object.keys(msg.params).length > 0) {
                // Add more params to report back to the plugin
                msg.params.online = onlineStatus
                msg.params.updateSource = 'WS'

                // A reply comes from the cloud's stored copy of the device, which
                // can be stale, rather than from the device itself (#810)
                if (isReply) {
                  msg.params.storedState = true
                }

                // Generate the object to return to the plugin
                const returnTemplate = {
                  deviceid: msg.deviceid,
                  params: msg.params,
                }

                // Report the new device params object back to the plugin to deal with
                this.presenceRefresh?.updated.add(msg.deviceid)
                emitter.emit('update', returnTemplate)
              }
              break
            }
            case 'reportSubDevice':
            case 'subDevice':
              // We don't need to do anything with this action
              return
            default: {
              this.log.warn('%s.', this.lang.wsUnkAct)
            }
          }
        } else if (hasProperty(msg, 'error') && msg.error === 0) {
          // Process device params from unmatched responses (e.g. query results)
          if (msg.deviceid && msg.params) {
            msg.params.online = true
            msg.params.updateSource = 'WS'
            this.presenceRefresh?.updated.add(msg.deviceid)
            emitter.emit('update', { deviceid: msg.deviceid, params: msg.params })
          }
        } else {
          // WS message received has an unknown action
          this.log.warn('%s.', this.lang.wsUnkCmd)
        }
      })

      // Error, close, and a failed open can all refer to the same socket.
      const reconnect = () => {
        if (this.wsClient === client && !this.authenticating) {
          this.scheduleReconnect()
        }
      }
      client.onClose.addListener(reconnect)
      client.onError.addListener(reconnect)
      await client.open()
      if (this.wsClient === client && !this.reconnectTimer) {
        // Let LAN discovery continue while the cloud authenticates.
        this.authenticating = true
        void this.authenticate(client, sequence)
      }
    } catch {
      this.scheduleReconnect()
    }
  }

  async authenticate(client, sequence) {
    const payload = {
      action: 'userOnline',
      apikey: this.apiKey,
      appid: this.appId,
      at: this.aToken,
      nonce: randomBytes(4).toString('hex'),
      sequence,
      ts: Math.floor(Date.now() / 1000),
      userAgent: 'app',
      version: 8,
    }

    this.log.debug('%s.', this.lang.wsLogin)
    try {
      const response = await client.sendRequest(payload, { requestId: sequence })
      if (this.wsClient !== client) {
        return
      }
      if (response?.error === 406) {
        await this.rejectAuth(client, payload.at)
        return
      }
      if (this.reconnectTimer) {
        return
      }
      if (response?.error === 0 || (response?.error == null && response?.config?.hb && response.config.hbInterval)) {
        this.wsIsConnected = true
        this.reconnectAttempts = 0
        this.authRejected = false
        if (response.config?.hb) {
          const advertisedInterval = Number(response.config.hbInterval)
          const pingInterval = Number.isFinite(advertisedInterval) && advertisedInterval > 0
            ? advertisedInterval + 7
            : 90
          this.hbInterval = setInterval(() => {
            try {
              client.send('ping')
            } catch {
              if (this.wsClient === client) {
                this.scheduleReconnect()
              }
            }
          }, pingInterval * 1000)
        }
        this.log('%s.', this.lang.wsLoginSuccess)
        void this.refreshPresence(client)
      } else {
        const code = Number.isInteger(response?.error)
          ? ` [${response.error}]`
          : ''
        this.log.warn('%s%s.', this.lang.wsLoginErr, code)
        this.scheduleReconnect()
        await this.disconnect()
      }
    } catch (error) {
      if (this.wsClient === client && !this.reconnectTimer) {
        if (error instanceof Error && error.message.startsWith('WebSocket request was rejected by timeout (')) {
          this.log.warn('%s %s.', this.lang.wsLoginError, this.lang.wsReqTimeout)
        } else {
          this.log.warn('%s.', this.lang.wsLoginErr)
        }
        this.scheduleReconnect()
        await this.disconnect()
      }
    } finally {
      if (this.wsClient === client) {
        this.authenticating = false
      }
    }
  }

  async rejectAuth(client, token) {
    if (this.wsClient !== client) {
      return
    }
    this.rejectedToken = token
    if (!this.authRejected) {
      this.log.warn(this.lang.wsLogin406)
      this.authRejected = true
    }
    this.scheduleReconnect()
    await this.disconnect()
  }

  enablePresenceRefresh() {
    this.presenceRefreshEnabled = true
    if (this.wsIsConnected) {
      void this.refreshPresence(this.wsClient)
    }
  }

  async refreshPresence(client) {
    if (!this.presenceRefreshEnabled || !this.httpClient?.getDevices
      || this.wsClient !== client || !this.wsIsConnected || this.presenceRefresh?.client === client) {
      return
    }
    const refresh = {
      client,
      updated: new Set(),
    }
    this.presenceRefresh = refresh
    try {
      // The HTTP device list provides current cloud reachability, including
      // changes missed while the subscription was disconnected.
      const { httpDeviceList } = await this.httpClient.getDevices({ retry: false })
      if (this.wsClient !== client || !this.wsIsConnected) {
        return
      }
      let online = 0
      let offline = 0
      for (const device of httpDeviceList) {
        if (!device.deviceid || typeof device.online !== 'boolean') {
          continue
        }
        if (device.online) {
          online++
        } else {
          offline++
        }
        if (!refresh.updated.has(device.deviceid)) {
          emitter.emit('update', {
            deviceid: device.deviceid,
            params: { online: device.online, updateSource: 'WS', presenceOnly: true },
          })
        }
      }
      this.log('eWeLink cloud device list refreshed: %s online, %s offline.', online, offline)
    } catch {
      this.log.warn('Could not refresh eWeLink cloud device presence.')
    } finally {
      if (this.presenceRefresh === refresh) {
        this.presenceRefresh = undefined
      }
    }
  }

  scheduleReconnect() {
    if (this.stopped) {
      return
    }
    this.wsIsConnected = false
    clearInterval(this.hbInterval)
    if (this.reconnectTimer) {
      return
    }

    const baseDelay = this.authRejected ? 30000 : 5000
    const delay = Math.min(baseDelay * 2 ** this.reconnectAttempts, 300000)
    this.reconnectAttempts += 1
    this.log.debug('Retrying eWeLink WebSocket in %s seconds.', delay / 1000)
    const timer = setTimeout(async () => {
      await this.connecting
      if (this.reconnectTimer === timer) {
        this.reconnectTimer = undefined
        await this.login()
      }
    }, delay)
    this.reconnectTimer = timer
    timer.unref()
  }

  async sendUpdate(json) {
    // Generate the payload to send
    const toSend = {
      ...json,

      action: 'update',
      ts: 0,
      userAgent: 'app',
    }

    // Enforce minimum 100ms between cloud messages
    const now = Date.now()
    if (this.lastSendTime && now - this.lastSendTime < 100) {
      await sleep(100 - (now - this.lastSendTime))
    }
    this.lastSendTime = Date.now()

    // Check the web socket is open
    if (this.wsClient && this.wsIsConnected) {
      try {
        // Generate the sequence that will be attached to the message
        const sequence = this.nextSequence()

        // Send the request to eWeLink
        const res = await this.wsClient.sendRequest(toSend, {
          requestId: sequence,
        })

        // Parse the response and see if any error has been reported back
        res.error = hasProperty(res, 'error')
          ? res.error
          : -1

        // Check if and which error has been reported back
        switch (res.error) {
          case 0:
            // No error is always what is wanted
            if (res.config && res.config.hundredDaysKwhData) {
              return res.config.hundredDaysKwhData
            }
            return true
          case 504:
            throw new Error(`${this.lang.wsReqTimeout} [504]`)
          default:
            // An error has occurred
            throw new Error(`${this.lang.wsUnkRes} [${res.error}]`)
        }
      } catch (err) {
        // Do not retry on timeout: the original command may have already been
        // applied by the device but the cloud failed to deliver a formal ACK.
        // Retrying non-idempotent writes (e.g. inching/momentary actuators)
        // produces additional physical pulses, causing actuators to bounce.
        throw new Error(parseError(err))
      }
    } else {
      // The web socket isn't currently open so log this
      throw new Error(this.lang.wsResend)
    }
  }

  async sendUpgrade(device, params) {
    if (!this.wsClient || !this.wsIsConnected) {
      throw new Error('The eWeLink cloud connection is unavailable')
    }

    // Use the active authenticated session, and the same spacing as ordinary
    // cloud updates. Firmware is a long-running operation and cannot be retried
    // simply because a device disconnects before acknowledging the command.
    const now = Date.now()
    if (this.lastSendTime && now - this.lastSendTime < 100) {
      await sleep(100 - (now - this.lastSendTime))
    }
    this.lastSendTime = Date.now()
    const client = this.wsClient
    if (!client || !this.wsIsConnected) {
      throw new Error('The eWeLink cloud connection is unavailable')
    }
    const sequence = this.nextSequence()
    let response
    try {
      response = await client.sendRequest({
        action: 'upgrade',
        deviceid: device.deviceid,
        apikey: device.apikey || this.apiKey,
        userAgent: 'app',
        sequence,
        params,
      }, { requestId: sequence })
    } catch {
      return { status: 'unknown' }
    }
    if (response?.error === 0) {
      return { status: 'accepted' }
    }
    if (response?.error == null || response.error === 504) {
      return { status: 'unknown' }
    }
    throw new Error('The eWeLink device rejected the firmware upgrade')
  }

  receiveUpdate(f) {
    emitter.addListener('update', f)
  }

  async requestUpdate(accessory) {
    // Don't continue if disabled for any eWeLink UIID
    if (platformConsts.devices.skipUpdateRequest.includes(accessory.context.eweUIID)) {
      return
    }

    // Log the action if appropriate
    if (accessory.control.enableDebugLogging) {
      this.log('[%s] %s.', accessory.displayName, this.lang.updReq)
    }

    // Generate the payload to send
    const json = {
      action: 'query',
      apikey: accessory.context.eweApiKey,
      deviceid: accessory.context.eweDeviceId,
      params: [],
      sequence: this.nextSequence(),
      ts: 0,
      userAgent: 'app',
    }

    // Check the web socket is open
    if (this.wsClient && this.wsIsConnected) {
      // Send the request
      this.wsClient.send(JSON.stringify(json))
    } else {
      // The web socket isn't currently open so log this
      throw new Error(this.lang.wsResend)
    }
  }

  async closeConnection() {
    this.stopped = true
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    await this.disconnect()
  }

  async disconnect() {
    clearInterval(this.hbInterval)
    this.hbInterval = undefined
    this.wsIsConnected = false
    this.authenticating = false

    const client = this.wsClient
    this.wsClient = undefined
    if (!client) {
      return this.disconnecting
    }

    client.removeAllListeners()
    this.disconnecting = client.close().then(() => {
      this.log.debug('%s.', this.lang.stoppedWS)
    }).catch(() => {
      client.ws?.terminate()
    })
    try {
      await this.disconnecting
    } finally {
      this.disconnecting = undefined
    }
  }
}
