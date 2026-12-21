const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const express = require('express')
const multer = require('multer')
const { Marked } = require('marked')
const config = require('./lib/config')
const users = require('./lib/users')
const issues = require('./lib/issues')
const ai = require('./lib/ai')
const translations = require('./lib/translations')
const mailer = require('./lib/mailer')
const sso = require('./lib/sso')
const tenants = require('./lib/tenants')
const { setSession, clearSession, sessionMiddleware } = require('./lib/session')

if (config.ssoKey && config.ssoKey.length < 32) {
  console.error('TICKETS_SSO_KEY must have 32+ chars. Generate one with: openssl rand -base64 48')
  process.exit(1)
}

if (config.apiKey && config.apiKey.length < 32) {
  console.error('TICKETS_API_KEY must have 32+ chars. Generate one with: openssl rand -base64 48')
  process.exit(1)
}

if (!config.sessionSecret || config.sessionSecret.length < 32) {
  console.error('SESSION_SECRET must be set (32+ chars). Generate one with: openssl rand -hex 32')
  process.exit(1)
}

for (const dir of [config.issuesDir, config.uploadsDir, config.translationsDir, config.tmpDir]) fs.mkdirSync(dir, { recursive: true })

// --- Markdown: raw HTML is escaped, only safe links, no remote images ---------
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const safeHref = (href) => (/^(https?:|mailto:|#)/i.test(href || '') ? href : null)
const ATTACHMENT_URL = /^\/api\/issues\/\d{3,}\/files\/[a-f0-9]{24}\.[a-z0-9]+$/
const markdown = new Marked({
  renderer: {
    html({ text }) { return escapeHtml(text) },
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens)
      const safe = ATTACHMENT_URL.test(href || '') ? href : safeHref(href)
      return safe ? `<a href="${escapeHtml(safe)}" rel="noopener noreferrer nofollow" target="_blank">${label}</a>` : label
    },
    // Only the ticket's own attachments (see inlineAttachments); no remote images.
    image({ href, text }) {
      if (!ATTACHMENT_URL.test(href || '')) return escapeHtml(text)
      const src = escapeHtml(href)
      return `<a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="${escapeHtml(text)}" loading="lazy"></a>`
    },
  },
})

// --- Uploads -------------------------------------------------------------------
const ALLOWED_UPLOADS = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain', '.md': 'text/plain', '.log': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.doc': 'application/msword', '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.odt': 'application/vnd.oasis.opendocument.text', '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
}
const extOf = (name) => path.extname(String(name || '')).toLowerCase()

const upload = multer({
  storage: multer.diskStorage({
    destination: config.tmpDir,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex')),
  }),
  limits: { fileSize: config.upload.maxFileMb * 1024 * 1024, files: config.upload.maxFiles, fields: 5, fieldSize: 100 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_UPLOADS[extOf(file.originalname)]) return cb(null, true)
    cb(Object.assign(new Error(`File type not allowed: ${file.originalname}`), { status: 400 }))
  },
})

// A Markdown image whose file name is one of the ticket's image attachments shows
// that attachment, wherever the path points (e.g. img/013/list.png from the team's
// local issues).
function inlineAttachments(issue, md) {
  return md.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, href) => {
    let name
    try { name = decodeURIComponent(href.split('/').pop()) } catch { return m }
    const att = issue.attachments.find((a) => a.name === name && (ALLOWED_UPLOADS[extOf(a.file)] || '').startsWith('image/'))
    return att ? `![${alt}](/api/issues/${issue.id}/files/${att.file})` : m
  })
}

// files/<stored name> (how messages list their files, see issues.fileRefs) points to
// that attachment of this ticket.
function linkFiles(issue, md) {
  return md.replace(/\]\(files\/([a-f0-9]{24}\.[a-z0-9]+)\)/g, (m, file) =>
    (issue.attachments.some((a) => a.file === file) ? `](/api/issues/${issue.id}/files/${file})` : m))
}

const renderText = (issue, md) => markdown.parse(inlineAttachments(issue, linkFiles(issue, md)))

// The sections shown as the conversation, not in the ticket body (English and Catalan headings).
const CHAT_SECTIONS = ['Original report', 'Conversation', 'Informe original', 'Conversa']
function withoutChat(body) {
  const { top, sections } = issues.splitBody(body)
  return issues.joinBody(top, sections.filter((x) => !CHAT_SECTIONS.includes(x.heading)))
}

