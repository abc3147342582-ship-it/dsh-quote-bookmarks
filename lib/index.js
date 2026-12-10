/**
 * dsh-quote-bookmarks — 宿主半区（Node 侧）。
 *
 * 职责：把浏览器半区提交的「划选书签」落盘成一条条 Markdown，并给浏览器
 * 半区提供同源 HTTP 路由读取 / 新增 / 删除。
 *
 *   /dsh-quote-bookmarks/info            GET   → 当前落盘目录
 *   /dsh-quote-bookmarks/list?sessionId= GET   → 书签列表（按创建时间倒序）
 *   /dsh-quote-bookmarks/add             POST  → 新增一条（同位置同文本自动去重）
 *   /dsh-quote-bookmarks/remove          POST  → 删除一条
 *
 * 路由刻意不放在 /api 前缀下：那一整段被 dsh-client-connection 的 cookie
 * 校验与 RPC 分发独占，未注册的 /api/* 一律 404。
 *
 * 不做的事：不注册工具、不写会话事件、不碰提示词，对模型完全无影响。
 *
 * @module dsh-quote-bookmarks
 */
import { readFile, writeFile, readdir, rm, mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'

export const name = 'quote-bookmarks'
export const inject = ['webServer']

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const CONFIG_FILE = join(DSH_HOME, 'storages', 'quote-bookmarks-config.json')
const DEFAULT_DIR = join(DSH_HOME, 'storages', 'quote-bookmarks')

/** 落盘目录设置；缺省 <DSH_HOME>/storages/quote-bookmarks。 */
const config = { dir: DEFAULT_DIR }

/** 单条引用文本上限，防止整篇回答被误选拖垮面板。 */
const MAX_QUOTE = 2000

async function loadConfig() {
  try {
    const parsed = JSON.parse(await readFile(CONFIG_FILE, 'utf8'))
    if (parsed && typeof parsed.dir === 'string' && parsed.dir.trim() !== '') {
      config.dir = resolve(parsed.dir.trim())
    }
  } catch {
    /* 没有配置文件就用默认目录 */
  }
}

function bookmarksDir() {
  return config.dir
}

/** 把任意文本压成安全的文件名片段（Windows 非法字符全部替换）。 */
function safeName(value, max) {
  return String(value || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max === undefined ? 40 : max)
}

function makeId(sessionId, anchorKey, quote) {
  return createHash('sha1')
    .update(String(sessionId) + '\u0000' + String(anchorKey) + '\u0000' + String(quote))
    .digest('hex')
    .slice(0, 12)
}

function stamp(date) {
  const at = date === undefined ? new Date() : date
  const pad = (n) => String(n).padStart(2, '0')
  return (
    String(at.getFullYear()) +
    pad(at.getMonth() + 1) +
    pad(at.getDate()) +
    '-' +
    pad(at.getHours()) +
    pad(at.getMinutes()) +
    pad(at.getSeconds())
  )
}

/** 拆出 frontmatter 与正文；没有 frontmatter 时 fm 为空串。 */
function splitFrontmatter(raw) {
  const match = String(raw || '').match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  return match ? { fm: match[1], body: match[2] } : { fm: '', body: String(raw || '') }
}

function fmGet(fm, key) {
  const match = fm.match(new RegExp('^' + key + ':[ \\t]*(.*)$', 'm'))
  if (!match) return ''
  let value = match[1].trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      value = JSON.parse(value)
    } catch {
      value = value.slice(1, -1)
    }
  }
  return value
}

function parseBookmark(fileName, raw) {
  const parts = splitFrontmatter(raw)
  const fm = parts.fm
  const quote = String(fmGet(fm, 'quote') || '')
  const note = String(fmGet(fm, 'note') || '')
  const bodyText = parts.body.replace(/\s+/g, ' ').trim()
  return {
    file: fileName,
    id: String(fmGet(fm, 'id') || fileName.replace(/\.md$/i, '')),
    title: String(fmGet(fm, 'title') || safeName(quote, 24) || '书签'),
    created: String(fmGet(fm, 'created') || ''),
    sessionId: String(fmGet(fm, 'sessionId') || ''),
    anchorKey: String(fmGet(fm, 'anchorKey') || ''),
    quote: quote,
    prefix: String(fmGet(fm, 'prefix') || ''),
    suffix: String(fmGet(fm, 'suffix') || ''),
    note: note,
    excerpt: bodyText.slice(0, 160)
  }
}

