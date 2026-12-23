#!/usr/bin/env node
// Thin command-line transport for the same repository the board screen uses.
import { createBoardRepository } from '../boardRepository.js'
import { configureSync, recoverMemberships } from '../sync.js'
import { boardPath, createBoard, normalizeBoard, uid } from '../storage.js'
import { isIsoDate } from '../domain.js'
import { cardPullUrls, hasCardCompletion } from '../operations.js'
import { parsePullRequestUrl, pullMatchesCard } from '../prMatching.js'
import { PUBLICATION } from '../publication.js'

const base = process.env.API_BASE_URL
const token = process.env.AGENT_TOKEN
if (!base || !token) throw new Error('Run inside a Möbius agent turn.')
async function request(path, options = {}) {
  return fetch(new URL(path, base), { ...options, signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', ...options.headers, Authorization: `Bearer ${token}` } })
}
async function checked(response) {
  if (!response.ok) {
    const error = new Error(`Kanban request failed (${response.status}): ${await response.text()}`)
    if ([409, 412].includes(response.status)) error.code = 'conflict'
    throw error
  }
  return response
}
const apps = await (await checked(await request('/api/apps/'))).json()
const matches = apps.filter(app => app.slug === 'kanban')
if (matches.length !== 1) throw new Error('Expected exactly one installed Kanban app.')
const appId = matches[0].id
configureSync(token, appId)
const root = `/api/storage/apps/${appId}/`
const storage = {
  async getWithVersion(path) {
    const response = await request(root + path, { headers: { 'X-Mobius-Version': '1' } })
    if (response.status === 404) return { value: null, version: null }
    await checked(response)
    const version = response.headers.get('ETag')
    if (!version) throw new Error('Storage read lacks a version; cannot safely change this board.')
    return { value: await response.json(), version }
  },
  async durableWrite(path, value, condition = {}) {
    const headers = { 'Content-Type': 'application/json' }
    if (condition.ifMatch) headers['If-Match'] = condition.ifMatch
    if (condition.ifNoneMatch) headers['If-None-Match'] = '*'
    await checked(await request(root + path, { method: 'PUT', headers, body: JSON.stringify(value) }))
  },
  async set(path, value) { return this.durableWrite(path, value) },
  async list(prefix) {
    const entries = []
    let cursor = null
    do {
      const query = new URLSearchParams(cursor ? { cursor } : {})
      const page = await (await checked(await request(`/api/storage/apps-list/${appId}/${prefix}?${query}`))).json()
      entries.push(...page.entries)
      cursor = page.next_cursor
    } while (cursor)
    return entries
  },
}
try {
  await recoverMemberships(storage, request)
} catch {
  // Discovery is repairable; it must not make private boards depend on peers.
  // The repository still requires authority confirmation for every shared write.
  console.error('Membership discovery unavailable; using recorded board authorities.')
}
const repository = createBoardRepository({ storage, request, via: 'agent' })
const [command, boardId, cardIdArg] = process.argv.slice(2)
async function input() {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  return JSON.parse(raw)
}
const labels = new Set(['none', 'red', 'amber', 'green', 'blue', 'purple', 'pink'])
const reservedIds = new Set(['__proto__', 'prototype', 'constructor'])
const validId = value => typeof value === 'string'
  && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value)
  && !reservedIds.has(value)
function normalizedAssignee(value) {
  const normalized = String(value || '').trim().replace(/^@/u, '').toLocaleLowerCase()
  return normalized === 'me' ? null : normalized
}
function validatePatch(patch) {
  if (patch.title !== undefined && (typeof patch.title !== 'string' || !patch.title.trim())) throw new Error('title must be a non-empty string.')
  for (const field of ['notes', 'assignee', 'assigneeHost', 'pullRequestUrl']) {
    if (patch[field] !== undefined && typeof patch[field] !== 'string') throw new Error(`${field} must be a string.`)
  }
  if (patch.pullRequestUrls !== undefined && (!Array.isArray(patch.pullRequestUrls) || patch.pullRequestUrls.some(value => typeof value !== 'string'))) throw new Error('pullRequestUrls must be an array of strings.')
  if (patch.label !== undefined && !labels.has(patch.label)) throw new Error('label is invalid.')
  if (patch.due !== undefined && patch.due !== '' && !isIsoDate(patch.due)) throw new Error('due must be empty or a valid YYYY-MM-DD date.')
}
function exactTitle(value) {
  return typeof value === 'string' ? value.trim() : ''
}
function validLink(value) {
  if (value === '') return true
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol)
  } catch {
    return false
  }
}
async function completeMatchingCard(data) {
  const title = exactTitle(data?.title)
  const summary = typeof data?.summary === 'string' ? data.summary.trim() : ''
  // `prUrl` is the original name of `link`; an older copy of the guide may send it.
  const rawLink = data?.link ?? data?.prUrl ?? ''
  const link = typeof rawLink === 'string' ? rawLink.trim() : rawLink
  if (!title || !summary || summary.includes('\n') || !validLink(link)) {
    throw new Error('title and a one-line summary are required; link, when given, must be a valid http(s) URL.')
  }
  const boards = await repository.list()
  const unavailable = boards.filter(board => board.status === 'unavailable')
  if (unavailable.length) {
    throw new Error(`Cannot safely complete a card by title while ${unavailable.length} recorded board${unavailable.length === 1 ? ' is' : 's are'} unavailable; retry when every board can be checked.`)
  }
  const matches = []
  for (const board of boards) {
    const state = await repository.read(board.id)
    for (const card of Object.values(state.doc.cards)) {
      if (exactTitle(card?.title) === title) matches.push({ board, card })
    }
  }
  if (matches.length === 0) throw new Error(`No Kanban card exactly matches “${title}”.`)
  if (matches.length > 1) throw new Error(`More than one Kanban card exactly matches “${title}”; use unique card titles before completing it automatically.`)
  const match = matches[0]
  // A long shared description keeps only a preview on the board.
  const fullNotes = Number.isInteger(match.card.notesLength)
    ? (await repository.readCard(match.board.id, match.card.id)).notes ?? match.card.notes
    : match.card.notes
  const alreadySaved = hasCardCompletion(fullNotes, link, summary)
  const saved = await repository.mutate(match.board.id, {
    type: 'complete-card', cardId: match.card.id, expectedTitle: title, summary, link,
  })
  return { status: alreadySaved ? 'already-saved' : 'saved', boardId: match.board.id,
    cardId: match.card.id, card: saved.doc.cards[match.card.id] }
}
// Finish the search before changing any card. GitHub may return partial
// results with HTTP 200, or the result set may move between pages. A row that
// matching or linking cannot use must fail here too, not after earlier rows
// were linked. A pull request without a description has a null body.
async function openPulls(ownerLogin) {
  const pageSize = 50
  const query = encodeURIComponent(`is:pr is:open author:${ownerLogin}`)
  const incomplete = new Error('Incomplete GitHub search. No cards were changed; retry sync.')
  const pulls = new Map()
  let total
  for (let page = 1; ; page++) {
    const response = await request(`/api/github/api/search/issues?q=${query}&per_page=${pageSize}&page=${page}`)
    if (!response.ok) throw new Error('Could not fetch open pull requests from GitHub.')
    const result = await response.json()
    if (page === 1) total = result?.total_count
    // The search API only exposes the first 1,000 matches.
    if (total > 1000) throw new Error('Too many open pull requests for a complete GitHub search. No cards were changed.')
    if (!Number.isInteger(total) || total < 0 || result?.total_count !== total || result.incomplete_results !== false
      || !Array.isArray(result.items) || result.items.length !== Math.min(pageSize, total - pulls.size)) {
      throw incomplete
    }
    for (const row of result.items) {
      const { html_url, title, body, repository_url } = row ?? {}
      if ([html_url, title, body ?? '', repository_url].some(value => typeof value !== 'string')
        || html_url !== html_url.trim() || !parsePullRequestUrl(html_url) || pulls.has(html_url)) {
        throw incomplete
      }
      pulls.set(html_url, { html_url, title, body, repository_url })
    }
    if (pulls.size === total) return [...pulls.values()]
  }
}
async function syncOpenPrs(dryRun) {
  const userResponse = await request('/api/github/api/user')
  if (userResponse.status === 401) throw new Error('GitHub is not connected; connect it in Möbius Settings first. No cards were changed.')
  if (!userResponse.ok) throw new Error(`GitHub identity unavailable (HTTP ${userResponse.status}); no cards were changed.`)
  const user = await userResponse.json()
  const ownerLogin = user.login
  const pulls = await openPulls(ownerLogin)
  if (!pulls.length) return { matched: [], skipped: [], dryRun }
  const boards = await repository.list()
  const unavailable = boards.filter(b => b.status === 'unavailable')
  if (unavailable.length) {
    throw new Error(`Cannot safely sync while ${unavailable.length} recorded board${unavailable.length === 1 ? ' is' : 's are'} unavailable; retry when every board can be checked.`)
  }
  // A PR already linked to any card was placed deliberately (by hand, by an
  // agent, or by an earlier sync); never guess a second home for it.
  const linkedUrls = new Set()
  const candidateCards = []
  for (const board of boards) {
    const state = await repository.read(board.id)
    for (const card of Object.values(state.doc.cards)) {
      cardPullUrls(card).forEach(url => linkedUrls.add(url))
      const assignee = normalizedAssignee(card.assignee)
      if ((assignee === null && state.authority === 'private') || assignee === ownerLogin.toLocaleLowerCase()) {
        candidateCards.push({ board, card })
      }
    }
  }
  const matched = []
  const skipped = []
  for (const pull of pulls) {
    if (linkedUrls.has(pull.html_url)) {
      skipped.push({ pr: pull.html_url, title: pull.title, reason: 'already linked' })
      continue
    }
    const matches = candidateCards
      .filter(({ card }) => pullMatchesCard(pull, card))
    if (matches.length !== 1) {
      skipped.push({ pr: pull.html_url, title: pull.title, reason: matches.length === 0 ? 'no match' : 'multiple matches' })
      continue
    }
    const { board, card } = matches[0]
    if (!dryRun) {
      const saved = await repository.mutate(board.id, {
        type: 'edit-pull-request', cardId: card.id, previousUrl: null, nextUrl: pull.html_url,
      })
      if (!saved.doc.cards[card.id]?.pullRequestUrls?.includes(pull.html_url)) {
        throw new Error(`Card changed before linking ${pull.html_url}; retry after refreshing the board.`)
      }
    }
    matched.push({ pr: pull.html_url, prTitle: pull.title, card: card.title, boardId: board.id, cardId: card.id })
  }
  return { matched, skipped, dryRun }
}
// The reducer silently ignores a missing card, a duplicate id, blank text or an
// unknown item, so every edit says how the saved card must look to count.
// An ignored duplicate add counts only as an exact retry; `conflict` names the
// refusal when the item already on the card differs.
const checklistEdits = {
  'add-checklist-item': {
    needsText: true,
    operation: ({ cardId, itemId, text, done }) => ({ type: 'add-checklist-item', cardId, item: { id: itemId, text, done } }),
    saved: (item, { text, done }) => item?.text === text && Boolean(item.done) === done,
    conflict: 'Conflict: a checklist item with this itemId already has different text or checked state, so it was left unchanged.',
  },
  'rename-checklist-item': {
    needsText: true, needsItem: true,
    operation: ({ cardId, itemId, text }) => ({ type: 'update-checklist-item', cardId, itemId, text }),
    saved: (item, { text }) => item?.text === text,
  },
  'remove-checklist-item': {
    needsItem: true,
    operation: ({ cardId, itemId }) => ({ type: 'delete-checklist-item', cardId, itemId }),
    saved: item => !item,
  },
}
const findItem = (card, itemId) => card?.checklist?.find(item => item?.id === itemId)
// True when the card still needs the edit, false when this add is already on it;
// throws when the edit must be refused.
function checklistNeedsWrite(edit, card, wanted) {
  if (!card) throw new Error('Card was not found on this board.')
  const item = findItem(card, wanted.itemId)
  if (edit.needsItem && !item) throw new Error('Checklist item was not found on the current card.')
  if (edit.needsItem || !item) return true
  if (!edit.saved(item, wanted)) throw new Error(edit.conflict)
  return false
}
// A private save rewrites the board even when the edit changes nothing, so this
// repository checks the copy each private write attempt reads. A shared board is
// left to its host, which is only sent real changes.
function repositoryCheckingWrites(boardId, check) {
  const checkedStorage = { ...storage, async getWithVersion(path) {
    const read = await storage.getWithVersion(path)
    if (path === boardPath(boardId) && read.value && !read.value[PUBLICATION]) {
      check(normalizeBoard(structuredClone(read.value)))
    }
    return read
  } }
  return createBoardRepository({ storage: checkedStorage, request, via: 'agent' })
}
async function saveChecklistEdit(boardId, edit, wanted) {
  const needsWrite = doc => checklistNeedsWrite(edit, doc.cards[wanted.cardId], wanted)
  const current = await repository.read(boardId)
  if (!needsWrite(current.doc) && current.authority === 'private') return current
  const alreadyThere = new Error('The checklist item is already on the card.')
  const checking = repositoryCheckingWrites(boardId, doc => { if (!needsWrite(doc)) throw alreadyThere })
  try {
    return await checking.mutate(boardId, edit.operation(wanted))
  } catch (error) {
    if (error !== alreadyThere) throw error
    return repository.read(boardId)
  }
}
async function editChecklist(command, boardId, data) {
  const edit = checklistEdits[command]
  if (!data || typeof data !== 'object' || Array.isArray(data) || !validId(data.cardId)) throw new Error('cardId is required.')
  const text = typeof data.text === 'string' ? data.text.trim() : ''
  if (edit.needsText && !text) throw new Error('A non-empty text is required.')
  if ((edit.needsItem || data.itemId !== undefined) && !validId(data.itemId)) throw new Error('itemId must be a safe non-empty string.')
  if (data.done !== undefined && typeof data.done !== 'boolean') throw new Error('done must be a boolean.')
  const itemId = data.itemId ?? uid()
  const wanted = { cardId: data.cardId, itemId, text, done: data.done === true }
  const saved = await saveChecklistEdit(boardId, edit, wanted)
  const item = findItem(saved.doc.cards[data.cardId], itemId)
  if (!edit.saved(item, wanted)) throw new Error((item && edit.conflict) || 'Checklist item was not saved.')
  return { status: 'saved', appId, boardId, cardId: data.cardId, authority: saved.authority,
    version: saved.version, card: saved.doc.cards[data.cardId] }
}
try {
  let result
  if (command === 'list') result = await repository.list()
  else if (command === 'create-board') {
    const data = await input()
    if (!data || typeof data !== 'object' || typeof data.title !== 'string' || !data.title.trim()) {
      throw new Error('A non-empty title is required.')
    }
    const createdId = await createBoard(data.title.trim(), storage)
    const { doc } = await repository.read(createdId)
    result = { status: 'saved', appId, boardId: createdId, title: doc.title,
      columns: doc.columns.map(({ id, name }) => ({ id, name })) }
  }
  else if (command === 'read' && validId(boardId)) result = await repository.read(boardId)
  else if (command === 'read-card' && validId(boardId) && validId(cardIdArg)) {
    const { doc } = await repository.read(boardId)
    const card = doc.cards[cardIdArg]
    if (!card) throw new Error('Card was not found on this board.')
    const details = await repository.readCard(boardId, cardIdArg)
    const { notesLength, ...rest } = card
    result = { boardId, card: { ...rest, notes: details.notes ?? card.notes }, notesVersion: details.notesVersion,
      activity: details.activity, cardDetails: details.status }
  }
  else if (command === 'set-checklist-item' && validId(boardId)) {
    const data = await input()
    if (!data || typeof data !== 'object' || Array.isArray(data) || !validId(data.cardId) || !validId(data.itemId) || typeof data.done !== 'boolean') {
      throw new Error('cardId, itemId, and boolean done are required.')
    }
    const fresh = await repository.read(boardId)
    if (!fresh.doc.cards[data.cardId]?.checklist?.some(item => item?.id === data.itemId)) throw new Error('Checklist item was not found on the current card.')
    const saved = await repository.mutate(boardId, {
      type: 'set-checklist-item', cardId: data.cardId, itemId: data.itemId, done: data.done,
    })
    if (!saved.doc.cards[data.cardId]?.checklist?.some(item => item?.id === data.itemId && item.done === data.done)) throw new Error('Checklist item was not saved.')
    result = { status: 'saved', appId, boardId, cardId: data.cardId, authority: saved.authority,
      version: saved.version, card: saved.doc.cards[data.cardId] }
  }
  else if (Object.hasOwn(checklistEdits, command) && validId(boardId)) result = await editChecklist(command, boardId, await input())
  else if (['add-card', 'update-card', 'move-card'].includes(command) && validId(boardId)) {
    const data = await input()
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Input must be a JSON object.')
    let op
    if (command === 'add-card') {
      if (!validId(data.columnId) || typeof data.title !== 'string' || !data.title.trim()) throw new Error('columnId and a non-empty title are required.')
      if (data.id !== undefined && !validId(data.id)) throw new Error('id must be a safe non-empty string.')
      if (data.notes !== undefined && typeof data.notes !== 'string') throw new Error('notes must be a string.')
      op = { type: command, columnId: data.columnId, card: {
        id: data.id || uid(), title: data.title.trim(), notes: data.notes || '',
        label: 'none', due: '', assignee: '', assigneeHost: '', checklist: [],
        createdAt: new Date().toISOString(),
      } }
    } else if (command === 'update-card') {
      if (!validId(data.cardId) || !data.patch || typeof data.patch !== 'object' || Array.isArray(data.patch)) throw new Error('cardId and patch are required.')
      const fields = ['title', 'notes', 'label', 'due', 'assignee', 'assigneeHost', 'pullRequestUrl', 'pullRequestUrls']
      if (Object.keys(data.patch).some(key => !fields.includes(key))) throw new Error('Patch must contain editable card fields only.')
      validatePatch(data.patch)
      if (data.notesVersion !== undefined && !Number.isInteger(data.notesVersion)) throw new Error('notesVersion must be the whole number read-card returned.')
      op = { type: command, cardId: data.cardId, patch: data.patch,
        ...(Number.isInteger(data.notesVersion) ? { notesVersion: data.notesVersion } : {}) }
    } else {
      if (!validId(data.cardId) || !validId(data.toColumnId)
        || (data.beforeCardId != null && !validId(data.beforeCardId))) throw new Error('cardId and toColumnId are required, with an optional safe beforeCardId.')
      op = { type: command, cardId: data.cardId, toColumnId: data.toColumnId, beforeCardId: data.beforeCardId ?? null }
    }
    const saved = await repository.mutate(boardId, op)
    const cardId = op.card?.id || op.cardId
    result = { status: 'saved', appId, boardId, cardId, authority: saved.authority,
      version: saved.version, card: saved.doc.cards[cardId] }
  } else if (command === 'complete-matching-card') {
    result = await completeMatchingCard(await input())
  } else if (command === 'sync-open-prs') {
    result = await syncOpenPrs(process.argv.includes('--dry-run'))
  } else throw new Error('Usage: kanban.mjs list | create-board < input.json | read BOARD_ID | read-card BOARD_ID CARD_ID | add-card/update-card/move-card/set-checklist-item/add-checklist-item/rename-checklist-item/remove-checklist-item BOARD_ID < input.json | complete-matching-card < input.json | sync-open-prs [--dry-run]')
  console.log(JSON.stringify(result, null, 2))
} catch (error) {
  console.error(JSON.stringify({ status: 'not-confirmed', error: error.message }))
  process.exitCode = 1
}
