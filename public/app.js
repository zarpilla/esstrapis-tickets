'use strict'

const LABELS = {
  todo: 'Pendent', queued: 'En cua', 'in-progress': 'En procés', blocked: 'Bloquejat', review: 'En revisió', done: 'Fet', wontfix: 'Descartat',
  bug: 'Error', improvement: 'Millora', suggestion: 'Suggeriment',
  low: 'Baixa', medium: 'Mitjana', high: 'Alta', urgent: 'Urgent',
}
const label = (k) => LABELS[k] || k || ''

let session = null // { user, statuses, closed, types, priorities, upload }
const view = document.getElementById('view')

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    credentials: 'same-origin',
    headers: { 'X-Requested-With': 'tickets', ...(options.json ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    body: options.json ? JSON.stringify(options.json) : options.body,
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401 && path !== '/login') { session = null; render(); throw new Error('Sessió caducada') }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`)
  return data
}

function mount(id) {
  view.replaceChildren(document.getElementById(id).content.cloneNode(true))
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v
    else node.setAttribute(k, v)
  }
  node.append(...children.filter((c) => c != null))
  return node
}

const badge = (prefix, value) => el('span', { class: `badge ${prefix}-${value}` }, label(value))

function showError(form, err) {
  const p = form.querySelector('.error')
  p.textContent = err ? err.message : ''
  p.hidden = !err
}

// Files to send with a form: picked, pasted (Ctrl+V) or dropped onto it, shown as
// thumbnails that can be removed before sending.
function filePicker(form) {
  const input = form.querySelector('input[type=file]')
  const list = form.querySelector('.pending-files')
  const { extensions, maxFiles, maxFileMb } = session.upload
  input.accept = extensions.join(',')
  let files = []
  let urls = []
  const draw = () => {
    urls.forEach((u) => URL.revokeObjectURL(u))
    urls = []
    list.replaceChildren(...files.map((f, i) => {
      let thumb = null
      if (f.type.startsWith('image/')) {
        const url = URL.createObjectURL(f)
        urls.push(url)
        thumb = el('img', { src: url, alt: '' })
      }
      const remove = el('button', { type: 'button', class: 'chip-remove', title: `Treu ${f.name}`, 'aria-label': `Treu ${f.name}` }, '×')
      remove.addEventListener('click', () => { files.splice(i, 1); draw() })
      return el('li', { class: thumb ? 'pending image' : 'pending' }, thumb, el('span', { class: 'name' }, f.name), remove)
    }))
    list.hidden = !files.length
  }
  let pasted = 0
  const add = (incoming) => {
    showError(form)
    for (let f of incoming) {
      // Screenshots pasted from the clipboard come as "image.png": give each its own name.
      if (!f.name || /^image\.\w+$/.test(f.name)) {
        const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')
        f = new File([f], `captura-${++pasted}.${ext}`, { type: f.type })
      }
      const ext = `.${f.name.split('.').pop().toLowerCase()}`
      if (!extensions.includes(ext)) { showError(form, new Error(`No es pot adjuntar «${f.name}»: tipus de fitxer no permès.`)); continue }
      if (f.size > maxFileMb * 1024 * 1024) { showError(form, new Error(`«${f.name}» fa més de ${maxFileMb} MB.`)); continue }
      if (files.length >= maxFiles) { showError(form, new Error(`Com a màxim ${maxFiles} fitxers per missatge.`)); break }
      files.push(f)
    }
    draw()
  }
  input.addEventListener('change', () => { add([...input.files]); input.value = '' })
  form.addEventListener('paste', (e) => {
    const pastedFiles = [...(e.clipboardData?.files || [])]
    if (!pastedFiles.length) return
    e.preventDefault()
    add(pastedFiles)
  })
  form.addEventListener('dragover', (e) => {
    if (![...e.dataTransfer.types].includes('Files')) return
    e.preventDefault()
    form.classList.add('dragging')
  })
  form.addEventListener('dragleave', (e) => { if (!form.contains(e.relatedTarget)) form.classList.remove('dragging') })
  form.addEventListener('drop', (e) => {
    form.classList.remove('dragging')
    if (!e.dataTransfer.files.length) return
    e.preventDefault()
    add([...e.dataTransfer.files])
  })
  // Ctrl+Enter (Cmd+Enter) sends.
  form.querySelector('textarea').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit() }
  })
  return {
    appendTo(data) { for (const f of files) data.append('files', f, f.name) },
    clear() { files = []; draw() },
  }
}

// --- Views ---------------------------------------------------------------------
function renderLogin() {
  mount('tpl-login')
  const form = document.getElementById('login-form')
  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    showError(form)
    try {
      await api('/login', { method: 'POST', json: Object.fromEntries(new FormData(form)) })
      await loadSession()
      render()
    } catch (err) { showError(form, err) }
  })
}

async function renderHome() {
  mount('tpl-home')
  const form = document.getElementById('new-form')
  const hint = form.querySelector('.hint')
  const picker = filePicker(form)
  hint.textContent = `Fins a ${session.upload.maxFiles} fitxers de ${session.upload.maxFileMb} MB: imatges, PDF, text, Office/LibreOffice.`

  form.addEventListener('submit', async (e) => {
    e.preventDefault()
    showError(form)
    const button = form.querySelector('button[type=submit]')
    button.disabled = true
    button.textContent = 'Redactant el tiquet…'
    try {
      const data = new FormData(form)
      picker.appendTo(data)
      const { id } = await api('/issues', { method: 'POST', body: data })
      location.hash = `#/issue/${id}`
    } catch (err) {
      showError(form, err)
    } finally {
      button.disabled = false
      button.textContent = 'Envia'
    }
  })

  const filter = document.getElementById('filter')
  filter.append(el('optgroup', { label: 'Per estat' }, ...session.statuses.map((s) => el('option', { value: `status:${s}` }, label(s)))))
  const byType = document.getElementById('filter-type')
  byType.append(...session.types.map((t) => el('option', { value: t }, label(t))))
  const byPriority = document.getElementById('filter-priority')
  byPriority.append(...session.priorities.map((p) => el('option', { value: p }, label(p))))
  // Each filter remembers its choice; an unknown stored value falls back to the default.
  const filters = [[filter, 'filter', 'open'], [byType, 'filter-type', ''], [byPriority, 'filter-priority', '']]
  for (const [select, key, fallback] of filters) {
    try { select.value = localStorage.getItem(key) || fallback } catch { /* storage blocked */ }
    if (select.selectedIndex < 0) select.value = fallback
  }

  const { issues } = await api('/issues')
  const draw = () => {
    for (const [select, key] of filters) {
      try { localStorage.setItem(key, select.value) } catch { /* storage blocked */ }
    }
    const isClosed = (i) => session.closed.includes(i.status)
    const f = filter.value
    const shown = issues.filter((i) => (f === 'all' || (f.startsWith('status:') ? i.status === f.slice(7) : (f === 'closed') === isClosed(i)))
      && (!byType.value || i.type === byType.value)
      && (!byPriority.value || i.priority === byPriority.value))
    document.getElementById('list').replaceChildren(...shown.map((i) => el('tr', {},
      el('td', {}, i.id),
      el('td', {}, el('a', { href: `#/issue/${i.id}` }, i.title || '(sense títol)'),
        i.public ? el('span', { class: 'badge public', title: 'Visible per a tots els usuaris' }, 'Públic') : null,
        i.shared ? el('span', { class: 'badge shared', title: i.sharedWith ? `Compartit amb ${i.sharedWith.join(', ')}` : 'Compartit amb tu' }, 'Compartit') : null),
      el('td', {}, badge('t', i.type)),
      el('td', {}, el('span', { class: `status s-${i.status}` }, label(i.status))),
      el('td', {}, badge('p', i.priority)),
      el('td', {}, i.authorName),
      el('td', { class: 'nowrap' }, i.updated || ''),
    )))
    document.getElementById('empty').hidden = shown.length > 0
    document.getElementById('count').textContent = shown.length === issues.length ? `(${shown.length})` : `(${shown.length} de ${issues.length})`
  }
  for (const [select] of filters) select.addEventListener('change', draw)
  draw()
}

