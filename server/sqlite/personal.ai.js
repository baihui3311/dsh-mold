// server/sqlite/personal.ai.js —— 个人版模块内 AI 助手：本地 SQLite 数据分析、用户记忆、本地知识库 RAG 与 Skill 技能驱动
import { extractDocumentText, splitIntoChunks } from './personal.kb.parser.js'

function fmtPct(v) {
  return v == null || v === '' ? '-' : `${Number(v)}%`
}

function fmtNum(v) {
  const n = Number(v) || 0
  return n.toLocaleString('zh-CN')
}

function getAiCfg(adapter) {
  try {
    const row = adapter.db.prepare('select value from app_setting where key = ?').get('ai.model_config')
    const cfg = row && row.value ? JSON.parse(row.value) : {}
    return {
      enabled: cfg.enabled === true,
      baseUrl: String(cfg.baseUrl || 'http://127.0.0.1:11434/v1').trim(),
      model: String(cfg.model || '').trim(),
      apiKey: String(cfg.apiKey || '').trim(),
    }
  } catch {
    return { enabled: false, baseUrl: 'http://127.0.0.1:11434/v1', model: '', apiKey: '' }
  }
}

function saveAiCfg(adapter, body) {
  const prev = getAiCfg(adapter)
  const next = {
    enabled: body.enabled === true,
    baseUrl: String(body.baseUrl ?? prev.baseUrl ?? 'http://127.0.0.1:11434/v1').trim(),
    model: String(body.model ?? prev.model ?? '').trim(),
    apiKey: body.apiKey === undefined ? prev.apiKey : String(body.apiKey || '').trim(),
  }
  adapter.db.prepare('insert into app_setting(key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
    .run('ai.model_config', JSON.stringify(next))
  return next
}

/* ==================== 用户记忆 CRUD ==================== */

export function listMemories(adapter, opts = {}) {
  const onlyEnabled = opts.onlyEnabled === true
  const sql = onlyEnabled
    ? 'SELECT FID AS id, category, content, source, enabled, hit_count AS hitCount, FCreateDate AS createdAt, FModifyTime AS updatedAt FROM T_MD_AiMemory WHERE enabled = 1 ORDER BY FID DESC'
    : 'SELECT FID AS id, category, content, source, enabled, hit_count AS hitCount, FCreateDate AS createdAt, FModifyTime AS updatedAt FROM T_MD_AiMemory ORDER BY enabled DESC, FID DESC'
  const items = adapter.db.prepare(sql).all().map((r) => ({ ...r, enabled: Boolean(r.enabled) }))
  return { ok: true, items }
}

/** 剥离对话回复中的模板引用段与异常回落前缀，避免模板噪音被存为记忆。 */
function sanitizeMemoryContent(text) {
  let s = String(text || '')
  s = s.replace(/【已参考用户记忆[^】]*】[\s\S]*$/, '').trim()
  s = s.replace(/^（大模型调用异常[^）]*已自动回落本地规则分析）\s*/, '')
  return s.trim()
}

export function saveMemory(adapter, body = {}) {
  const id = body.id ? Number(body.id) : 0
  const category = String(body.category || '偏好').trim() || '偏好'
  const content = sanitizeMemoryContent(body.content)
  const source = String(body.source || 'manual').trim() || 'manual'
  const enabled = body.enabled === undefined ? 1 : (body.enabled ? 1 : 0)

  if (id > 0) {
    if (body.toggleOnly) {
      adapter.db.prepare("UPDATE T_MD_AiMemory SET enabled = ?, FModifyTime = datetime('now','localtime') WHERE FID = ?").run(enabled, id)
    } else {
      if (!content) return { ok: false, message: '记忆内容不能为空' }
      adapter.db.prepare("UPDATE T_MD_AiMemory SET category = ?, content = ?, enabled = ?, FModifyTime = datetime('now','localtime') WHERE FID = ?")
        .run(category, content, enabled, id)
    }
    return { ok: true, ...listMemories(adapter) }
  }

  if (!content) return { ok: false, message: '记忆内容不能为空' }
  const dup = adapter.db.prepare('SELECT FID FROM T_MD_AiMemory WHERE content = ? LIMIT 1').get(content)
  if (dup) {
    adapter.db.prepare("UPDATE T_MD_AiMemory SET enabled = 1, category = ?, FModifyTime = datetime('now','localtime') WHERE FID = ?").run(category, dup.FID)
    return { ok: true, deduplicated: true, ...listMemories(adapter) }
  }
  const info = adapter.db.prepare('INSERT INTO T_MD_AiMemory (category, content, source, enabled) VALUES (?, ?, ?, ?)')
    .run(category, content, source, enabled)
  return { ok: true, id: Number(info.lastInsertRowid), ...listMemories(adapter) }
}

export function deleteMemory(adapter, id) {
  const num = Number(id)
  if (!num) return { ok: false, message: '无效的记忆 ID' }
  adapter.db.prepare('DELETE FROM T_MD_AiMemory WHERE FID = ?').run(num)
  return { ok: true, ...listMemories(adapter) }
}

export function clearMemories(adapter) {
  adapter.db.prepare('DELETE FROM T_MD_AiMemory').run()
  return { ok: true, items: [] }
}

/* ==================== 知识库 CRUD & 检索 ==================== */

export function listKbDocs(adapter, opts = {}) {
  const onlyEnabled = opts.onlyEnabled === true
  const sql = onlyEnabled
    ? 'SELECT FID AS id, title, file_name AS fileName, file_ext AS fileExt, category, char_count AS charCount, chunk_count AS chunkCount, enabled, FCreateDate AS createdAt, FModifyTime AS updatedAt FROM T_MD_KbDoc WHERE enabled = 1 ORDER BY FID DESC'
    : 'SELECT FID AS id, title, file_name AS fileName, file_ext AS fileExt, category, char_count AS charCount, chunk_count AS chunkCount, enabled, FCreateDate AS createdAt, FModifyTime AS updatedAt FROM T_MD_KbDoc ORDER BY FID DESC'
  const items = adapter.db.prepare(sql).all().map((r) => ({ ...r, enabled: Boolean(r.enabled) }))
  return { ok: true, items }
}

export function createKbDoc(adapter, body = {}) {
  const fileName = String(body.fileName || '').trim()
  const category = String(body.category || '通用文档').trim() || '通用文档'
  let parsed
  try {
    parsed = extractDocumentText({
      fileName,
      content: body.content ? String(body.content) : '',
      fileBase64: body.fileBase64 ? String(body.fileBase64) : '',
    })
  } catch (e) {
    return { ok: false, message: String((e && e.message) || e) }
  }
  const text = parsed.text
  if (!text) return { ok: false, message: '文档内容为空，无法入库' }

  const title = String(body.title || '').trim() || (fileName ? fileName.replace(/\.[^.]+$/, '') : '未命名文档')
  const chunks = splitIntoChunks(text, 480, 80)
  if (chunks.length === 0) return { ok: false, message: '未能切分出有效文本片段' }

  adapter.db.exec('BEGIN')
  try {
    const info = adapter.db.prepare(
      'INSERT INTO T_MD_KbDoc (title, file_name, file_ext, category, char_count, chunk_count, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)'
    ).run(title, fileName || `${title}.${parsed.ext}`, parsed.ext, category, text.length, chunks.length)
    const docId = Number(info.lastInsertRowid)
    const ins = adapter.db.prepare('INSERT INTO T_MD_KbChunk (doc_id, chunk_index, content, char_count) VALUES (?, ?, ?, ?)')
    for (let i = 0; i < chunks.length; i++) {
      ins.run(docId, i, chunks[i], chunks[i].length)
    }
    adapter.db.exec('COMMIT')
    return { ok: true, id: docId, chunkCount: chunks.length, ...listKbDocs(adapter) }
  } catch (e) {
    try { adapter.db.exec('ROLLBACK') } catch { /* ignore */ }
    return { ok: false, message: String((e && e.message) || e) }
  }
}

export function toggleKbDoc(adapter, id, enabled) {
  const num = Number(id)
  if (!num) return { ok: false, message: '无效的文档 ID' }
  adapter.db.prepare("UPDATE T_MD_KbDoc SET enabled = ?, FModifyTime = datetime('now','localtime') WHERE FID = ?")
    .run(enabled ? 1 : 0, num)
  return { ok: true, ...listKbDocs(adapter) }
}

export function deleteKbDoc(adapter, id) {
  const num = Number(id)
  if (!num) return { ok: false, message: '无效的文档 ID' }
  adapter.db.prepare('DELETE FROM T_MD_KbDoc WHERE FID = ?').run(num)
  return { ok: true, ...listKbDocs(adapter) }
}

export function getKbDocChunks(adapter, docId) {
  const num = Number(docId)
  if (!num) return { ok: false, message: '无效的文档 ID', chunks: [] }
  const chunks = adapter.db.prepare(
    'SELECT FID AS id, chunk_index AS chunkIndex, content, char_count AS charCount FROM T_MD_KbChunk WHERE doc_id = ? ORDER BY chunk_index ASC'
  ).all(num)
  return { ok: true, chunks }
}

const KB_STOPWORDS = new Set(['模具', '怎么', '什么', '一下', '帮我', '请问', '如何', '哪些', '多少', '可以', '需要', '应该', '推荐', '使用'])

function tokenizeQuery(q) {
  const s = String(q || '').toLowerCase().trim()
  if (!s) return []
  const tokens = new Set()
  const enMatches = s.match(/[a-z0-9_.-]{2,}/g) || []
  for (const w of enMatches) tokens.add(w)
  const zhRuns = s.match(/[\u4e00-\u9fa5]{2,}/g) || []
  for (const run of zhRuns) {
    if (!KB_STOPWORDS.has(run)) tokens.add(run)
    for (let i = 0; i <= run.length - 2; i++) {
      const bg = run.slice(i, i + 2)
      if (!KB_STOPWORDS.has(bg)) tokens.add(bg)
    }
  }
  if (tokens.size === 0 && s.length >= 1) tokens.add(s)
  return [...tokens]
}

export function searchKbChunks(adapter, query, topK = 4) {
  const q = String(query || '').trim()
  if (!q) return []
  const tokens = tokenizeQuery(q)
  if (tokens.length === 0) return []

  const rows = adapter.db.prepare(`
    SELECT c.FID AS chunkId, c.doc_id AS docId, c.chunk_index AS chunkIndex, c.content,
           d.title, d.category, d.file_ext AS fileExt
    FROM T_MD_KbChunk c
    JOIN T_MD_KbDoc d ON d.FID = c.doc_id
    WHERE d.enabled = 1
  `).all()

  const qLower = q.toLowerCase()
  const scored = []
  for (const r of rows) {
    const hay = `${r.title} ${r.category} ${r.content}`.toLowerCase()
    let score = 0
    if (hay.includes(qLower)) score += 12
    for (const tk of tokens) {
      if (hay.includes(tk)) {
        score += tk.length >= 3 ? 3 : 1.5
      }
    }
    if (score > 0) {
      scored.push({
        chunkId: r.chunkId,
        docId: r.docId,
        title: r.title,
        category: r.category,
        fileExt: r.fileExt,
        chunkIndex: r.chunkIndex,
        content: r.content,
        score: Number(score.toFixed(1)),
      })
    }
  }
  scored.sort((a, b) => b.score - a.score)
  const topScore = scored[0]?.score || 0
  return scored.filter((x) => x.score >= Math.max(3, topScore * 0.45)).slice(0, topK)
}

/* ==================== Skill 技能驱动 CRUD & 匹配 ==================== */

export function listSkills(adapter, opts = {}) {
  const onlyEnabled = opts.onlyEnabled === true
  const sql = onlyEnabled
    ? 'SELECT FID AS id, name, trigger_keywords AS triggerKeywords, description, prompt_template AS promptTemplate, use_kb AS useKb, use_memory AS useMemory, enabled, is_builtin AS isBuiltin, hit_count AS hitCount, FCreateDate AS createdAt, FModifyTime AS updatedAt FROM T_MD_AiSkill WHERE enabled = 1 ORDER BY hit_count DESC, FID ASC'
    : 'SELECT FID AS id, name, trigger_keywords AS triggerKeywords, description, prompt_template AS promptTemplate, use_kb AS useKb, use_memory AS useMemory, enabled, is_builtin AS isBuiltin, hit_count AS hitCount, FCreateDate AS createdAt, FModifyTime AS updatedAt FROM T_MD_AiSkill ORDER BY enabled DESC, is_builtin DESC, FID ASC'
  const items = adapter.db.prepare(sql).all().map((r) => ({
    ...r,
    useKb: Boolean(r.useKb),
    useMemory: Boolean(r.useMemory),
    enabled: Boolean(r.enabled),
    isBuiltin: Boolean(r.isBuiltin),
  }))
  return { ok: true, items }
}

export function saveSkill(adapter, body = {}) {
  const id = body.id ? Number(body.id) : 0
  const name = String(body.name || '').trim()
  const triggerKeywords = String(body.triggerKeywords || '').trim()
  const description = String(body.description || '').trim()
  const promptTemplate = String(body.promptTemplate || '').trim()
  const useKb = body.useKb === undefined ? 1 : (body.useKb ? 1 : 0)
  const useMemory = body.useMemory === undefined ? 1 : (body.useMemory ? 1 : 0)
  const enabled = body.enabled === undefined ? 1 : (body.enabled ? 1 : 0)

  if (id > 0) {
    if (body.toggleOnly) {
      adapter.db.prepare("UPDATE T_MD_AiSkill SET enabled = ?, FModifyTime = datetime('now','localtime') WHERE FID = ?").run(enabled, id)
    } else {
      if (!name || !promptTemplate) return { ok: false, message: '技能名称和执行指令不能为空' }
      adapter.db.prepare(
        "UPDATE T_MD_AiSkill SET name = ?, trigger_keywords = ?, description = ?, prompt_template = ?, use_kb = ?, use_memory = ?, enabled = ?, FModifyTime = datetime('now','localtime') WHERE FID = ?"
      ).run(name, triggerKeywords, description, promptTemplate, useKb, useMemory, enabled, id)
    }
    return { ok: true, ...listSkills(adapter) }
  }

  if (!name || !promptTemplate) return { ok: false, message: '技能名称和执行指令不能为空' }
  const info = adapter.db.prepare(
    'INSERT INTO T_MD_AiSkill (name, trigger_keywords, description, prompt_template, use_kb, use_memory, enabled, is_builtin) VALUES (?, ?, ?, ?, ?, ?, ?, 0)'
  ).run(name, triggerKeywords, description, promptTemplate, useKb, useMemory, enabled)
  return { ok: true, id: Number(info.lastInsertRowid), ...listSkills(adapter) }
}

export function deleteSkill(adapter, id) {
  const num = Number(id)
  if (!num) return { ok: false, message: '无效的技能 ID' }
  adapter.db.prepare('DELETE FROM T_MD_AiSkill WHERE FID = ?').run(num)
  return { ok: true, ...listSkills(adapter) }
}

export function matchSkill(adapter, question = '', skillId = 0) {
  const skills = listSkills(adapter, { onlyEnabled: true }).items
  if (skills.length === 0) return null
  if (skillId) {
    const exact = skills.find((s) => s.id === Number(skillId))
    if (exact) return exact
  }
  const q = String(question || '').trim().toLowerCase()
  if (!q) return null
  let best = null
  let bestScore = 0
  for (const sk of skills) {
    const kws = String(sk.triggerKeywords || '').split(/[,，\s]+/).map((k) => k.trim().toLowerCase()).filter(Boolean)
    let score = 0
    for (const kw of kws) {
      if (q.includes(kw)) score += kw.length >= 3 ? 3 : 2
    }
    if (q.includes(sk.name.toLowerCase())) score += 5
    if (score > bestScore) {
      bestScore = score
      best = sk
    }
  }
  return bestScore > 0 ? best : null
}

/* ==================== 本地规则分析 + 真实大模型问答（含记忆 & 知识库注入） ==================== */

export function analyzeLocalMolds(adapter, rawQuestion, kbHits = [], matchedSkill = null, memories = []) {
  const q = String(rawQuestion || '').trim()
  const ql = q.toLowerCase()
  const { head: molds } = adapter.listMolds({ pageSize: 10000 })
  const total = molds.length

  const skillBanner = matchedSkill ? `【已触发 Skill：${matchedSkill.name}】\n` : ''
  const memSection = memories.length
    ? `\n\n【已参考用户记忆（${memories.length} 条）】\n` + memories.slice(0, 3).map((m) => `• [${m.category}] ${m.content}`).join('\n')
    : ''
  const kbSection = kbHits.length
    ? `\n\n【知识库参考（命中 ${kbHits.length} 条）】\n` + kbHits.map((k, i) => `${i + 1}. 《${k.title}》：\n${k.content.slice(0, 260)}${k.content.length > 260 ? '…' : ''}`).join('\n\n')
    : ''

  const statusMap = new Map()
  let totalUsedShots = 0
  let lifePctSum = 0
  let lifePctCount = 0
  const maintAlerts = []
  const lifeAlerts = []

  for (const m of molds) {
    const st = String(m['状态'] || '未设置')
    statusMap.set(st, (statusMap.get(st) || 0) + 1)
    totalUsedShots += Number(m['已用模次']) || 0
    if (m['剩余寿命百分比'] != null && m['剩余寿命百分比'] !== '') {
      const pct = Number(m['剩余寿命百分比'])
      if (Number.isFinite(pct)) {
        lifePctSum += pct
        lifePctCount++
        if (pct < 20) lifeAlerts.push(m)
      }
    }
    const leftMaint = m['距下次保养模次']
    const maintCycle = Number(m['保养周期模次']) || 0
    if (leftMaint != null && leftMaint !== '') {
      const lm = Number(leftMaint)
      if (Number.isFinite(lm) && (lm <= 0 || (maintCycle > 0 && lm <= maintCycle * 0.1))) {
        maintAlerts.push(m)
      }
    }
  }

  maintAlerts.sort((a, b) => Number(a['距下次保养模次']) - Number(b['距下次保养模次']))
  lifeAlerts.sort((a, b) => Number(a['剩余寿命百分比']) - Number(b['剩余寿命百分比']))

  const avgLife = lifePctCount > 0 ? Math.round(lifePctSum / lifePctCount) : null
  const statusText = Array.from(statusMap.entries()).map(([k, v]) => `${k} ${v} 副`).join(' · ') || '暂无'

  const usageRows = adapter.db.prepare(`
    SELECT m.FMDNumber AS code, m.FName AS name, SUM(u.delta_shots) AS shots, COUNT(*) AS cnt
    FROM usage_log u
    JOIN T_MD_Mould m ON m.FInterID = u.mold_id AND m.deleted_at IS NULL
    GROUP BY u.mold_id
    ORDER BY shots DESC
    LIMIT 5
  `).all()

  const maintStats = adapter.db.prepare(`
    SELECT log_type AS type, COUNT(*) AS cnt, COALESCE(SUM(cost), 0) AS total_cost
    FROM maintenance_log l
    JOIN T_MD_Mould m ON m.FInterID = l.mold_id AND m.deleted_at IS NULL
    GROUP BY log_type
  `).all()

  const repairTop = adapter.db.prepare(`
    SELECT m.FMDNumber AS code, m.FName AS name, COUNT(*) AS cnt, COALESCE(SUM(l.cost), 0) AS total_cost
    FROM maintenance_log l
    JOIN T_MD_Mould m ON m.FInterID = l.mold_id AND m.deleted_at IS NULL
    WHERE l.log_type = '维修'
    GROUP BY l.mold_id
    ORDER BY cnt DESC, total_cost DESC
    LIMIT 5
  `).all()

  const metrics = [
    { label: '模具总数', value: String(total) },
    { label: '保养预警', value: String(maintAlerts.length), tone: maintAlerts.length > 0 ? 'warn' : 'ok' },
    { label: '寿命<20%', value: String(lifeAlerts.length), tone: lifeAlerts.length > 0 ? 'danger' : 'ok' },
    { label: '平均剩余寿命', value: avgLife != null ? `${avgLife}%` : '-' },
  ]

  const moldBriefLines = molds.slice(0, 40).map((m) =>
    `${m['模具编号']} ${m['模具名称']}｜状态:${m['状态'] || '-'}｜类型:${m['类型'] || '-'}｜库位:${m['库位'] || '-'}｜已用/设计:${fmtNum(m['已用模次'])}/${fmtNum(m['设计寿命模次'])}｜剩余寿命:${fmtPct(m['剩余寿命百分比'])}｜距保养:${m['距下次保养模次'] == null ? '-' : m['距下次保养模次']}`
  )
  const llmContext = [
    `【本地模具总览】共 ${total} 副（${statusText}），累计已用 ${fmtNum(totalUsedShots)} 模次` + (avgLife != null ? `，平均剩余寿命 ${avgLife}%` : '') + '。',
    `保养预警 ${maintAlerts.length} 副；剩余寿命<20% ${lifeAlerts.length} 副。`,
    maintStats.length ? `维护汇总：${maintStats.map((s) => `${s.type}${s.cnt}次(¥${Number(s.total_cost).toFixed(0)})`).join('、')}` : '',
    moldBriefLines.length ? `【模具明细（最多40条）】\n${moldBriefLines.join('\n')}` : '',
  ].filter(Boolean).join('\n')

  const matchedMold = q
    ? molds.find((m) => {
      const code = String(m['模具编号'] || '').toLowerCase()
      const name = String(m['模具名称'] || '').toLowerCase()
      return (code && ql.includes(code)) || (name && name.length >= 2 && ql.includes(name))
    })
    : null

  if (matchedMold) {
    const id = Number(matchedMold['单据内码'])
    const recentLogs = adapter.db.prepare(
      `SELECT log_type, log_date, result, cost, shots_at_log FROM maintenance_log WHERE mold_id = ? ORDER BY log_date DESC, id DESC LIMIT 5`
    ).all(id)
    const lines = [
      `${skillBanner}【${matchedMold['模具编号']} · ${matchedMold['模具名称']}】`,
      `• 状态：${matchedMold['状态'] || '-'} ｜ 类型：${matchedMold['类型'] || '-'} ｜ 库位：${matchedMold['库位'] || '-'}`,
      `• 模次：已用 ${fmtNum(matchedMold['已用模次'])} / 设计寿命 ${fmtNum(matchedMold['设计寿命模次'])} 模（剩余寿命 ${fmtPct(matchedMold['剩余寿命百分比'])}）`,
      `• 保养：距下次保养 ${matchedMold['距下次保养模次'] == null ? '未设置周期' : fmtNum(matchedMold['距下次保养模次']) + ' 模'}`,
    ]
    if (recentLogs.length) {
      lines.push('', '最近维护记录：')
      for (const l of recentLogs) {
        lines.push(`- ${l.log_date} [${l.log_type}] ${l.result || '-'}${Number(l.cost) > 0 ? `（¥${l.cost}）` : ''}`)
      }
    } else {
      lines.push('', '暂无点检/保养/维修记录。')
    }
    return { ok: true, mode: 'local', metrics, llmContext, reply: lines.join('\n') + kbSection + memSection }
  }

  // 若知识库已精准命中且用户并非专门问台账预警/数量，则直接以知识库+记忆为主回答
  const askInventory = /总数|多少副|库存|台账|预警|保养|到期|寿命|健康|排行|费用|在库|清单/i.test(q)
  if (kbHits.length > 0 && !askInventory) {
    return {
      ok: true,
      mode: 'local',
      metrics,
      llmContext,
      reply: `${skillBanner}已为您检索本地知识库（共命中 ${kbHits.length} 条相关规范）并结合个人记忆（${memories.length} 条）：${kbSection}${memSection}`,
    }
  }

  if (total === 0) {
    return {
      ok: true,
      mode: 'local',
      metrics,
      llmContext,
      reply: `${skillBanner}当前本地模具台账暂无数据（0 副模具）。\n\n建议先在「模具管理 → 模具档案」中新增模具，或通过「记模次 / 保养记录」积累运行数据后，我就可以为你分析健康度、寿命预警和维修排行。${kbSection}${memSection}`,
    }
  }

  if (/保养|预警|寿命|到期|健康风险|报警/.test(q) && !/整体|健康度|汇总|概览/.test(q)) {
    const lines = [`${skillBanner}当前共扫描 ${total} 副模具，预警明细如下：`, '']
    lines.push(`1. 保养到期预警（${maintAlerts.length} 副）：`)
    if (maintAlerts.length) {
      for (const m of maintAlerts.slice(0, 8)) {
        const left = Number(m['距下次保养模次'])
        lines.push(`- ${m['模具编号']} ${m['模具名称']}（${m['状态']}）：${left <= 0 ? `已超期 ${fmtNum(Math.abs(left))} 模` : `距保养仅余 ${fmtNum(left)} 模`}`)
      }
    } else {
      lines.push('- 暂无达到保养阈值的模具，周期状态良好。')
    }
    lines.push('', `2. 剩余寿命偏低（<20%，共 ${lifeAlerts.length} 副）：`)
    if (lifeAlerts.length) {
      for (const m of lifeAlerts.slice(0, 8)) {
        lines.push(`- ${m['模具编号']} ${m['模具名称']}：剩余 ${fmtPct(m['剩余寿命百分比'])}（已用 ${fmtNum(m['已用模次'])}/${fmtNum(m['设计寿命模次'])} 模）`)
      }
    } else {
      lines.push('- 暂无剩余寿命低于 20% 的模具。')
    }
    return { ok: true, mode: 'local', metrics, llmContext, reply: lines.join('\n') + kbSection + memSection }
  }

  if (/维修|打次|使用|排行|费用|消耗|高频/.test(q)) {
    const lines = [`${skillBanner}本地使用与维护统计如下：`, '']
    if (maintStats.length) {
      lines.push('1. 维护记录汇总：')
      for (const s of maintStats) {
        lines.push(`- ${s.type}：${s.cnt} 次${Number(s.total_cost) > 0 ? `，累计费用 ¥${Number(s.total_cost).toFixed(2)}` : ''}`)
      }
    } else {
      lines.push('1. 维护记录汇总：暂无点检/保养/维修流水。')
    }
    lines.push('', '2. 高频维修模具 Top 5：')
    if (repairTop.length) {
      for (const r of repairTop) {
        lines.push(`- ${r.code} ${r.name}：维修 ${r.cnt} 次${Number(r.total_cost) > 0 ? `（¥${Number(r.total_cost).toFixed(2)}）` : ''}`)
      }
    } else {
      lines.push('- 暂无维修记录。')
    }
    lines.push('', '3. 累计打次排行 Top 5：')
    if (usageRows.length) {
      for (const u of usageRows) {
        lines.push(`- ${u.code} ${u.name}：记录新增 ${fmtNum(u.shots)} 模（${u.cnt} 次填报）`)
      }
    } else {
      const topByTotal = [...molds].sort((a, b) => (Number(b['已用模次']) || 0) - (Number(a['已用模次']) || 0)).slice(0, 5)
      for (const m of topByTotal) {
        lines.push(`- ${m['模具编号']} ${m['模具名称']}：已用 ${fmtNum(m['已用模次'])} 模`)
      }
    }
    return { ok: true, mode: 'local', metrics, llmContext, reply: lines.join('\n') + kbSection + memSection }
  }

  if (/在库|可用|空闲|生产中|维修中|保养中|报废|清单/.test(q)) {
    const targetStatus = ['在库', '生产中', '保养中', '维修中', '报废'].find((s) => q.includes(s)) || (q.includes('可用') || q.includes('空闲') ? '在库' : '')
    const list = targetStatus ? molds.filter((m) => m['状态'] === targetStatus) : molds
    const lines = [`${skillBanner}${targetStatus ? `状态为「${targetStatus}」的模具共 ${list.length} 副：` : `当前模具台账（共 ${list.length} 副）：`}`, '']
    for (const m of list.slice(0, 12)) {
      lines.push(`- ${m['模具编号']} ${m['模具名称']}｜${m['状态']}${m['库位'] ? `｜库位 ${m['库位']}` : ''}｜剩余寿命 ${fmtPct(m['剩余寿命百分比'])}`)
    }
    if (list.length > 12) lines.push(`…其余 ${list.length - 12} 副可在「模具档案」查看。`)
    return { ok: true, mode: 'local', metrics, llmContext, reply: lines.join('\n') + kbSection + memSection }
  }

  const lines = [
    `${skillBanner}当前本地共有 ${total} 副模具，状态分布：${statusText}。`,
    `累计运行 ${fmtNum(totalUsedShots)} 模次${avgLife != null ? `，平均剩余寿命 ${avgLife}%` : ''}。`,
    '',
    '重点关注建议：',
    maintAlerts.length > 0
      ? `• 有 ${maintAlerts.length} 副模具已临近或超出保养周期（优先安排：${maintAlerts.slice(0, 3).map((m) => m['模具编号']).join('、')}）。`
      : '• 保养周期整体可控，暂无到期预警模具。',
    lifeAlerts.length > 0
      ? `• 有 ${lifeAlerts.length} 副模具剩余寿命低于 20%（关注：${lifeAlerts.slice(0, 3).map((m) => `${m['模具编号']}(${fmtPct(m['剩余寿命百分比'])})`).join('、')}），建议提前评估备模/大修。`
      : '• 全部模具剩余寿命均在安全区间（≥20%）。',
    '• 你可以直接输入模具编号（如「分析 MD-1001」），或点击右上角 ⚙ 接入本地模型（如 Ollama / LM Studio）进行深度推理。',
  ]
  return { ok: true, mode: 'local', metrics, llmContext, reply: lines.join('\n') + kbSection + memSection }
}

function getSetting(adapter, key, fallback = '') {
  try {
    const row = adapter.db.prepare('SELECT value FROM app_setting WHERE key = ?').get(key)
    return row && row.value !== undefined && row.value !== null ? String(row.value) : fallback
  } catch {
    return fallback
  }
}

function setSetting(adapter, key, value) {
  adapter.db.prepare('INSERT INTO app_setting(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value))
}

export function getAiBehaviorSettings(adapter) {
  return {
    ok: true,
    autoMemory: getSetting(adapter, 'ai.autoMemory', '1') !== '0',
    autoKb: getSetting(adapter, 'ai.autoKb', '1') !== '0',
  }
}

export function saveAiBehaviorSettings(adapter, body = {}) {
  if (body.autoMemory !== undefined) setSetting(adapter, 'ai.autoMemory', body.autoMemory ? '1' : '0')
  if (body.autoKb !== undefined) setSetting(adapter, 'ai.autoKb', body.autoKb ? '1' : '0')
  return getAiBehaviorSettings(adapter)
}

function classifyMemoryCategory(text) {
  const s = String(text || '')
  // 偏好句式（以后…优先/默认推荐、我习惯…）优先于参数词判定，避免「以后推荐 TiAlN 涂层刀具」被误分为常用参数
  if (/(以后|以后都|以后统一|下次|默认|我习惯|我平时|我一般|我喜欢|我偏好|请记住|记住)/.test(s) && /(优先|推荐|喜欢|习惯|改用|首选|用)/.test(s)) return '偏好'
  if (/\d+\s*(℃|°C|°|bar|MPa|mm|s|秒|%|模次|万模|吨|T|次|天)|模温|料温|射压|保压|背压|冷却|锁模力|合模|顶针|热流道|H13|S136|P20|718/i.test(s)) return '常用参数'
  if (/预警|提醒|保养|点检|报修|修模|审批|流程|必须|禁止|低于|超过|周期|规范|制度/i.test(s)) return '业务规则'
  return '偏好'
}

export function importMemoriesBulk(adapter, body = {}) {
  const raw = String(body.text || body.content || '').trim()
  if (!raw) return { ok: false, message: '请输入或粘贴要导入的记忆文本' }
  const lines = raw
    .split(/\r?\n+/)
    .map((l) => l.replace(/^\s*(?:[-*•·]|(?:\d+|[一二三四五六七八九十]+)[.、)）])\s*/, '').trim())
    .filter((l) => l.length >= 4 && l.length <= 500)
  if (!lines.length) return { ok: false, message: '未识别到有效的记忆条目（每条需至少 4 个字）' }

  let added = 0
  let skipped = 0
  for (const line of lines.slice(0, 100)) {
    const category = body.category && body.category !== 'auto' ? String(body.category) : classifyMemoryCategory(line)
    const r = saveMemory(adapter, { category, content: line, source: 'import', enabled: true })
    if (r.ok && !r.deduplicated) added++
    else skipped++
  }
  return { ok: true, added, skipped, ...listMemories(adapter) }
}

function buildOfflineChatKb(question, answer, messages = []) {
  const cleanQ = String(question || '').trim()
  const cleanA = String(answer || '').trim()
  let title = ''
  let body = ''
  if (Array.isArray(messages) && messages.length >= 2) {
    const firstUser = messages.find((m) => m && m.role === 'user' && String(m.content || '').trim())
    const baseTitle = String(firstUser?.content || cleanQ || '日常对话经验沉淀').replace(/[？?！!。，,：:\s]+$/g, '').slice(0, 28)
    title = `对话沉淀：${baseTitle}`
    const blocks = []
    for (const m of messages) {
      if (!m || !String(m.content || '').trim()) continue
      const roleLabel = m.role === 'user' ? '【提问】' : '【AI 分析与结论】'
      blocks.push(`${roleLabel}\n${String(m.content).trim()}`)
    }
    body = blocks.join('\n\n')
  } else {
    const baseTitle = (cleanQ || cleanA.split(/\r?\n/)[0] || '日常对话经验沉淀').replace(/[？?！!。，,：:\s]+$/g, '').slice(0, 28)
    title = `对话沉淀：${baseTitle}`
    body = (cleanQ ? `【提问】\n${cleanQ}\n\n` : '') + `【分析结论与经验】\n${cleanA}`
  }
  return { title, content: body }
}

export async function createKbFromChat(adapter, body = {}) {
  const question = String(body.question || '').trim()
  const answer = String(body.answer || '').trim()
  const messages = Array.isArray(body.messages) ? body.messages : []
  const customTitle = String(body.title || '').trim()
  const category = String(body.category || '对话沉淀').trim() || '对话沉淀'
  const skipLlm = body.skipLlm === true

  if (!answer && messages.length < 2) {
    return { ok: false, message: '缺少可沉淀的对话内容' }
  }

  let { title, content } = buildOfflineChatKb(question, answer, messages)
  if (customTitle) title = customTitle

  // 若已配置大模型且非自动静默模式，使用大模型将日常对话提炼为结构化知识文档
  const cfg = getAiCfg(adapter)
  const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(cfg.baseUrl)
  if (!skipLlm && cfg.enabled && cfg.baseUrl && cfg.model && (cfg.apiKey || isLocalEndpoint)) {
    try {
      const distilled = await callOpenAiCompatible(cfg, [
        {
          role: 'system',
          content: '你是制造业模具知识库整理助手。请把下面的日常对话提炼成一份简洁、可复用的知识库经验文档。第一行输出「标题：xxx」（不超过24字），空一行后分点输出：适用场景、核心结论、推荐参数/操作步骤。不要输出多余寒暄。',
        },
        { role: 'user', content: content.slice(0, 6000) },
      ])
      if (distilled.length >= 20) {
        const lines = distilled.split(/\r?\n/)
        const firstLine = lines[0].trim()
        const m = firstLine.match(/^标题[：:]\s*(.+)$/)
        if (m && !customTitle) {
          title = m[1].trim().slice(0, 40)
          content = lines.slice(1).join('\n').trim() || distilled
        } else {
          content = distilled
        }
      }
    } catch { /* fallback to structured offline digest */ }
  }

  // 去重：若同名「对话沉淀」文档已存在，避免重复堆积
  const dup = adapter.db.prepare('SELECT FID, chunk_count FROM T_MD_KbDoc WHERE title = ? AND category = ?').get(title, category)
  if (dup) {
    return { ok: true, id: dup.FID, title, chunkCount: dup.chunk_count, deduplicated: true, ...listKbDocs(adapter) }
  }

  const res = createKbDoc(adapter, {
    title,
    category,
    fileName: `${title}.chat`,
    content,
  })
  if (!res.ok) return res
  return { ...res, title }
}

/** 识别明确表达或日常对话中隐式透露的用户偏好/习惯（对标 WorkBuddy 偏好记忆）。 */
function detectPreferenceMemory(question) {
  const q = String(question || '').trim()
  if (q.length < 4 || q.length > 220) return null
  // 1. 显式记住指令
  if (/^(请|帮我)?(记住|记一下)/i.test(q) || /以后都|默认按|以后统一|下次记得/i.test(q)) {
    const cleaned = q.replace(/^(请|帮我)?(记住|记一下)[：:，,\s]*/i, '').trim()
    if (cleaned.length >= 4) return { content: cleaned, category: classifyMemoryCategory(cleaned), explicit: true }
  }
  // 2. 隐式偏好/习惯表达（即使带问句也提取前/后半句中的偏好声明）
  const clauses = q.split(/[，,。；;！!\n]+/).map((s) => s.trim()).filter((s) => s.length >= 4 && !/[？?]$/.test(s))
  const prefRe = /(我平时|我一般|我习惯|我常用|我主要|我负责|我们车间|我们产线|我喜欢|我偏好|优先用|优先推荐|不要推荐|别推荐|回复请|请用表格|简洁一点|常用参数|一般用)/i
  for (const cl of clauses) {
    if (prefRe.test(cl)) {
      return { content: cl, category: classifyMemoryCategory(cl), explicit: false }
    }
  }
  if (!/[？?]/.test(q) && prefRe.test(q)) {
    return { content: q, category: classifyMemoryCategory(q), explicit: false }
  }
  return null
}

/** 智能知识拣选：过滤闲聊、无结论回复及离线纯知识库复述，仅自动沉淀高价值增量经验。 */
function shouldAutoDistillKb(question, reply, { mode = 'local', kbHits = [] } = {}) {
  const q = String(question || '').trim()
  const a = String(reply || '').trim()
  if (q.length < 6 || a.length < 100) return false
  // 1. 过滤无结论 / 拒答 / 异常回落
  if (/暂无数据|暂未返回|无法判断|无法确定|无法回答|请提供更多|请补充信息|调用失败|大模型调用异常|未配置大模型/i.test(a)) return false
  // 2. 离线模式下若只是复述已有知识库原文，无新知识增量，不重复入库（手动点击「+ 沉淀为知识库」仍可保存）
  if (mode === 'local' && kbHits.length > 0 && a.includes('【知识库参考')) return false
  // 3. 离线模式仅在用户附带了新资料/附件或给出新经验结论时自动沉淀，普通台账概览不自动入库
  if (mode === 'local' && !/【附件：|经验|总结|处理方案|排查步骤/i.test(q)) return false
  // 4. 必须同时具备：业务领域相关性 + 可落地的结构化/数值价值
  const domainRe = /注塑|模具|模温|料温|射压|保压|背压|合模|锁模|修模|顶针|滑块|斜顶|热流道|流道|浇口|排气|披锋|飞边|缩水|拉伤|拉白|粘模|保养|点检|寿命|模次|参数|故障|排查|维修|钢材|H13|S136|P20|规范|工艺/i
  if (!domainRe.test(q) || !domainRe.test(a)) return false
  const hasNumbers = /\d+\s*(℃|°C|°|bar|MPa|mm|s|秒|%|模次|万模|吨|小时|天|次)/i.test(a)
  const hasSteps = (a.match(/(?:^|\n)\s*(?:\d+[.、]|[一二三四五]、|[-•*]\s)/g) || []).length >= 2
  const hasConclusion = /建议|步骤|方案|原因|处理措施|结论|推荐/i.test(a)
  return hasNumbers || (hasSteps && hasConclusion)
}

async function callOpenAiCompatible(cfg, messages) {
  const endpoint = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const headers = { 'content-type': 'application/json' }
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 30000)
  try {
    const rsp = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: ac.signal,
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.35,
        messages,
      }),
    })
    if (!rsp.ok) throw new Error(`HTTP ${rsp.status}`)
    const data = await rsp.json()
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content
    if (!content) throw new Error('模型返回内容为空')
    return String(content).trim()
  } finally {
    clearTimeout(timer)
  }
}