// Original report + Conversation, as chat messages. Usernames (emails) are not shown
// to others; `mine` and `team` (an admin, or the team's API) are enough to draw them.
function chatMessages(issue, viewer) {
  const all = users.load()
  const teamNames = new Set([API_ACTOR.name, ...all.filter((u) => u.role === 'admin').map((u) => u.name)])
  const isTeam = (username, name) => (username ? all.some((u) => u.username === username && u.role === 'admin') : teamNames.has(name))
  const messages = []
  const original = issues.originalReport(issue.body)
  if (original) {
    const author = users.find(issue.author)
    messages.push({ name: author ? author.name : issue.author || API_ACTOR.name, date: issue.created, time: null, ai: false, mine: issue.author === viewer.username, team: false, first: true, html: renderText(issue, original) })
  }
  for (const m of issues.parseConversation(issue.body)) {
    messages.push({ name: m.ai ? 'IA' : m.name, date: m.date, time: m.time, ai: m.ai, mine: Boolean(m.username) && m.username === viewer.username, team: !m.ai && isTeam(m.username, m.name), html: renderText(issue, m.text) })
  }
  return messages
}

// Files a message already shows: the Adjunts list leaves them out.
function filesInChat(issue) {
  const text = [issues.originalReport(issue.body) || '', ...issues.parseConversation(issue.body).map((m) => m.text)].join('\n')
  return new Set([...text.matchAll(/\]\(files\/([a-f0-9]{24}\.[a-z0-9]+)\)/g)].map((m) => m[1]))
}