function drawMessages(issue) {
  const list = document.getElementById('messages')
  if (!issue.messages.length) {
    list.replaceChildren(el('li', { class: 'muted empty' }, 'Encara no hi ha cap missatge.'))
    return
  }
  list.replaceChildren(...issue.messages.map((m) => {
    const kind = m.ai ? 'ai' : m.mine ? 'mine' : m.team ? 'team' : 'other'
    const body = el('div', { class: 'msg-body md' })
    // Rendered server-side from Markdown, with raw HTML escaped and links filtered.
    body.innerHTML = m.html
    return el('li', { class: `msg ${kind}` },
      el('div', { class: 'msg-head' },
        el('strong', {}, m.mine ? 'Tu' : m.name),
        m.team ? el('span', { class: 'badge team' }, 'Equip') : null,
        el('span', { class: 'muted' }, `${m.date}${m.time ? ` ${m.time}` : ''}${m.first ? ' · informe inicial' : ''}`)),
      body)
  }))
}

async function renderIssue(id, aiNote) {
  mount('tpl-issue')
  const { issue } = await api(`/issues/${encodeURIComponent(id)}`)
  const set = (k, text) => { view.querySelector(`[data-k="${k}"]`).textContent = text }
  set('type', label(issue.type))
  set('priority', `Prioritat ${label(issue.priority).toLowerCase()}`)
  view.querySelector('[data-k="type"]').classList.add(`t-${issue.type}`)
  view.querySelector('[data-k="priority"]').classList.add(`p-${issue.priority}`)
  set('project', issue.project || '')
  set('author', `per ${issue.authorName} · ${issue.created}`)

  // Tickets are shown in Catalan; admins can switch to the English file.
  const body = document.getElementById('body')
  const toggle = document.getElementById('show-original')
  let english = false
  const draw = () => {
    document.title = `#${issue.id} ${issue.title} · Tiquets`
    // Rendered server-side from Markdown, with raw HTML escaped and links filtered.
    body.innerHTML = english ? issue.original.html : issue.html
    toggle.parentElement.hidden = !issue.original
    toggle.textContent = english ? 'Mostra la traducció al català' : "Mostra l'original en anglès"
  }
  toggle.addEventListener('click', () => { english = !english; draw() })
  draw()

  // Not translated yet: the English text is already on screen, the Catalan one replaces it when ready.
  // A long ticket can outlast one server wait, so ask again while the translation is still running.
  if (issue.translating) {
    const note = view.querySelector('.translating')
    note.hidden = false
    const poll = async () => {
      for (let tries = 0; tries < 5 && body.isConnected; tries++) {
        const { issue: ca } = await api(`/issues/${encodeURIComponent(id)}?wait=1`)
        if (!body.isConnected) return
        if (ca.translated) {
          Object.assign(issue, { title: ca.title, html: ca.html, original: ca.original })
          draw()
          return
        }
        if (!ca.translating) return
      }
    }
    poll().catch(() => {}).finally(() => { note.hidden = true })
  }

  const select = document.getElementById('status')
  select.replaceChildren(...session.statuses.map((s) => el('option', { value: s }, label(s))))
  select.value = issue.status
  select.className = `status-select s-${issue.status}`
  const publicBox = document.getElementById('public')
  publicBox.checked = issue.public
  const msg = document.getElementById('status-msg')
  const save = async (changes) => {
    msg.textContent = 'Desant…'
    try {
      await api(`/issues/${issue.id}`, { method: 'PATCH', json: changes })
      await renderIssue(id)
      document.getElementById('status-msg').textContent = 'Desat'
    } catch (err) {
      msg.textContent = err.message
      select.value = issue.status
      publicBox.checked = issue.public
    }
  }
  select.addEventListener('change', () => save({ status: select.value }))
  publicBox.addEventListener('change', () => save({ public: publicBox.checked }))

  // Public tickets of other users are read-only; shared ones can only get more information.
  if (!issue.canEdit) {
    select.disabled = true
    publicBox.disabled = true
    const note = view.querySelector('.readonly-note')
    note.hidden = false
    note.textContent = issue.canReply
      ? "Tiquet compartit amb tu: hi pots afegir informació. Només l'autor o un administrador en poden canviar l'estat."
      : "Tiquet públic: només l'autor o un administrador el poden modificar."
  }

  drawSharing(issue, save)
  drawMessages(issue)

  if (aiNote) {
    const note = view.querySelector('.ai-note')
    note.hidden = false
    note.textContent = aiNote
  }

  const form = document.getElementById('message-form')
  if (!issue.canReply) form.remove()
  else {
    const picker = filePicker(form)
    // The AI rewrites the ticket from users' messages by default; the team just answers.
    form.ai.checked = session.user.role !== 'admin'
    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      showError(form)
      const button = form.querySelector('button[type=submit]')
      const useAi = form.ai.checked
      button.disabled = true
      button.textContent = useAi ? 'Actualitzant el tiquet…' : 'Enviant…'
      try {
        const data = new FormData()
        data.append('text', form.text.value)
        data.append('ai', String(useAi))
        picker.appendTo(data)
        const { ai } = await api(`/issues/${issue.id}/messages`, { method: 'POST', body: data })
        await renderIssue(id, useAi && !ai ? "L'IA no està disponible ara mateix: el missatge s'ha afegit sense reescriure el tiquet." : '')
        document.getElementById('messages').lastElementChild?.scrollIntoView({ block: 'nearest' })
      } catch (err) {
        showError(form, err)
        button.disabled = false
        button.textContent = 'Envia'
      }
    })
  }

  // Files a message already shows are not listed again.
  const others = issue.attachments.filter((a) => !a.inChat)
  if (others.length) {
    const box = document.getElementById('attachments')
    box.hidden = false
    if (others.length < issue.attachments.length) document.getElementById('attachments-title').textContent = 'Altres adjunts'
    box.querySelector('ul').replaceChildren(...others.map((a) => {
      const href = `/api/issues/${issue.id}/files/${encodeURIComponent(a.file)}`
      const isImage = /\.(png|jpe?g|gif|webp)$/i.test(a.file)
      return el('li', {},
        isImage ? el('a', { href, target: '_blank', rel: 'noopener' }, el('img', { src: href, alt: a.name, loading: 'lazy' })) : null,
        el('a', { href, target: '_blank', rel: 'noopener' }, a.name),
        el('span', { class: 'muted' }, ` ${(a.size / 1024).toFixed(0)} KB`),
      )
    }))
  }
}