export async function analyzeWithAi(adapter, body = {}) {
  const question = String(body.question || body.prompt || '').trim()
  const useSkill = body.useSkill !== false
  const skillId = body.skillId ? Number(body.skillId) : 0
  const prefs = getAiBehaviorSettings(adapter)
  const reqUseMemory = body.useMemory !== false
  const reqUseKb = body.useKb !== false
  const autoExtractMemory = reqUseMemory && (body.autoExtractMemory !== undefined ? Boolean(body.autoExtractMemory) : prefs.autoMemory)
  const autoDistillKb = reqUseKb && (body.autoKb !== undefined ? Boolean(body.autoKb) : prefs.autoKb)

  // 纯记忆设定指令（如「记住以后优先按 H13 钢材规范推荐保养周期」）
  const isPureMemoryCmd = reqUseMemory && (/^(请|帮我)?(记住|记一下|以后都|我习惯|默认按)/i.test(question) && !/[？?]/.test(question))
  if (isPureMemoryCmd) {
    const det = detectPreferenceMemory(question)
    const prefText = det?.content || question
    const prefCat = det?.category || '偏好'
    const saved = saveMemory(adapter, { category: prefCat, content: prefText, source: 'chat', enabled: true })
    return {
      ok: true,
      mode: 'memory',
      reply: `✅ 已为您记住该偏好（${prefCat}）：「${prefText}」。\n后续在 AI 工作台对话与模具分析建议中会自动遵循此记忆。`,
      matchedSkill: null,
      citations: { memories: [], kbChunks: [] },
      extractedMemory: saved.ok && !saved.deduplicated ? { category: prefCat, content: prefText } : null,
      autoKbDoc: null,
    }
  }

  const matchedSkill = useSkill ? matchSkill(adapter, question, skillId) : null
  const useMemory = body.useMemory !== false && (!matchedSkill || matchedSkill.useMemory)
  const useKb = body.useKb !== false && (!matchedSkill || matchedSkill.useKb)
  const history = Array.isArray(body.history) ? body.history.slice(-8) : []

  const memories = useMemory ? listMemories(adapter, { onlyEnabled: true }).items.slice(0, 25) : []
  const kbHits = useKb && question ? searchKbChunks(adapter, question, 4) : []
  
  if (memories.length > 0) {
    // 本次回答挂载了记忆即计一次引用（覆盖本地降级与大模型两条路径）
    try {
      const upd = adapter.db.prepare('UPDATE T_MD_AiMemory SET hit_count = hit_count + 1 WHERE FID = ?')
      for (const m of memories) upd.run(m.id)
    } catch { /* ignore */ }
  }

  if (matchedSkill) {
    try { adapter.db.prepare('UPDATE T_MD_AiSkill SET hit_count = hit_count + 1 WHERE FID = ?').run(matchedSkill.id) } catch { /* ignore */ }
  }

  let extractedMemory = null
  if (autoExtractMemory && question) {
    const det = detectPreferenceMemory(question)
    if (det && det.content) {
      const saved = saveMemory(adapter, { category: det.category, content: det.content, source: 'auto', enabled: true })
      if (saved.ok && !saved.deduplicated) extractedMemory = { category: det.category, content: det.content }
    }
  }

  const skillSummary = matchedSkill ? { id: matchedSkill.id, name: matchedSkill.name, description: matchedSkill.description } : null
  const local = analyzeLocalMolds(adapter, question, kbHits, matchedSkill, memories)
  const cfg = getAiCfg(adapter)

  const citations = {
    memories: memories.map((m) => ({ id: m.id, category: m.category, content: m.content })),
    kbChunks: kbHits,
  }

  if (cfg.enabled && cfg.baseUrl && cfg.model && question) {
    const sysParts = [
      '你是制造业个人版「M10 AI模具管理（个人版）」的智能助手。请严格基于下方提供的本地真实模具台账数据、知识库与用户长期记忆进行分析，不要编造未提供的数据；回答简洁清晰、分点给出可落地的排查或保养建议。',
    ]
    if (matchedSkill) {
      sysParts.push(`【当前激活技能 Skill：${matchedSkill.name}】\n${matchedSkill.promptTemplate}`)
    }
    sysParts.push(local.llmContext)
    if (memories.length > 0) {
      sysParts.push('【用户长期记忆（请遵循用户的偏好与约定）】\n' + memories.map((m, i) => `${i + 1}. [${m.category}] ${m.content}`).join('\n'))
    }
    if (kbHits.length > 0) {
      sysParts.push(
        '【本地知识库检索参考（回答如引用了以下资料，请顺带标明文档名）】\n' +
        kbHits.map((k, i) => `[${i + 1}] 文档《${k.title}》(${k.category})：\n${k.content}`).join('\n\n')
      )
    }

    const messages = [{ role: 'system', content: sysParts.join('\n\n') }]
    for (const h of history) {
      if (h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string' && h.content.trim()) {
        messages.push({ role: h.role, content: h.content.trim() })
      }
    }
    messages.push({ role: 'user', content: question })

    try {
      const llmReply = await callOpenAiCompatible(cfg, messages)
      let autoKbDoc = null
      if (autoDistillKb && useKb && shouldAutoDistillKb(question, llmReply, { mode: 'llm', kbHits })) {
        const kbRes = await createKbFromChat(adapter, { question, answer: llmReply, skipLlm: true })
        if (kbRes.ok && !kbRes.deduplicated) autoKbDoc = { id: kbRes.id, title: kbRes.title, chunkCount: kbRes.chunkCount }
      }
      return {
        ok: true,
        mode: 'llm',
        model: cfg.model,
        metrics: local.metrics,
        reply: llmReply,
        matchedSkill: skillSummary,
        citations,
        extractedMemory,
        autoKbDoc,
      }
    } catch (e) {
      return {
        ok: true,
        mode: 'local',
        metrics: local.metrics,
        reply: `（注：本地模型 ${cfg.model} 调用失败：${String((e && e.message) || e)}，已自动回落本地规则分析）\n\n${local.reply}`,
        matchedSkill: skillSummary,
        citations,
        extractedMemory,
        autoKbDoc: null,
      }
    }
  }

  let autoKbDoc = null
  if (autoDistillKb && useKb && shouldAutoDistillKb(question, local.reply, { mode: 'local', kbHits })) {
    const kbRes = await createKbFromChat(adapter, { question, answer: local.reply, skipLlm: true })
    if (kbRes.ok && !kbRes.deduplicated) autoKbDoc = { id: kbRes.id, title: kbRes.title, chunkCount: kbRes.chunkCount }
  }

  return {
    ok: true,
    mode: 'local',
    metrics: local.metrics,
    reply: local.reply,
    matchedSkill: skillSummary,
    citations,
    extractedMemory,
    autoKbDoc,
  }
}