function sendAttachment(res, issue, name) {
  const att = issue.attachments.find((a) => a.file === name)
  if (!att || !/^[a-f0-9]{24}\.[a-z0-9]+$/.test(att.file)) return res.status(404).end()
  const type = ALLOWED_UPLOADS[extOf(att.file)] || 'application/octet-stream'
  const inline = type.startsWith('image/') || type === 'application/pdf'
  res.setHeader('Content-Type', type)
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox")
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(att.name)}`)
  res.setHeader('Cache-Control', 'private, max-age=3600')
  res.sendFile(path.join(config.uploadsDir, issue.id, att.file), (err) => { if (err && !res.headersSent) res.status(404).end() })
}

function cleanupTmp(files) {
  for (const f of files || []) fs.rm(f.path, { force: true }, () => {})
}

// Keeps the original name for display only; never used as a path.
function displayName(name) {
  // multer decodes names as latin1
  const utf8 = Buffer.from(name, 'latin1').toString('utf8')
  return utf8.replace(/[\u0000-\u001f\u007f/\\]/g, '_').slice(0, 120)
}

// --- Login rate limiting (in memory) ------------------------------------------
const failures = new Map()
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_MAX_FAILURES = 8

const SSO_MAX_FAILURES = 30 // per IP; several users may share an office IP

function loginBlocked(key, max = LOGIN_MAX_FAILURES) {
  const entry = failures.get(key)
  if (!entry || entry.until < Date.now()) { failures.delete(key); return false }
  return entry.count >= max
}

function loginFailed(key) {
  const entry = failures.get(key)
  if (!entry || entry.until < Date.now()) failures.set(key, { count: 1, until: Date.now() + LOGIN_WINDOW_MS })
  else entry.count++
}

// --- App -----------------------------------------------------------------------
const app = express()
app.disable('x-powered-by')
if (config.trustProxy) app.set('trust proxy', 1)

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  if (config.production) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  next()
})

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }))
// The same issue with its Catalan title, for the emails.
const inCatalan = (issue, ca) => issue && ca && { ...issue, title: ca.title }

// --- API for the team's tooling (projectes/issues sync) ------------------------
// Authorization: Bearer <TICKETS_API_KEY>. Tickets travel as whole .md files, the
// same format as projectes/issues. Mounted before the session/CSRF middleware: a
// browser never sends this header on its own.
const sameSecret = (a, b) => {
  const h = (s) => crypto.createHash('sha256').update(String(s)).digest()
  return crypto.timingSafeEqual(h(a), h(b))
}

const apiV1 = express.Router()
apiV1.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  const key = `api|${req.ip}`
  if (loginBlocked(key)) return res.status(429).json({ error: 'Too many attempts. Try again later.' })
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '')
  if (!config.apiKey || !m || !sameSecret(m[1], config.apiKey)) {
    loginFailed(key)
    return res.status(401).json({ error: config.apiKey ? 'Invalid API key' : 'API off (no TICKETS_API_KEY)' })
  }
  next()
})
apiV1.use(express.json({ limit: '500kb' }))

const slugOf = (body) => (typeof body.slug === 'string' ? body.slug : undefined)

// Every ticket, private ones included, with the hash of its file.
apiV1.get('/issues', (req, res) => {
  res.json({ issues: issues.list().map((i) => ({ ...i, ...issues.raw(i.id), markdown: undefined })) })
})

apiV1.get('/issues/:id', (req, res) => {
  const issue = issues.raw(req.params.id)
  if (!issue) return res.status(404).json({ error: 'Not found' })
  res.json(issue)
})

// New ticket with the next free id: { markdown, slug? }. No emails.
apiV1.post('/issues', async (req, res) => {
  const id = await issues.createRaw((req.body || {}).markdown, { slug: slugOf(req.body || {}) })
  res.status(201).json(issues.raw(id))
})

// Create or replace ticket :id: { markdown, slug? }. Send If-Match: <hash> from the last
// read, or If-None-Match: * to only create. A status or visibility change emails the
// author and admins, as when it's changed on the site.
apiV1.put('/issues/:id', async (req, res) => {
  const before = await issues.putRaw(req.params.id, (req.body || {}).markdown, {
    slug: slugOf(req.body || {}),
    ifMatch: req.headers['if-match'],
    ifNoneMatch: req.headers['if-none-match'],
  })
  res.status(before ? 200 : 201).json(issues.raw(req.params.id))
  if (before) {
    const after = issues.get(req.params.id)
    const ca = inCatalan(after, translations.cached(after))
    mailer.changed(inCatalan(before, translations.cached(before)), ca, API_ACTOR)
    // A reply the team wrote in the file reaches the people of the ticket, as one written on the site.
    for (const m of newMessages(before, after)) {
      const author = (m.username && users.find(m.username)) || { username: m.username || API_ACTOR.username, name: m.name }
      mailer.followUp(ca, author, m.text.replace(/!?\[([^\]]*)\]\(files\/[^)]+\)/g, '[$1]'))
    }
  }
})

// Messages added at the end of the Conversation (not AI replies); none if earlier ones changed.
function newMessages(before, after) {
  const old = issues.parseConversation(before.body)
  const now = issues.parseConversation(after.body)
  const same = (a, b) => a.date === b.date && a.name === b.name && a.text === b.text
  if (now.length <= old.length || !old.every((m, i) => same(m, now[i]))) return []
  return now.slice(old.length).filter((m) => !m.ai)
}

// Attach files: multipart `files`. Only the frontmatter's attachments change.
apiV1.post('/issues/:id/files', upload.array('files'), async (req, res) => {
  const files = req.files || []
  try {
    if (!issues.get(req.params.id)) return res.status(404).json({ error: 'Not found' })
    if (!files.length) return res.status(400).json({ error: 'No files' })
    const attachments = describeFiles(files)
    storeFiles(req.params.id, files, attachments)
    await issues.addAttachments(req.params.id, attachments)
    res.status(201).json(issues.raw(req.params.id))
  } finally {
    cleanupTmp(files)
  }
})

apiV1.get('/issues/:id/files/:file', (req, res) => {
  const issue = issues.get(req.params.id)
  if (!issue) return res.status(404).end()
  sendAttachment(res, issue, req.params.file)
})

apiV1.use((req, res) => res.status(404).json({ error: 'Not found' }))
// eslint-disable-next-line no-unused-vars
apiV1.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(400).json({ error: `Upload error: ${err.message}` })
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message })
  console.error(err)
  res.status(500).json({ error: 'Internal error' })
})

app.use('/api/v1', apiV1)

app.use('/api', express.json({ limit: '20kb' }))
app.use('/api', sessionMiddleware)

// CSRF: the session cookie is SameSite=Strict, and every state-changing request
// must come from our own JS (custom header + same Origin when the browser sends it).
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD'].includes(req.method)) return next()
  const origin = req.headers.origin
  let sameOrigin = true
  if (origin) { try { sameOrigin = new URL(origin).host === req.headers.host } catch { sameOrigin = false } }
  if (req.headers['x-requested-with'] !== 'tickets' || !sameOrigin) {
    return res.status(403).json({ error: 'Forbidden' })
  }
  next()
})
app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next() })

const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Not logged in' }))
const isAdmin = (user) => user.role === 'admin'
// Public tickets can be read by every user; only the author or an admin can change one.
// The people a ticket is shared with can read it and add information, not change it.
// The identity is the e-mail, and an instance's admin sets her users' e-mails
// freely: a session from instance A only reaches the tickets of A (or without
// an instance), so A can't read B's tickets through a user with the e-mail of
// someone of B (issues/402).
const sameTenant = (user, issue) => !user.tenant || !issue.tenant || issue.tenant === user.tenant
const canEdit = (user, issue) => isAdmin(user) || (issue.author === user.username && sameTenant(user, issue))
const isSharedWith = (user, issue) => (issue.sharedWith || []).includes(user.username) && sameTenant(user, issue)
const canReply = (user, issue) => canEdit(user, issue) || isSharedWith(user, issue)
const canSee = (user, issue) => canReply(user, issue) || issue.public === true

// Who changes tickets through /api/v1 (in emails, and as the author of the team's own issues).
const API_ACTOR = { username: 'api', name: 'Equip ESSTRAPIS' }

// Who it's shared with is only shown to the author and admins; others just see that it is.
function forViewer(user, issue) {
  const author = users.find(issue.author)
  const { sharedWith, ...rest } = issue
  return {
    ...rest,
    authorName: author ? author.name : issue.author || API_ACTOR.name,
    shared: sharedWith.length > 0,
    ...(canEdit(user, issue) ? { sharedWith } : {}),
  }
}

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {}
  const key = `${req.ip}|${String(username || '').toLowerCase()}`
  if (loginBlocked(key)) return res.status(429).json({ error: 'Too many attempts. Try again later.' })
  const user = users.authenticate(username, password)
  if (!user) {
    loginFailed(key)
    return res.status(401).json({ error: 'Wrong username or password' })
  }
  failures.delete(key)
  setSession(res, user)
  res.json({ user: users.publicUser(user) })
})

// SSO from an ESSTRAPIS instance: /sso?token=<encrypted token> (see lib/sso.js)
const ssoFailedPage = `<!doctype html><html lang="ca"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Accés no vàlid</title><link rel="stylesheet" href="/style.css"><main><section class="card narrow"><h1>Enllaç d'accés no vàlid</h1><p class="muted">L'enllaç ha caducat o ja s'ha fet servir. Torna-hi des d'ESSTRAPIS o entra amb el teu usuari.</p><p><a href="/">Ves a l'inici</a></p></section></main></html>`

