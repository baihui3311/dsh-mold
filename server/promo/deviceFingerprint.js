// server/promo/deviceFingerprint.js —— 设备指纹与设备码（一机一码方案 A 的核心模块）
// 口径（方案总览 §方案A 定稿）：
//   因子优先级：① Windows MachineGuid（注册表，系统安装期生成，重装才变）
//               ② BIOS UUID（WMI，硬件级，换主板才变）
//               ③ 兜底：主机名 + 物理网卡 MAC 排序（前两者都取不到时才用，稳定性最差）
//   合成：sha256(可用因子 join('|')) → base32 前 8 位 = 设备码（发货/绑定用短码）。
// 红线：全部因子本机计算，零外部请求、不落盘原始因子（防数据目录复制带走绑定关系——
//   设备码必须每次现算，绝不缓存进 SQLite/文件，否则整目录拷贝即可克隆绑定）。
// 已知边界：VM 快照克隆、重装 Windows、换主板会改变设备码 → 走「联系卖家重新绑定」流程，
//   绑定信息（设备码↔订单）在卖家侧台账维护，本机不存。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { hostname, networkInterfaces, platform } from 'node:os'

// ---- fp-core begin —— 指纹算法核心块：唯一真源=本文件；企业版 server/license 副本由 scripts/promoFpSync.mjs 按此块同步校验（勿手改副本侧核心，改算法只改这里） ----
const B32ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const CACHE_TTL = 60_000 // 60s 进程内缓存：因子不随网络漂移，仅防高频重复 spawn
let _cache = { at: 0, deviceCode: '', factors: [] }

function b32(buf) {
  let bits = 0, value = 0, out = ''
  for (const b of buf) {
    value = (value << 8) | b; bits += 8
    while (bits >= 5) { out += B32ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits > 0) out += B32ALPHABET[(value << (5 - bits)) & 31]
  return out
}

/** ① HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid（reg query，失败回空串）。 */
function machineGuid() {
  if (platform() !== 'win32') return ''
  try {
    const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const m = String(out).match(/MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{36})/)
    return m ? m[1].toLowerCase() : ''
  } catch { return '' }
}

/** ② Win32_ComputerSystemProduct UUID（BIOS 级，PowerShell 一次性取值，失败回空串）。 */
function biosUuid() {
  if (platform() !== 'win32') return ''
  try {
    const out = execFileSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_ComputerSystemProduct).UUID'],
      { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const u = String(out).trim().toLowerCase()
    return /^[0-9a-f-]{32,36}$/.test(u) && u !== 'ffffffff-ffff-ffff-ffff-ffffffffffff' ? u : ''
  } catch { return '' }
}

/** ③ 兜底：主机名 + 非回环网卡 MAC 排序拼接（虚拟机/非 Windows 环境降级路径）。 */
function fallbackFactors() {
  const macs = []
  try {
    const ifaces = networkInterfaces()
    for (const k of Object.keys(ifaces)) {
      for (const a of ifaces[k] || []) {
        if (!a.internal && a.mac && a.mac !== '00:00:00:00:00:00') macs.push(String(a.mac).toLowerCase())
      }
    }
  } catch { /* ignore */ }
  return hostname().toLowerCase() + '|' + macs.sort().join(',')
}

/** 现算设备指纹：返回 { deviceCode, factorsUsed }（factor 明细只在本机内存，绝不出机）。 */
export function deviceFingerprint(force = false) {
  const now = Date.now()
  if (!force && _cache.deviceCode && now - _cache.at < CACHE_TTL) return { deviceCode: _cache.deviceCode, factorsUsed: _cache.factors }
  const factors = []
  const guid = machineGuid(); if (guid) factors.push('mg:' + guid)
  const uuid = biosUuid(); if (uuid) factors.push('bu:' + uuid)
  if (!factors.length) factors.push('fb:' + fallbackFactors())
  const hash = createHash('sha256').update(factors.join('|'), 'utf8').digest()
  const deviceCode = b32(hash.subarray(0, 5)).slice(0, 8) // 5B → 8 字符 base32，人工抄录可接受
  _cache = { at: now, deviceCode, factors: factors.map((f) => f.slice(0, 2)) }
  return { deviceCode, factorsUsed: _cache.factors }
}

export function deviceCode() { return deviceFingerprint().deviceCode }

// ---- fp-core end ----

/** 本机信息卡数据（/promo/device-info 消费）：设备码 + 主机名 + 版本，lanIp 由调用方注入现扫值。 */
export function deviceInfo({ lanIp = '', version = '' } = {}) {
  const { deviceCode: dc, factorsUsed } = deviceFingerprint()
  return { deviceCode: dc, hostname: hostname(), lanIp, version, factorsUsed }
}
