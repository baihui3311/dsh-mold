// server/promo/promo.js —— 推广位本地路由 v3（一机一码 + 模块隔离 + 序列号黑名单 + 本机信息卡）
// 基线：推广位方案 §5.2 定稿版；本版增量（0.去除广告 方案A+B 落地）：
//   ① 兑换码 payload v3：`<12hex序列>.<批次>.<天数>[.<8位设备码>[.<模块码>]]`，
//      设备码缺省=v1 通配码；模块码缺省=v2 全模块通用码；带模块码=只激活该模块（模具的码激活不了设备），
//      存量 v1/v2 码不失效（向后兼容是硬约束）；
//   ② 激活时校验设备码 == 本机指纹（deviceFingerprint.js 现算），不符拒绝 → 杜绝一码多机复用；
//   ③ revoked.json 序列号黑名单（方案B 兜底）：激活拒绝 + 已激活 VIP 命中黑名单即失效，
//      黑名单文件经 update-check 热更新通道随 creatives.json 一起下发即可远程拉黑盗版码；
//   ④ GET /promo/device-info：本机信息卡数据（设备码/主机名/局域网IP/版本），供用户购买时回传卖家。
//   ⑤ v3.1 存储可选：adapter.db 缺失（如企业版包暂未落 SQLite）时全路由优雅降级——settings 读空、
//      埋点过白名单但不落库、redeem 明确拒绝，路由注册与查询照常不抛异常；
//   ⑥ v3.1 vipOverride 预留：opts.vipOverride 传 () => ({ isVip, expireAt?, revoked? }) 时 VIP 态改由
//      调用方判定（企业版若重启用授权门禁，可把「授权有效」映射为去广告态），缺省不传=行为与 v3 逐字一致。
//   ⑦ v3.1 吸收发布仓工作树 fileStamp 修复（随下版发布）：mtimeMs→mtimeNs+size 文件指纹，
//      杜绝同一毫秒内连写两次 creatives/revoked 命中旧缓存（换素材/拉黑不生效）。
// 红线不变：零外部请求、零业务数据出机；素材只认包内 creatives.json 白名单，接口不接受任何运行时外部内容输入。
// 接线（index.js）：registerPromoRoutes(routes, adapter, prefix, { hostLanIp, version, moduleKey })——
//   hostLanIp 传 index.js 现成的权威现扫函数（勿用启动缓存值，IP 会漂移）；version 传 readPkgVersion()；
//   moduleKey 传本模块短码（mold/device/andon…，缺省 ''=只认模块码为空的码——不配置模块隔离的实例行为与 v2 完全一致）。
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verify as cryptoVerify, createPublicKey } from 'node:crypto'
import { mimeOf } from '../sqlite/adapter.js'
import { deviceCode, deviceInfo } from './deviceFingerprint.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const JSON_HEADERS_OK = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function sendJson(res, status, obj) {
  res.writeHead(status, JSON_HEADERS_OK)
  res.end(JSON.stringify(obj))
}

/** 与 scripts/promoKeygen.mjs 定稿同构的码体验签：strip 分组符 → 末 103 字符 sig、其余 payload base32。 */
const B32ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const SIG_B32_LEN = 103
function b32decode(str) {
  let bits = 0, value = 0
  const bytes = []
  for (const ch of str) {
    const idx = B32ALPHABET.indexOf(ch.toUpperCase())
    if (idx < 0) return null
    value = (value << 5) | idx; bits += 5
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8 }
  }
  return Buffer.from(bytes)
}
function redeemVerify(pubPem, code) {
  const all = String(code).replace(/[^A-Za-z2-7]/g, '').toUpperCase()
  if (all.length <= SIG_B32_LEN + 8) return { ok: false, reason: '兑换码不完整：仅收到 ' + all.length + ' 字符（整枚应 ≥' + (SIG_B32_LEN + 9) + ' 字符），请整枚复制后重试' }
  const pB32 = all.slice(0, all.length - SIG_B32_LEN)
  const sB32 = all.slice(all.length - SIG_B32_LEN)
  const sig = b32decode(sB32)
  if (!sig || sig.length !== 64) return { ok: false, reason: '兑换码格式不正确' }
  let pub
  try { pub = createPublicKey(pubPem) } catch { return { ok: false, reason: '服务端验签公钥未配置' } }
  if (!cryptoVerify(null, Buffer.from(pB32, 'utf8'), pub, sig)) return { ok: false, reason: '兑换码无效（伪造或抄误）' }
  const payload = b32decode(pB32)
  if (!payload) return { ok: false, reason: '兑换码格式不正确' }
  // v3：末两段可选 .<8位base32设备码>[.<模块码>]；模块码缺省=全模块通用；都缺省=v1 通配码（存量码不失效）
  const m = payload.toString('utf8').match(/^([0-9a-f]{12})\.([a-z0-9]+)\.(\d{1,4})(?:\.([A-Z2-7]{8})(?:\.([a-z][a-z0-9]{0,11}))?)?$/)
  if (!m || Number(m[3]) < 1) return { ok: false, reason: '兑换码格式不正确' }
  return { ok: true, serial: m[1], batch: m[2], days: Number(m[3]), dev: m[4] || '', mod: m[5] || '' }
}