app.get('/sso', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  const fail = (reason) => {
    console.warn(`[sso] rejected (${req.ip}): ${reason}`)
    loginFailed(`sso|${req.ip}`)
    res.status(401).type('html').send(ssoFailedPage)
  }
  if (loginBlocked(`sso|${req.ip}`, SSO_MAX_FAILURES)) return res.status(429).type('html').send(ssoFailedPage)
  if (!config.ssoKey) return fail('SSO is off (no TICKETS_SSO_KEY)')
  let payload
  let user
  try {
    payload = sso.readInstanceToken({ master: config.ssoKey, token: req.query.token, sharedKeyAllowed: config.ssoSharedKeyAllowed })
    if (!sso.consumeNonce(payload.nonce, payload.exp)) throw new Error('token already used')
    if (!tenants.seen(payload.tenant, payload.tenantName)) throw new Error(`tenant ${payload.tenant} is disabled`)
    user = users.ssoLogin({ email: payload.email, name: payload.name, tenant: payload.tenant })
  } catch (err) {
    return fail(err.message)
  }
  setSession(res, user, payload.tenant)
  // Redirect so the token leaves the address bar and history.
  res.redirect(303, '/#/')
})

app.post('/api/logout', (req, res) => {
  clearSession(res)
  res.json({ ok: true })
})