// Who the ticket is shared with: admins add and remove people, the author just sees them.
function drawSharing(issue, save) {
  const isAdmin = session.user.role === 'admin'
  const list = issue.sharedWith || []
  if (!isAdmin && !list.length) return
  const box = document.getElementById('share')
  box.hidden = false
  box.querySelector('.share-list').replaceChildren(...(list.length ? list.map((email) => el('li', { class: 'chip' }, email,
    isAdmin ? el('button', { type: 'button', class: 'chip-remove', title: `Deixa de compartir amb ${email}`, 'aria-label': `Treu ${email}`, 'data-email': email }, '×') : null,
  )) : [el('li', { class: 'muted' }, 'ningú')]))
  if (!isAdmin) return

  box.querySelectorAll('.chip-remove').forEach((b) => b.addEventListener('click', () => save({ sharedWith: list.filter((e) => e !== b.dataset.email) })))
  const form = document.getElementById('share-form')
  form.hidden = false
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const email = form.email.value.trim().toLowerCase()
    if (email && !list.includes(email)) save({ sharedWith: [...list, email] })
  })
  api('/users').then(({ users }) => {
    document.getElementById('share-users').replaceChildren(...users
      .filter((u) => u.username !== issue.author && !list.includes(u.username))
      .map((u) => el('option', { value: u.username }, u.name)))
  }).catch(() => {})
}