function readJsonBody(req, res, cb, limit = 1024 * 1024) {
  let size = 0
  let aborted = false
  const chunks = []
  req.on('data', (c) => {
    if (aborted) return
    size += c.length
    if (size > limit) {
      aborted = true
      res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, message: '请求体过大' }))
      return
    }
    chunks.push(c)
  })
  req.on('end', () => {
    if (aborted) return
    let body = {}
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { body = {} }
    cb(body)
  })
}

const sendJson = (res, obj) => {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}


export async function testAiConnection(body) {
  const b = body && typeof body === 'object' ? body : {}
  const modelName = String(b.model || '').trim()
  const rawUrl = String(b.baseUrl || 'http://127.0.0.1:11434/v1').trim().replace(/\/+$/, '')
  const key = String(b.apiKey || '').trim()
  if (!modelName) return { ok: false, msg: '请先填写模型名称' }
  const endpoint = /\/chat\/completions$/i.test(rawUrl)
    ? rawUrl
    : /\/v\d+$/i.test(rawUrl)
      ? `${rawUrl}/chat/completions`
      : `${rawUrl}/v1/chat/completions`
  const t0 = Date.now()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12000)
  try {
    const headers = { 'Content-Type': 'application/json' }
    if (key) headers['Authorization'] = `Bearer ${key}`
    const rsp = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: ctrl.signal,
      body: JSON.stringify({
        model: modelName,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 8,
        stream: false,
      }),
    })
    const ms = Date.now() - t0
    if (rsp.ok) {
      return { ok: true, ms, msg: `连接成功（${ms}ms）` }
    }
    let detail = ''
    try {
      const j = await rsp.json()
      detail = (j && j.error && j.error.message) || (j && j.message) || ''
    } catch {}
    return { ok: false, status: rsp.status, msg: `连接失败 (${rsp.status})${detail ? '：' + String(detail).slice(0, 80) : ''}` }
  } catch (e) {
    const errMsg = e && e.name === 'AbortError'
      ? '连接超时（12秒），请检查接口地址或网络'
      : `请求失败：${String((e && e.message) || e).slice(0, 80)}`
    return { ok: false, msg: errMsg }
  } finally {
    clearTimeout(timer)
  }
}

