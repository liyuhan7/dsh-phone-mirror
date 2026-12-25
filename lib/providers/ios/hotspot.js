// Windows 移动热点（ICS）客户端发现：读取本地热点网卡邻居表并探测 iOS RemotePairing 端口。
import { execFile } from 'node:child_process'
import { networkInterfaces } from 'node:os'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

const HOTSPOT_HOST_IP = '192.168.137.1'
const HOTSPOT_IFACE_PATTERN = /^(?:Local Area Connection|本地连接)\*\s*\d+$/i
const ARP_LINE_PATTERN = /^\s*(\d+\.\d+\.\d+\.\d+)\s+([0-9a-f]{2}(?:-[0-9a-f]{2}){5})\s+/i
const ARP_TIMEOUT_MS = 2500
const DEFAULT_TTL_MS = 5000

let cachedHotspot = { at: 0, hosts: [] }

function ipv4Prefix(ip) {
  const parts = String(ip ?? '').split('.')
  if (parts.length !== 4) return ''
  return `${parts[0]}.${parts[1]}.${parts[2]}.`
}

function isUnicastMac(mac) {
  const firstOctet = Number.parseInt(String(mac ?? '').slice(0, 2), 16)
  if (!Number.isFinite(firstOctet)) return false
  return (firstOctet & 1) === 0
}

/** 识别 Windows 移动热点网卡（192.168.137.1/24 或 Local Area Connection* N / 本地连接* N）。 */
export function findHotspotInterfaces(interfaces = networkInterfaces()) {
  const result = []
  const seen = new Set()
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (!entry || entry.internal) continue
      const family = entry.family === 'IPv4' || entry.family === 4
      if (!family || entry.netmask !== '255.255.255.0') continue
      const address = String(entry.address ?? '').trim()
      if (!address || seen.has(address)) continue
      const isStandardHotspot = address === HOTSPOT_HOST_IP
      const isNamedHotspot = HOTSPOT_IFACE_PATTERN.test(name) && address.endsWith('.1')
      if (!isStandardHotspot && !isNamedHotspot) continue
      const prefix = ipv4Prefix(address)
      if (!prefix) continue
      seen.add(address)
      result.push({ name, address, prefix })
    }
  }
  return result
}

/** 解析 `arp -a -N <hostIp>` 输出，只保留同 /24 子网的单播客户端 IPv4。 */
export function parseHotspotArp(output, hostIp) {
  const prefix = ipv4Prefix(hostIp)
  if (!prefix) return []
  const clients = []
  const seen = new Set()
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const match = ARP_LINE_PATTERN.exec(line)
    if (!match) continue
    const [, ip, mac] = match
    if (!ip.startsWith(prefix) || ip === hostIp) continue
    const last = Number(ip.slice(prefix.length))
    if (!Number.isInteger(last) || last < 1 || last > 254) continue
    if (!isUnicastMac(mac)) continue
    if (seen.has(ip)) continue
    seen.add(ip)
    clients.push(ip)
  }
  return clients
}

async function defaultRunArp(hostIp) {
  const { stdout } = await runFile('arp', ['-a', '-N', hostIp], {
    timeout: ARP_TIMEOUT_MS,
    windowsHide: true
  })
  return stdout
}

/** 列出当前连在 Windows 移动热点上的客户端 IPv4；非 Windows 或未开热点时直接返回空数组。 */
export async function listHotspotClients({
  interfaces,
  runArp = defaultRunArp,
  platform = process.platform
} = {}) {
  if (platform !== 'win32') return []
  const hotspots = findHotspotInterfaces(interfaces)
  if (hotspots.length === 0) return []
  const chunks = await Promise.all(hotspots.map(async ({ address }) => {
    try {
      return parseHotspotArp(await runArp(address), address)
    } catch {
      return []
    }
  }))
  return [...new Set(chunks.flat())]
}

/** 探测当前连在热点上且开放 iOS RemotePairing（49152）端口的客户端 IP。 */
export async function discoverHotspotHosts({
  probe,
  listClients,
  ttlMs = DEFAULT_TTL_MS,
  force = false
} = {}) {
  if (typeof probe !== 'function') return []
  const canCache = !listClients && ttlMs > 0
  if (canCache && !force && Date.now() - cachedHotspot.at < ttlMs) {
    return cachedHotspot.hosts
  }
  const clients = await (listClients ? listClients() : listHotspotClients())
  if (clients.length === 0) {
    if (canCache) cachedHotspot = { at: Date.now(), hosts: [] }
    return []
  }
  const checked = await Promise.all(clients.map(async (ip) => ((await probe(ip)) ? ip : '')))
  const hosts = checked.filter(Boolean)
  if (canCache) cachedHotspot = { at: Date.now(), hosts }
  return hosts
}
