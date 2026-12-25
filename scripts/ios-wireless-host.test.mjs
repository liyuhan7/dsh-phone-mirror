// 无线地址学习存储的回环测试：备份 .tmp/ios-wireless-hosts.json，测完恢复。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const storePath = join(pluginRoot, '.tmp', 'ios-wireless-hosts.json')
const backup = existsSync(storePath) ? readFileSync(storePath, 'utf8') : null

const { isHotspotAddress, learnedWirelessHost, learnedWirelessHosts, saveLearnedWirelessHost, sidecarEnv } = await import('../lib/providers/ios/session.js')

test('sidecarEnv strips proxy variables and forces loopback NO_PROXY', () => {
  const prev = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    https_proxy: process.env.https_proxy,
    ALL_PROXY: process.env.ALL_PROXY
  }
  try {
    process.env.HTTP_PROXY = 'http://127.0.0.1:7890'
    process.env.https_proxy = 'http://127.0.0.1:7890'
    process.env.ALL_PROXY = 'socks5://127.0.0.1:7891'
    const env = sidecarEnv({ PHONE_MIRROR_STDIN_QUIT: '1' })
    assert.equal(env.HTTP_PROXY, undefined)
    assert.equal(env.https_proxy, undefined)
    assert.equal(env.ALL_PROXY, undefined)
    assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1')
    assert.equal(env.no_proxy, '127.0.0.1,localhost,::1')
    assert.equal(env.PHONE_MIRROR_STDIN_QUIT, '1')
    assert.equal(env.PYTHONIOENCODING, 'utf-8')
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('learned wireless hosts keep at most one LAN slot and one hotspot slot per device', () => {
  try {
    const udid = 'TEST-0000-SLOTS'
    assert.equal(isHotspotAddress('192.168.137.181'), true)
    assert.equal(isHotspotAddress('172.20.10.1'), true)
    assert.equal(isHotspotAddress('10.4.38.0'), false)
    saveLearnedWirelessHost(udid, '10.4.6.247')
    assert.deepEqual(learnedWirelessHosts(udid), ['10.4.6.247'])
    // 同为校园网/局域网地址：覆盖旧局域网地址，只留 1 个。
    saveLearnedWirelessHost(udid, '10.4.38.0')
    assert.deepEqual(learnedWirelessHosts(udid), ['10.4.38.0'])
    // 切到电脑热点：保留校园网地址，同时记住 1 个热点地址（最近成功的排前面）。
    saveLearnedWirelessHost(udid, '192.168.137.181')
    assert.deepEqual(learnedWirelessHosts(udid), ['192.168.137.181', '10.4.38.0'])
    // 换成手机个人热点：覆盖旧热点地址，依然只留 1 个热点 + 1 个校园网。
    saveLearnedWirelessHost(udid, '172.20.10.1')
    assert.deepEqual(learnedWirelessHosts(udid), ['172.20.10.1', '10.4.38.0'])
    // 切回校园网新 IP：覆盖旧校园网地址，保留热点地址。
    saveLearnedWirelessHost(udid, '10.4.120.141')
    assert.deepEqual(learnedWirelessHosts(udid), ['10.4.120.141', '172.20.10.1'])
  } finally {
    if (backup === null) {
      rmSync(storePath, { force: true })
    } else {
      writeFileSync(storePath, backup, 'utf8')
    }
  }
})

test('learned wireless hosts round-trip and prefer fresh values', () => {
  try {
    const udid = 'TEST-0000-LEARN'
    assert.equal(learnedWirelessHost(udid), '')
    saveLearnedWirelessHost(udid, '10.4.53.159')
    assert.equal(learnedWirelessHost(udid), '10.4.53.159')
    // 重新学习覆盖旧地址（DHCP 换 IP 后的场景）。
    saveLearnedWirelessHost(udid, '10.4.99.2')
    assert.equal(learnedWirelessHost(udid), '10.4.99.2')
    // 空 host 不写入、不覆盖已有值。
    saveLearnedWirelessHost(udid, '')
    assert.equal(learnedWirelessHost(udid), '10.4.99.2')
    // 只保留最新一台设备的地址，换设备时旧记录直接作废。
    saveLearnedWirelessHost('TEST-0000-OTHER', '10.4.7.7')
    assert.equal(learnedWirelessHost('TEST-0000-OTHER'), '10.4.7.7')
    assert.equal(learnedWirelessHost(udid), '')
  } finally {
    if (backup === null) {
      rmSync(storePath, { force: true })
    } else {
      writeFileSync(storePath, backup, 'utf8')
    }
  }
})