async function listBookmarks(sessionId) {
  const dir = bookmarksDir()
  let names
  try {
    names = (await readdir(dir)).filter((entry) => /\.md$/i.test(entry))
  } catch {
    return []
  }
  const out = []
  for (const fileName of names) {
    try {
      const bookmark = parseBookmark(fileName, await readFile(join(dir, fileName), 'utf8'))
      if (sessionId && bookmark.sessionId !== sessionId) continue
      out.push(bookmark)
    } catch {
      /* 跳过不可读的文件 */
    }
  }
  out.sort((a, b) => String(b.created).localeCompare(String(a.created)))
  return out
}

async function addBookmark(payload) {
  const quote = String(payload.quote || '').trim().slice(0, MAX_QUOTE)
  if (quote === '') return { ok: false, error: 'empty-quote' }

  const sessionId = String(payload.sessionId || '')
  const anchorKey = String(payload.anchorKey || '')

  // 去重：同会话、同一行、同一段原文视为同一条书签，直接返回已有记录。
  const existingList = await listBookmarks(sessionId)
  const duplicate = existingList.find(function (entry) {
    return entry.anchorKey === anchorKey && entry.quote === quote
  })
  if (duplicate !== undefined) return { ok: true, duplicated: true, bookmark: duplicate }

  const note = String(payload.note || '').trim()
  const title =
    safeName(quote.replace(/[#>*`\[\]()]/g, ' ').replace(/\s+/g, ' '), 30) || '引用书签'
  const id = makeId(sessionId, anchorKey, quote)
  const created = new Date().toISOString()

  const frontmatter = [
    '---',
    'title: ' + JSON.stringify(title),
    'created: ' + created,
    'source: dsh',
    'id: ' + id,
    'sessionId: ' + sessionId,
    'anchorKey: ' + JSON.stringify(anchorKey),
    'quote: ' + JSON.stringify(quote),
    'prefix: ' + JSON.stringify(String(payload.prefix || '').slice(-60)),
    'suffix: ' + JSON.stringify(String(payload.suffix || '').slice(0, 60)),
    'note: ' + JSON.stringify(note),
    '---',
    ''
  ].join('\n')

  const content = frontmatter + '\n# ' + title + '\n\n> ' + quote.replace(/\n+/g, '\n> ') + '\n'
  const fileName = stamp() + '-' + id + '.md'
  await mkdir(bookmarksDir(), { recursive: true })
  await writeFile(join(bookmarksDir(), fileName), content, 'utf8')
  return { ok: true, bookmark: parseBookmark(fileName, content) }
}

async function removeBookmark(fileName) {
  const safe = String(fileName || '').replace(/\.{2,}/g, '').replace(/[\\/]/g, '')
  if (safe === '') return { ok: false, error: 'no-file' }
  await rm(join(bookmarksDir(), safe), { force: true })
  return { ok: true }
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

async function readJsonBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
  }
  return raw === '' ? {} : JSON.parse(raw)
}

export function apply(ctx) {
  const routes = [
    {
      kind: 'exact',
      path: '/dsh-quote-bookmarks/info',
      handler: async (req, res) => {
        sendJson(res, 200, { ok: true, dir: bookmarksDir() })
      }
    },
    {
      kind: 'exact',
      path: '/dsh-quote-bookmarks/list',
      handler: async (req, res) => {
        try {
          const url = new URL(req.url || '/', 'http://dsh.internal')
          const sessionId = url.searchParams.get('sessionId') || ''
          sendJson(res, 200, { ok: true, bookmarks: await listBookmarks(sessionId) })
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      }
    },
    {
      kind: 'exact',
      path: '/dsh-quote-bookmarks/add',
      handler: async (req, res) => {
        try {
          const result = await addBookmark(await readJsonBody(req))
          sendJson(res, result.ok ? 200 : 400, result)
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      }
    },
    {
      kind: 'exact',
      path: '/dsh-quote-bookmarks/remove',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req)
          sendJson(res, 200, await removeBookmark(body.file))
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String((error && error.message) || error) })
        }
      }
    }
  ]

  const disposers = routes.map((route) => ctx.webServer.register(route))
  ctx.effect(
    () => () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* 已释放 */
        }
      }
    },
    'dsh-quote-bookmarks: routes'
  )
}

await loadConfig()
