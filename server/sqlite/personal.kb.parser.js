// server/sqlite/personal.kb.parser.js —— 零外部依赖多格式文档文本提取与切片
// 支持：txt / md / csv / tsv / json / xml / html / log / yaml / sql / docx / xlsx / pptx / pdf
import { inflateRawSync, inflateSync } from 'node:zlib'

function decodeTextBuffer(buf) {
  if (!buf || buf.length === 0) return ''
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8')
  }
  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le')
  }
  const utf8 = buf.toString('utf8')
  // 若出现大量替换字符且系统支持 gbk，回退 TextDecoder('gbk')
  const badCount = (utf8.match(/\uFFFD/g) || []).length
  if (badCount > 3) {
    try {
      return new TextDecoder('gbk').decode(buf)
    } catch { /* ignore */ }
  }
  return utf8
}

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
}

/** 轻量 ZIP 解析器（读取本地文件或中央目录，零外部依赖支持 docx/xlsx/pptx）。 */
function extractZipEntries(buf) {
  const entries = new Map()
  // 查找 End of Central Directory (0x06054b50)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('无效的压缩文档格式（未找到 ZIP 目录）')

  const totalEntries = buf.readUInt16LE(eocd + 10)
  let cdOffset = buf.readUInt32LE(eocd + 16)

  for (let idx = 0; idx < totalEntries && cdOffset + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) break
    const method = buf.readUInt16LE(cdOffset + 10)
    const compSize = buf.readUInt32LE(cdOffset + 20)
    const nameLen = buf.readUInt16LE(cdOffset + 28)
    const extraLen = buf.readUInt16LE(cdOffset + 30)
    const commentLen = buf.readUInt16LE(cdOffset + 32)
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42)
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8')
    cdOffset += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/') || localHeaderOffset + 30 > buf.length) continue
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen
    const slice = buf.subarray(dataStart, dataStart + compSize)
    try {
      const data = method === 0 ? slice : method === 8 ? inflateRawSync(slice) : null
      if (data) entries.set(name, data)
    } catch { /* ignore broken entry */ }
  }
  return entries
}

function parseDocx(buf) {
  const entries = extractZipEntries(buf)
  const parts = []
  const targets = [...entries.keys()]
    .filter((k) => /^word\/(document|header\d*|footer\d*)\.xml$/i.test(k))
    .sort((a, b) => (a === 'word/document.xml' ? -1 : b === 'word/document.xml' ? 1 : a.localeCompare(b)))

  for (const name of targets) {
    const xml = entries.get(name).toString('utf8')
    const paras = xml.split(/<\/w:p>/i)
    for (const p of paras) {
      const texts = []
      const re = /<w:t[^>]*>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/gi
      let m
      while ((m = re.exec(p)) !== null) {
        if (m[1] !== undefined) texts.push(decodeXmlEntities(m[1]))
        else if (/w:tab/i.test(m[0])) texts.push('\t')
        else texts.push('\n')
      }
      const line = texts.join('').trim()
      if (line) parts.push(line)
    }
  }
  return parts.join('\n')
}