// The user's own settings: { emails: boolean } turns notification emails on or off.
app.patch('/api/me', requireUser, (req, res) => {
  const { emails } = req.body || {}
  if (typeof emails !== 'boolean') return res.status(400).json({ error: 'Nothing to change' })
  res.json({ user: users.publicUser(users.setEmails(req.user.username, emails)) })
})

app.get('/api/me', requireUser, (req, res) => {
  res.json({ user: users.publicUser(req.user), statuses: issues.STATUSES, closed: issues.CLOSED, types: issues.TYPES, priorities: issues.PRIORITIES, upload: { ...config.upload, extensions: Object.keys(ALLOWED_UPLOADS) } })
})

// For the admins' share picker: users with an email address, enabled.
app.get('/api/users', requireUser, (req, res) => {
  if (!isAdmin(req.user)) return res.status(403).json({ error: 'Admins only' })
  const list = users.load().filter((u) => !u.disabled && users.isEmail(u.username)).map((u) => ({ username: u.username, name: u.name }))
  res.json({ users: list.sort((a, b) => a.name.localeCompare(b.name, 'ca')) })
})

app.get('/api/issues', requireUser, (req, res) => {
  const list = issues.list().filter((i) => canSee(req.user, i)).map((i) => ({ ...forViewer(req.user, i), title: translations.title(i) }))
  res.json({ issues: list })
})

// Shown in Catalan; the file stays in English. Admins also get the English original.
// A missing translation doesn't hold the page: the English text comes back at once with
// translating: true, and the client asks again with ?wait=1 for the Catalan version.
app.get('/api/issues/:id', requireUser, async (req, res) => {
  const issue = issues.get(req.params.id)
  if (!issue || !canSee(req.user, issue)) return res.status(404).json({ error: 'Not found' })
  const ca = await translations.ensure(issue, req.query.wait ? config.ai.translateWaitMs : 0)
  const { body, ...rest } = issue
  const shown = filesInChat(issue)
  res.json({
    issue: {
      ...forViewer(req.user, rest),
      attachments: issue.attachments.map((a) => ({ ...a, inChat: shown.has(a.file) })),
      title: ca.title,
      canEdit: canEdit(req.user, issue),
      canReply: canReply(req.user, issue),
      html: renderText(issue, withoutChat(ca.body)),
      messages: chatMessages(issue, req.user),
      translated: ca.translated,
      translating: Boolean(ca.pending),
      ...(ca.translated && isAdmin(req.user) ? { original: { title: issue.title, html: renderText(issue, withoutChat(body)) } } : {}),
    },
  })
})

// Caps AI calls per user (new tickets + follow-ups), so a leaked account can't burn the z.ai quota.
const created = new Map()
const MAX_ISSUES_PER_HOUR = 30
const TOO_MANY = 'Too many AI requests in the last hour. Try again later.'
function aiAllowed(user) {
  const recent = (created.get(user.username) || []).filter((t) => t > Date.now() - 3600 * 1000)
  if (recent.length >= MAX_ISSUES_PER_HOUR) return false
  created.set(user.username, [...recent, Date.now()])
  return true
}
function creationAllowed(req, res, next) {
  if (!aiAllowed(req.user)) return res.status(429).json({ error: TOO_MANY })
  next()
}
// Plain messages don't call the AI, but they still store files: a looser cap.
const posted = new Map()
const MAX_MESSAGES_PER_HOUR = 120
function messageAllowed(user) {
  const recent = (posted.get(user.username) || []).filter((t) => t > Date.now() - 3600 * 1000)
  if (recent.length >= MAX_MESSAGES_PER_HOUR) return false
  posted.set(user.username, [...recent, Date.now()])
  return true
}

function readText(req) {
  const text = typeof req.body.text === 'string' ? req.body.text.trim() : ''
  if (text.length < 2 || text.length > 20000) throw Object.assign(new Error('Write between 2 and 20000 characters'), { status: 400 })
  return text
}

function describeFiles(files) {
  return files.map((f) => ({
    file: `${crypto.randomBytes(12).toString('hex')}${extOf(f.originalname)}`,
    name: displayName(f.originalname),
    size: f.size,
  }))
}

function storeFiles(id, files, attachments) {
  const dir = path.join(config.uploadsDir, id)
  fs.mkdirSync(dir, { recursive: true })
  files.forEach((f, i) => fs.renameSync(f.path, path.join(dir, attachments[i].file)))
}