// --- Router --------------------------------------------------------------------
async function loadSession() {
  try { session = await api('/me') } catch { session = null }
  const who = document.getElementById('whoami')
  who.hidden = !session
  if (!session) return
  document.getElementById('username').textContent = `${session.user.name}${session.user.role === 'admin' ? ' (admin)' : ''}`
  // Only users named by an email address can get emails.
  document.getElementById('mail-switch').hidden = !session.user.canEmail
  document.getElementById('emails').checked = session.user.emails
}

const emailsBox = document.getElementById('emails')
emailsBox.addEventListener('change', async () => {
  const wanted = emailsBox.checked
  emailsBox.disabled = true
  try {
    const { user } = await api('/me', { method: 'PATCH', json: { emails: wanted } })
    session.user = user
  } catch (err) {
    emailsBox.checked = !wanted
    alert(`No s'ha pogut desar: ${err.message}`)
  } finally {
    emailsBox.disabled = false
    emailsBox.checked = session ? session.user.emails : emailsBox.checked
  }
})

async function render() {
  document.title = 'ESSTRAPIS · Tiquets'
  if (!session) return renderLogin()
  const m = location.hash.match(/^#\/issue\/(\d+)$/)
  try {
    if (m) await renderIssue(m[1])
    else await renderHome()
  } catch (err) {
    if (session) view.replaceChildren(el('section', { class: 'card' }, el('p', { class: 'error' }, err.message), el('a', { href: '#/' }, '← Tots els tiquets')))
  }
}

document.getElementById('logout').addEventListener('click', async () => {
  await api('/logout', { method: 'POST' }).catch(() => {})
  session = null
  document.getElementById('whoami').hidden = true
  location.hash = '#/'
  render()
})

window.addEventListener('hashchange', render)
loadSession().then(render)