// 文件指纹：mtimeNs(100ns 精度)+size。热更新通道是「整文件覆盖」，用 mtimeMs 时同一毫秒内
// 连写两次会命中旧缓存（换素材/撤开关不生效），故升到 ns 级并带上字节数兜底。
function fileStamp(p) {
  try { const st = statSync(p, { bigint: true }); return `${st.mtimeNs}:${st.size}` } catch { return '' }
}

// creatives.json 进程内缓存（fileStamp 失效，配合热更新通道换素材）
let _cfgCache = null
function loadCfg() {
  const p = join(HERE, 'creatives.json')
  if (!existsSync(p)) return { globalEnabled: false, creatives: [] }
  const stamp = fileStamp(p)
  if (_cfgCache && _cfgCache.stamp === stamp) return _cfgCache.cfg
  const cfg = JSON.parse(readFileSync(p, 'utf8'))
  _cfgCache = { stamp, cfg }
  return cfg
}

// revoked.json 黑名单缓存（同 fileStamp 失效策略；文件缺失=空集，绝不影响正常激活）
let _revokedCache = null
function revokedSet() {
  const p = join(HERE, 'revoked.json')
  if (!existsSync(p)) return new Set()
  const stamp = fileStamp(p)
  if (_revokedCache && _revokedCache.stamp === stamp) return _revokedCache.set
  let set = new Set()
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    set = new Set((j.serials || []).map((s) => String(s).toLowerCase()))
  } catch { set = new Set() }
  _revokedCache = { stamp, set }
  return set
}