app.post('/api/issues', requireUser, creationAllowed, upload.array('files'), async (req, res) => {
  const files = req.files || []
  try {
    const text = readText(req)
    if (text.length < 10) return res.status(400).json({ error: 'Write at least 10 characters' })
    const draft = await ai.draftIssue(text, files)
    const attachments = describeFiles(files)
    const isPublic = req.body.public === 'true'
    const id = await issues.create({ draft, originalText: text, author: req.user, attachments, isPublic })
    storeFiles(id, files, attachments)
    res.status(201).json({ id, ai: draft.ai })
    const issue = issues.get(id)
    translations.ensure(issue).then((ca) => mailer.created(inCatalan(issue, ca), req.user))
  } finally {
    cleanupTmp(files)
  }
})

// A message in the ticket's conversation. With ai (the default) the AI rewrites the
// ticket from it and replies; with ai=false it's a plain message (e.g. the team answering).
app.post('/api/issues/:id/messages', requireUser, upload.array('files'), async (req, res) => {
  const files = req.files || []
  try {
    const issue = issues.get(req.params.id)
    if (!issue || !canSee(req.user, issue)) return res.status(404).json({ error: 'Not found' })
    if (!canReply(req.user, issue)) return res.status(403).json({ error: 'Only the author or an admin can change this ticket' })
    const useAi = req.body.ai !== 'false'
    if (!messageAllowed(req.user) || (useAi && !aiAllowed(req.user))) return res.status(429).json({ error: TOO_MANY })
    const text = readText(req)
    let draft = null
    let reply = ''
    if (useAi) {
      const current = `Type: ${issue.type} · Priority: ${issue.priority} · Project: ${issue.project || '-'}\n\n${issue.body}`
      ;({ draft, reply } = await ai.reviseIssue(current, text, files))
    }
    const attachments = describeFiles(files)
    const updated = await issues.addFollowUp(issue.id, { draft, message: text, reply, author: req.user, attachments, useAi })
    storeFiles(issue.id, files, attachments)
    res.status(201).json({ ai: Boolean(draft), reply })
    translations.ensure(updated).then((ca) => mailer.followUp(inCatalan(updated, ca), req.user, text, reply, attachments.length))
  } finally {
    cleanupTmp(files)
  }
})

app.patch('/api/issues/:id', requireUser, async (req, res) => {
  const issue = issues.get(req.params.id)
  if (!issue || !canSee(req.user, issue)) return res.status(404).json({ error: 'Not found' })
  if (!canEdit(req.user, issue)) return res.status(403).json({ error: 'Only the author or an admin can change this ticket' })
  const { status, public: isPublic, sharedWith } = req.body || {}
  if (status !== undefined && !issues.STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' })
  if (isPublic !== undefined && typeof isPublic !== 'boolean') return res.status(400).json({ error: 'Invalid visibility' })
  if (sharedWith !== undefined && !isAdmin(req.user)) return res.status(403).json({ error: 'Only an admin can share this ticket' })
  if (status === undefined && isPublic === undefined && sharedWith === undefined) return res.status(400).json({ error: 'Nothing to change' })
  let updated
  try {
    updated = await issues.update(issue.id, { status, public: isPublic, sharedWith }, req.user)
  } catch (err) {
    return res.status(400).json({ error: err.message })
  }
  res.json({ ok: true })
  mailer.changed(inCatalan(issue, translations.cached(issue)), inCatalan(updated, translations.cached(updated)), req.user)
})

app.get('/api/issues/:id/files/:file', requireUser, (req, res) => {
  const issue = issues.get(req.params.id)
  if (!issue || !canSee(req.user, issue)) return res.status(404).end()
  sendAttachment(res, issue, req.params.file)
})

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }))

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(400).json({ error: `Upload error: ${err.message}` })
  if (err.status && err.status < 500) return res.status(err.status).json({ error: err.message })
  console.error(err)
  res.status(500).json({ error: 'Internal error' })
})

if (require.main === module) {
  app.listen(config.port, config.host, () => {
    console.log(`Tickets listening on http://${config.host}:${config.port}`)
    if (!mailer.enabled()) console.log('Email notifications off (no SMTP_HOST)')
    else mailer.ready().then((ok) => ok && console.log(`Email notifications on (SMTP ${config.smtp.host} verified)`))
  })
}

module.exports = app