function parseXlsx(buf) {
  const entries = extractZipEntries(buf)
  const shared = []
  const ssBuf = entries.get('xl/sharedStrings.xml')
  if (ssBuf) {
    const ssXml = ssBuf.toString('utf8')
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi
    let sm
    while ((sm = siRe.exec(ssXml)) !== null) {
      const tRe = /<t[^>]*>([\s\S]*?)<\/t>/gi
      let tm
      const segs = []
      while ((tm = tRe.exec(sm[1])) !== null) segs.push(decodeXmlEntities(tm[1]))
      shared.push(segs.join(''))
    }
  }

  const sheets = [...entries.keys()]
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

  const out = []
  for (const sName of sheets) {
    const xml = entries.get(sName).toString('utf8')
    const sheetRows = []
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi
    let rm
    while ((rm = rowRe.exec(xml)) !== null) {
      const cells = []
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/gi
      let cm
      while ((cm = cellRe.exec(rm[1])) !== null) {
        const attrs = cm[1]
        const body = cm[2]
        const tMatch = /\bt="([^"]+)"/i.exec(attrs)
        const cellType = tMatch ? tMatch[1] : ''
        if (cellType === 'inlineStr') {
          const isMatch = /<t[^>]*>([\s\S]*?)<\/t>/i.exec(body)
          if (isMatch) cells.push(decodeXmlEntities(isMatch[1]))
        } else {
          const vMatch = /<v[^>]*>([\s\S]*?)<\/v>/i.exec(body)
          if (vMatch) {
            const raw = vMatch[1]
            if (cellType === 's') {
              const idx = parseInt(raw, 10)
              cells.push(shared[idx] !== undefined ? shared[idx] : '')
            } else {
              cells.push(decodeXmlEntities(raw))
            }
          }
        }
      }
      const line = cells.map((c) => String(c).trim()).filter(Boolean).join(' | ')
      if (line) sheetRows.push(line)
    }
    if (sheetRows.length > 0) {
      out.push(`[工作表 ${sName.replace(/^.*\//, '').replace('.xml', '')}]\n${sheetRows.join('\n')}`)
    }
  }
  return out.join('\n\n')
}

function parsePptx(buf) {
  const entries = extractZipEntries(buf)
  const slides = [...entries.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const out = []
  for (const s of slides) {
    const xml = entries.get(s).toString('utf8')
    const lines = []
    const re = /<a:t[^>]*>([\s\S]*?)<\/a:t>/gi
    let m
    while ((m = re.exec(xml)) !== null) {
      const t = decodeXmlEntities(m[1]).trim()
      if (t) lines.push(t)
    }
    if (lines.length) out.push(lines.join('\n'))
  }
  return out.join('\n\n')
}

function decodePdfLiteral(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '\\' && i + 1 < raw.length) {
      const nxt = raw[++i]
      if (nxt === 'n') out += '\n'
      else if (nxt === 'r') out += '\r'
      else if (nxt === 't') out += '\t'
      else if (nxt === 'b') out += '\b'
      else if (nxt === 'f') out += '\f'
      else if (/[0-7]/.test(nxt)) {
        let oct = nxt
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i]
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1])) oct += raw[++i]
        out += String.fromCharCode(parseInt(oct, 8))
      } else {
        out += nxt
      }
    } else {
      out += ch
    }
  }
  return out
}

function decodePdfHex(hex) {
  const clean = hex.replace(/\s+/g, '')
  if (clean.length >= 4 && clean.toUpperCase().startsWith('FEFF')) {
    let s = ''
    for (let i = 4; i + 3 < clean.length; i += 4) {
      s += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16))
    }
    return s
  }
  let s = ''
  for (let i = 0; i + 1 < clean.length; i += 2) {
    const code = parseInt(clean.slice(i, i + 2), 16)
    if (code >= 32 || code === 10 || code === 13 || code === 9) s += String.fromCharCode(code)
  }
  return s
}

function extractTextFromPdfStream(str) {
  const chunks = []
  const btRe = /BT\b([\s\S]*?)ET\b/g
  let bm
  while ((bm = btRe.exec(str)) !== null) {
    const block = bm[1]
    const tjRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|<([0-9a-fA-F\s]+)>\s*Tj|\[([\s\S]*?)\]\s*TJ/g
    let tm
    const lineParts = []
    while ((tm = tjRe.exec(block)) !== null) {
      if (tm[1] !== undefined) lineParts.push(decodePdfLiteral(tm[1]))
      else if (tm[2] !== undefined) lineParts.push(decodePdfHex(tm[2]))
      else if (tm[3] !== undefined) {
        const arrRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9a-fA-F\s]+)>/g
        let am
        while ((am = arrRe.exec(tm[3])) !== null) {
          if (am[1] !== undefined) lineParts.push(decodePdfLiteral(am[1]))
          else if (am[2] !== undefined) lineParts.push(decodePdfHex(am[2]))
        }
      }
    }
    const line = lineParts.join('').trim()
    if (line) chunks.push(line)
  }
  return chunks.join('\n')
}