export function registerPromoRoutes(routes, adapter, prefix, opts = {}) {
  // v3.1 存储可选：企业版包 server/ 下暂只有 license/m10-api/m10-node，adapter.db 可能缺席；
  // 缺席时本机持久化点全部降级（读空/写跳过），绝不抛异常断服。兑换依赖本机存储，缺席时明确拒绝。
  const hasStore = !!(adapter && adapter.db && typeof adapter.db.prepare === 'function')
  const settingGet = (k) => {
    if (!hasStore) return null
    const row = adapter.db.prepare('select value from app_setting where key = ?').get(k)
    return row && row.value != null ? JSON.parse(row.value) : null
  }
  const settingSet = (k, v) => {
    if (!hasStore) return
    adapter.db.prepare('insert into app_setting(key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(k, JSON.stringify(v))
  }
  const vipStatus = () => {
    // v3.1 vipOverride：调用方注入 VIP 判定时优先（返回 {isVip, expireAt?, revoked?}），缺省走本机存储口径
    if (typeof opts.vipOverride === 'function') {
      const v = opts.vipOverride() || {}
      return { isVip: v.isVip === true, expireAt: Number(v.expireAt) || 0, revoked: v.revoked === true }
    }
    const exp = settingGet('promo.vip_expire_at')
    const serial = String(settingGet('promo.vip_serial') || '')
    // 黑名单命中即吊销：已激活的盗版码在下次热更新下发后自动掉回免费版
    const revoked = !!serial && revokedSet().has(serial)
    return { isVip: typeof exp === 'number' && exp > Date.now() && !revoked, expireAt: typeof exp === 'number' ? exp : 0, revoked }
  }
  const globallyDisabled = () => settingGet('promo.disabled') === true
  const assetName = (c) => String(c.image || '').split('/').pop() || ''
  const assetExists = (c) => !c.image || (/^[A-Za-z0-9._-]+$/.test(assetName(c)) && existsSync(join(HERE, 'assets', assetName(c))))
  const SLOT_LIMIT7 = { promo_sidebar_footer: 3, promo_list_footer: 2, promo_dashboard_aside: 3 } // 频控：近 7 天 impress 上限
  const impressCount7d = (creativeId) => !hasStore ? 0 : adapter.db
    .prepare("select count(*) c from promo_events where creative_id = ? and event = 'impress' and ts >= ?")
    .get(creativeId, new Date(Date.now() - 7 * 864e5).toISOString()).c

  // ---------- GET /promo/slots?code=<slot>：VIP/开关/频控过滤后下发，前端只管渲染 ----------
  routes[`${prefix}/promo/slots`] = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
    const code = String(new URL(req.url, 'http://local').searchParams.get('code') || '')
    const cfg = loadCfg()
    const empty = { ok: true, slots: [], vip: vipStatus().isVip }
    if (cfg.globalEnabled !== true || globallyDisabled() || vipStatus().isVip) { sendJson(res, 200, empty); return }
    const hit = (cfg.creatives || []).filter((c) => c.active === true && c.slot === code && assetExists(c))
    const limit = SLOT_LIMIT7[code]
    const out = limit ? hit.filter((c) => Number(impressCount7d(c.creative_id)) < limit) : hit
    sendJson(res, 200, { ok: true, slots: out.map(({ creative_id, slot, type, title, desc, image, cta, link, badge }) => ({ creative_id, slot, type, title, desc, image, cta, link, badge: badge || '' })), vip: false })
  }

  // ---------- GET /promo/assets/<file>：白名单素材直出（仿 /logo，仅允许 creatives 引用过的文件名） ----------
  const assetHandler = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
    const file = decodeURIComponent(String(req.url || '').split('?')[0].split('/promo/assets/')[1] || '')
    const cfg = loadCfg()
    const allowed = new Set((cfg.creatives || []).map((c) => String(c.image || '').split('/').pop()))
    if (!file || !allowed.has(file)) { sendJson(res, 404, { ok: false, message: '素材不存在' }); return }
    const abs = join(HERE, 'assets', file)
    if (!abs.startsWith(join(HERE, 'assets')) || !existsSync(abs)) { sendJson(res, 404, { ok: false, message: '素材不存在' }); return }
    const buf = readFileSync(abs)
    const contentType = mimeOf(buf) || (file.toLowerCase().endsWith('.svg') ? 'image/svg+xml' : 'image/jpeg')
    res.writeHead(200, { 'content-type': contentType, 'cache-control': 'public, max-age=86400', 'content-length': buf.length })
    res.end(req.method === 'HEAD' ? undefined : buf)
  }
  routes[`${prefix}/promo/assets/`] = assetHandler
  // 为 Host webServer (kind: 'exact') 显式注册当前白名单内每个素材的精确路径
  for (const c of (loadCfg().creatives || [])) {
    const f = assetName(c)
    if (f) routes[`${prefix}/promo/assets/${f}`] = assetHandler
  }

  // ---------- POST /promo/event：本机埋点（白名单校验后落 promo_events，永不外传） ----------
  routes[`${prefix}/promo/event`] = (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
    readBody(req, res, 4096, (body) => {
      const { slot, creative_id, event, mode } = body || {}
      if (!['impress', 'click', 'close', 'vip_pay'].includes(event)) { sendJson(res, 200, { ok: false, message: '未知事件' }); return }
      const cfg = loadCfg()
      const c = (cfg.creatives || []).find((x) => x.creative_id === creative_id && x.slot === slot)
      if (!c) { sendJson(res, 200, { ok: false, message: '素材不在白名单' }); return }
      if (!hasStore) { sendJson(res, 200, { ok: true }); return } // v3.1 无存储实例：白名单校验照做，埋点不落库
      adapter.db.prepare('insert into promo_events(slot, creative_id, event, mode, ts) values (?,?,?,?,?)')
        .run(String(slot), String(creative_id), event, ['once', 'vip'].includes(mode) ? mode : '', new Date().toISOString())
      sendJson(res, 200, { ok: true })
    })
  }

  // ---------- POST /promo/vip/redeem：验签 → 黑名单 → 设备绑定 → 写 vip_expire_at/vip_serial ----------
  routes[`${prefix}/promo/vip/redeem`] = (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
    readBody(req, res, 4096, (body) => {
      if (!hasStore) { sendJson(res, 200, { ok: false, message: '本实例未启用兑换码存储，兑换不可用' }); return }
      const cfg = loadCfg()
      if (!cfg.vipPubKey) { sendJson(res, 200, { ok: false, message: '服务端未配置验签公钥' }); return }
      const r = redeemVerify(cfg.vipPubKey.replace(/\\n/g, '\n'), String((body && body.code) || ''))
      if (!r.ok) { sendJson(res, 200, { ok: false, message: r.reason }); return }
      if (revokedSet().has(r.serial)) { sendJson(res, 200, { ok: false, message: '该兑换码已被停用，请联系卖家核实购买渠道' }); return }
      // 模块隔离闸门：码带模块段时必须与本实例 moduleKey 一致；空段=v2 全模块通用码，放行
      const moduleKey = String(opts.moduleKey || '')
      if (r.mod && r.mod !== moduleKey) {
        sendJson(res, 200, { ok: false, message: `该兑换码是为「${r.mod}」模块签发的，不能用于本模块，请联系卖家按本模块重新签发` })
        return
      }
      if (r.dev && r.dev !== deviceCode()) {
        sendJson(res, 200, { ok: false, message: `该兑换码已绑定其他设备（设备码 ${r.dev}），请在原机器兑换或联系卖家换绑`, boundTo: r.dev })
        return
      }
      const usedKey = `promo.redeemed:${r.serial}`
      if (settingGet(usedKey) != null) { sendJson(res, 200, { ok: false, message: '该兑换码已在本机使用过' }); return }
      const { expireAt } = vipStatus()
      const base = Math.max(Date.now(), expireAt || 0)
      const next = base + r.days * 864e5
      settingSet('promo.vip_expire_at', next)
      settingSet(usedKey, r.days)
      settingSet('promo.vip_serial', r.serial) // 黑名单远程吊销锚点
      adapter.db.prepare('insert into promo_events(slot, creative_id, event, mode, ts) values (?,?,?,?,?)')
        .run('vip_yearly', `redeem:${r.batch}`, 'vip_pay', 'vip', new Date().toISOString())
      sendJson(res, 200, { ok: true, expireAt: next, addedDays: r.days, bound: !!r.dev, module: r.mod || moduleKey, message: '激活成功，推广位已全部下线' })
    })
  }

  // ---------- GET /promo/status：VIP 态 + 全局开关查询（侧栏 VIP 入口与设置页消费） ----------
  routes[`${prefix}/promo/status`] = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
    const cfg = loadCfg()
    const v = vipStatus()
    sendJson(res, 200, { ok: true, ...v, globalEnabled: cfg.globalEnabled === true && !globallyDisabled() })
  }

  // ---------- GET /promo/device-info：本机信息卡（购买时回传卖家的设备码/主机名/局域网IP/版本） ----------
  // 字段均为本机非机密信息（/version 已公开 hostLanIp），不含任何业务数据；lanIp 用注入的现扫权威值。
  routes[`${prefix}/promo/device-info`] = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
    const lanIp = typeof opts.hostLanIp === 'function' ? String(opts.hostLanIp() || '') : ''
    const info = deviceInfo({ lanIp, version: String(opts.version || '') })
    sendJson(res, 200, { ok: true, ...info })
  }
}

/** 小体量 JSON body 读取（与 index.js readJsonBody 同语义的模块内联版，避免反向依赖）。 */
function readBody(req, res, maxSize, cb) {
  let size = 0
  let aborted = false
  const chunks = []
  req.on('data', (c) => {
    if (aborted) return
    size += c.length
    if (size > maxSize) {
      aborted = true
      res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
      res.end(JSON.stringify({ ok: false, message: '请求体过大' }))
      req.destroy()
      return
    }
    chunks.push(c)
  })
  req.on('end', () => {
    if (aborted) return
    let body
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
      res.writeHead(400, JSON_HEADERS_OK)
      res.end(JSON.stringify({ ok: false, message: '无效 JSON' }))
      return
    }
    cb(body)
  })
  req.on('error', () => { /* 断连由响应超时兜底 */ })
}