export function registerAiRoutes(routes, adapter, prefix) {
  routes[`${prefix}/ai-config`] = (req, res) => {
    if (req.method === 'GET') {
      const cfg = getAiCfg(adapter)
      sendJson(res, { ok: true, enabled: cfg.enabled, baseUrl: cfg.baseUrl, model: cfg.model, hasKey: !!cfg.apiKey })
      return
    }
    if (req.method === 'POST') {
      readJsonBody(req, res, (body) => {
        const next = saveAiCfg(adapter, body)
        sendJson(res, { ok: true, enabled: next.enabled, baseUrl: next.baseUrl, model: next.model, hasKey: !!next.apiKey })
      })
      return
    }
    res.writeHead(405, { allow: 'GET, POST' })
    res.end()
  }

  routes[`${prefix}/ai-test`] = (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    readJsonBody(req, res, async (body) => {
      try {
        sendJson(res, await testAiConnection(body))
      } catch (e) {
        sendJson(res, { ok: false, msg: String((e && e.message) || e) })
      }
    })
  }

  routes[`${prefix}/ai-analyze`] = (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    readJsonBody(req, res, async (body) => {
      try {
        sendJson(res, await analyzeWithAi(adapter, body))
      } catch (e) {
        sendJson(res, { ok: false, message: String((e && e.message) || e) })
      }
    })
  }

  routes[`${prefix}/ai-memory`] = (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'DELETE') {
      if (u.searchParams.get('all') === '1') { sendJson(res, clearMemories(adapter)); return }
      sendJson(res, deleteMemory(adapter, u.searchParams.get('id')))
      return
    }
    if (req.method === 'POST') {
      readJsonBody(req, res, (b) => {
        if (b && b.action === 'delete') { sendJson(res, deleteMemory(adapter, b.id)); return }
        if (b && b.action === 'clear') { sendJson(res, clearMemories(adapter)); return }
        if (b && b.action === 'import') { sendJson(res, importMemoriesBulk(adapter, b)); return }
        sendJson(res, saveMemory(adapter, b))
      })
      return
    }
    sendJson(res, listMemories(adapter))
  }

  routes[`${prefix}/ai-prefs`] = (req, res) => {
    if (req.method === 'POST') {
      readJsonBody(req, res, (b) => {
        sendJson(res, saveAiBehaviorSettings(adapter, b))
      })
      return
    }
    sendJson(res, getAiBehaviorSettings(adapter))
  }

  routes[`${prefix}/ai-memory/import`] = (req, res) => {
    readJsonBody(req, res, (b) => {
      sendJson(res, importMemoriesBulk(adapter, b))
    }, 5 * 1024 * 1024)
  }

  routes[`${prefix}/ai-kb/from-chat`] = (req, res) => {
    readJsonBody(req, res, async (b) => {
      try {
        sendJson(res, await createKbFromChat(adapter, b))
      } catch (e) {
        sendJson(res, { ok: false, message: String((e && e.message) || e) })
      }
    }, 5 * 1024 * 1024)
  }

  routes[`${prefix}/ai-kb`] = (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'DELETE') {
      sendJson(res, deleteKbDoc(adapter, u.searchParams.get('id')))
      return
    }
    if (req.method === 'POST') {
      readJsonBody(req, res, (b) => {
        if (b && b.action === 'toggle') { sendJson(res, toggleKbDoc(adapter, b.id, b.enabled)); return }
        if (b && b.action === 'delete') { sendJson(res, deleteKbDoc(adapter, b.id)); return }
        sendJson(res, createKbDoc(adapter, b))
      }, 20 * 1024 * 1024)
      return
    }
    sendJson(res, listKbDocs(adapter))
  }

  routes[`${prefix}/ai-kb/chunks`] = (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    sendJson(res, getKbDocChunks(adapter, u.searchParams.get('id')))
  }

  routes[`${prefix}/ai-kb/search`] = (req, res) => {
    readJsonBody(req, res, (b) => {
      sendJson(res, { ok: true, items: searchKbChunks(adapter, b.query || b.q || '', Number(b.topK) || 5) })
    })
  }

  routes[`${prefix}/ai-skill`] = (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'DELETE') {
      sendJson(res, deleteSkill(adapter, u.searchParams.get('id')))
      return
    }
    if (req.method === 'POST') {
      readJsonBody(req, res, (b) => {
        if (b && b.action === 'delete') { sendJson(res, deleteSkill(adapter, b.id)); return }
        sendJson(res, saveSkill(adapter, b))
      })
      return
    }
    sendJson(res, listSkills(adapter))
  }
}