function parsePdf(buf) {
  const raw = buf.toString('latin1')
  const texts = []
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  let m
  while ((m = streamRe.exec(raw)) !== null) {
    const startIdx = Math.max(0, m.index - 220)
    const dict = raw.slice(startIdx, m.index)
    const streamBuf = Buffer.from(m[1], 'latin1')
    let contentStr = ''
    if (/\/FlateDecode/i.test(dict)) {
      try {
        contentStr = inflateSync(streamBuf).toString('latin1')
      } catch {
        try { contentStr = inflateRawSync(streamBuf).toString('latin1') } catch { continue }
      }
    } else if (!/\/Filter/i.test(dict)) {
      contentStr = m[1]
    }
    if (contentStr && contentStr.includes('BT')) {
      const t = extractTextFromPdfStream(contentStr)
      if (t) texts.push(t)
    }
  }
  if (texts.length === 0 && raw.includes('BT')) {
    const t = extractTextFromPdfStream(raw)
    if (t) texts.push(t)
  }
  return texts.join('\n').replace(/[^\S\r\n]+/g, ' ').trim()
}

export function extractDocumentText({ fileName = '', content = '', fileBase64 = '' }) {
  const ext = String(fileName.split('.').pop() || (content ? 'txt' : '')).toLowerCase()
  if (content && !fileBase64) {
    return { ext: ext || 'txt', text: String(content).trim() }
  }
  if (!fileBase64) return { ext: ext || 'txt', text: '' }
  const b64 = String(fileBase64).replace(/^data:[^;]+;base64,/, '')
  const buf = Buffer.from(b64, 'base64')

  let text = ''
  if (ext === 'docx') {
    text = parseDocx(buf)
  } else if (ext === 'xlsx' || ext === 'xlsm') {
    text = parseXlsx(buf)
  } else if (ext === 'pptx') {
    text = parsePptx(buf)
  } else if (ext === 'pdf') {
    text = parsePdf(buf)
    if (!text) {
      throw new Error('未能从该 PDF 中提取到文本（可能是纯扫描图片或加密 PDF），请尝试粘贴文字或上传可复制文本的文档')
    }
  } else if (ext === 'html' || ext === 'htm' || ext === 'xml') {
    text = decodeTextBuffer(buf)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  } else if (ext === 'json') {
    const raw = decodeTextBuffer(buf)
    try { text = JSON.stringify(JSON.parse(raw), null, 2) } catch { text = raw }
  } else {
    text = decodeTextBuffer(buf)
  }
  return { ext: ext || 'txt', text: String(text || '').trim() }
}

/** 按段落优先、固定大小+重叠切片（默认每片 480 字、重叠 80 字）。 */
export function splitIntoChunks(text, chunkSize = 480, overlap = 80) {
  const clean = String(text || '').replace(/\r\n/g, '\n').trim()
  if (!clean) return []
  const paras = clean.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
  const chunks = []
  let buf = ''

  const pushBuf = (s) => {
    const trimmed = s.trim()
    if (trimmed) chunks.push(trimmed)
  }

  for (const p of paras) {
    if (buf.length + p.length + 1 <= chunkSize) {
      buf = buf ? `${buf}\n${p}` : p
      continue
    }
    if (buf) {
      pushBuf(buf)
      const tail = buf.slice(Math.max(0, buf.length - overlap))
      buf = tail
    }
    if (p.length <= chunkSize) {
      buf = buf ? `${buf}\n${p}` : p
    } else {
      let pos = 0
      while (pos < p.length) {
        const end = Math.min(p.length, pos + chunkSize)
        const slice = p.slice(pos, end)
        pushBuf(buf && pos === 0 ? `${buf}\n${slice}`.slice(0, chunkSize) : slice)
        buf = ''
        if (end >= p.length) break
        pos += Math.max(1, chunkSize - overlap)
      }
    }
  }
  if (buf) pushBuf(buf)
  return chunks
}
