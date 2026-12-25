import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  discoverHotspotHosts,
  findHotspotInterfaces,
  listHotspotClients,
  parseHotspotArp
} from '../lib/providers/ios/hotspot.js'

test('findHotspotInterfaces picks Windows Mobile Hotspot adapters and skips VM/WSL/WLAN', () => {
  const found = findHotspotInterfaces({
    WLAN: [{ address: '10.4.108.158', netmask: '255.255.128.0', family: 'IPv4', internal: false }],
    'VMware Network Adapter VMnet8': [{ address: '192.168.175.1', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.22.112.1', netmask: '255.255.240.0', family: 'IPv4', internal: false }],
    '本地连接* 2': [
      { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
      { address: '192.168.137.1', netmask: '255.255.255.0', family: 'IPv4', internal: false }
    ],
    'Local Area Connection* 11': [
      { address: '192.168.138.1', netmask: '255.255.255.0', family: 'IPv4', internal: false }
    ],
    Loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }]
  })
  assert.deepEqual(
    found.map((item) => item.address),
    ['192.168.137.1', '192.168.138.1']
  )
})

test('parseHotspotArp extracts unicast /24 clients and ignores broadcast/multicast entries', () => {
  const english = [
    '',
    'Interface: 192.168.137.1 --- 0x10',
    '  Internet Address      Physical Address      Type',
    '  192.168.137.181       82-e2-d9-35-ec-31     static',
    '  192.168.137.42        a4-83-e7-11-22-33     dynamic',
    '  192.168.137.255       ff-ff-ff-ff-ff-ff     static',
    '  224.0.0.251           01-00-5e-00-00-fb     static',
    '  255.255.255.255       ff-ff-ff-ff-ff-ff     static'
  ].join('\r\n')
  assert.deepEqual(parseHotspotArp(english, '192.168.137.1'), ['192.168.137.181', '192.168.137.42'])

  const chinese = [
    '接口: 192.168.137.1 --- 0x10',
    '  Internet 地址         物理地址              类型',
    '  192.168.137.99        82-e2-d9-35-ec-31     动态',
    '  192.168.137.1         d6-f3-2d-2f-83-a7     静态',
    '  192.168.137.0         00-11-22-33-44-55     静态',
    '  192.168.137.88        01-00-5e-11-22-33     静态'
  ].join('\r\n')
  assert.deepEqual(parseHotspotArp(chinese, '192.168.137.1'), ['192.168.137.99'])
})

test('listHotspotClients and discoverHotspotHosts filter platform and responsive 49152 hosts', async () => {
  assert.deepEqual(await listHotspotClients({ platform: 'darwin', interfaces: {} }), [])
  const clients = await listHotspotClients({
    platform: 'win32',
    interfaces: {
      '本地连接* 2': [{ address: '192.168.137.1', netmask: '255.255.255.0', family: 'IPv4', internal: false }]
    },
    runArp: async () => '  192.168.137.181       82-e2-d9-35-ec-31     static\r\n  192.168.137.182       82-e2-d9-35-ec-32     dynamic\r\n'
  })
  assert.deepEqual(clients, ['192.168.137.181', '192.168.137.182'])

  const live = await discoverHotspotHosts({
    listClients: async () => clients,
    probe: async (ip) => ip === '192.168.137.181'
  })
  assert.deepEqual(live, ['192.168.137.181'])
})

test('iOS provider marks paired Wi-Fi device online via hotspot and passes hotspot candidate first', async () => {
  const providerEntry = new URL('../lib/providers/ios/index.js', import.meta.url)
  const providerSource = readFileSync(providerEntry, 'utf8').replace(/\r\n/g, '\n').replace(/^import .*\n/gm, '').replace(/^export /gm, '')
  const started = []
  const createProvider = runInNewContext(`${providerSource.replaceAll('import.meta.url', 'entry')}\ncreateIosProvider`, {
    entry: providerEntry, dirname, join, fileURLToPath, Buffer, process, homedir: () => '.',
    existsSync: () => true, readdirSync: () => ['remote_active-phone.plist'],
    runtimeState: { preparing: false, message: '' },
    learnedWirelessHost: () => '10.4.120.141',
    saveLearnedWirelessHost: () => {},
    discoverHotspotHosts: async () => ['192.168.137.181'],
    IosSession: class {
      constructor({ host, serial, explicitHost }) {
        started.push({ host, serial, explicitHost })
        this.udid = serial.startsWith('wifi:') ? serial.slice(5) : serial
        this.serial = serial
      }
      async start() {}
      async stop() {}
    },
    netConnect() {
      const socket = new EventEmitter()
      socket.setTimeout = socket.destroy = () => {}
      const xml = Buffer.from('')
      const header = Buffer.alloc(16)
      header.writeUInt32LE(16)
      queueMicrotask(() => socket.emit('data', Buffer.concat([header, xml])))
      return socket
    }
  })

  const provider = createProvider({ getSettings: () => ({ audio: true, iosWirelessHost: '' }) })
  const state = await provider.status()
  assert.equal(state.devices.length, 1)
  assert.equal(state.devices[0].serial, 'wifi:active-phone')
  assert.equal(state.devices[0].online, true)

  await provider.startSession({ serial: 'wifi:active-phone' })
  assert.deepEqual(started[0], {
    host: '192.168.137.181,10.4.120.141',
    serial: 'wifi:active-phone',
    explicitHost: false
  })

  await provider.startSession({ serial: 'wifi:active-phone', iosWirelessHost: '10.4.38.0' })
  assert.deepEqual(started[1], {
    host: '10.4.38.0',
    serial: 'wifi:active-phone',
    explicitHost: true
  })
})
