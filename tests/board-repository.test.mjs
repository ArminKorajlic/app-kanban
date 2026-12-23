import { configureSync as configureFixture } from '../sync.js'
import { asOlderHost } from './older-host.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createBoardRepository, isDiscardableBoardError, isRetryableBoardError } from '../boardRepository.js'

const board = () => ({ v: 1, title: 'Board', columns: [{ id: 'todo', name: 'To do', cardIds: [] }], cards: {} })
const op = { type: 'add-card', columnId: 'todo', card: { id: 'new', title: 'New' } }
function fixture(shared = false) {
  let local = board()
  let remote = board()
  let version = 1
  let writes = 0
  const entry = { transport: 'kanban/1', host: 'peer.example', oid: 'object', role: 'editor' }
  const files = {}
  const storage = {
    async getWithVersion(path) {
      if (path === 'shared.json') return { value: { byBoard: shared ? { b: entry } : {} }, version: 'map' }
      if (path.startsWith('activity/')) return { value: files[path] ?? null, version: files[path] ? 'activity' : null }
      return { value: structuredClone(local), version: 'local' }
    },
    async durableWrite(path, doc) {
      if (path.startsWith('activity/')) { files[path] = structuredClone(doc); return }
      local = structuredClone(doc); writes++
    },
    async set(path, doc) { local = structuredClone(doc) },
    async list() { return [{ name: 'b.json' }] },
  }
  let conflict = false
  const request = asOlderHost(async (path, options = {}) => {
    if (options.method === 'PUT') {
      const body = JSON.parse(options.body)
      if (conflict) {
        conflict = false
        remote.cards.concurrent = { id: 'concurrent', title: 'Other writer' }
        remote.columns[0].cardIds.push('concurrent')
        version++
        return Response.json({ status: 'conflict' })
      }
      assert.equal(body.expected_version, version)
      remote = body.doc
      return Response.json({ status: 'ok', version: ++version })
    }
    return Response.json({ doc: remote, version })
  })
  return { storage, request, entry, files, local: () => local, remote: () => remote,
    writes: () => writes, conflict: () => { conflict = true } }
}

test('private board edits use its authoritative document', async () => {
  const f = fixture()
  const repo = createBoardRepository(f)
  assert.equal((await repo.mutate('b', op)).authority, 'private')
  assert.equal((await repo.read('b')).doc.cards.new.title, 'New')
  assert.equal(f.writes(), 1)
})
test('shared board ignores an edited cache and rebases on the shared authority', async () => {
  const f = fixture(true)
  f.local().cards.cacheOnly = { id: 'cacheOnly', title: 'Not authoritative' }
  const repo = createBoardRepository(f)
  assert.equal((await repo.read('b')).doc.cards.cacheOnly, undefined)
  f.conflict()
  const saved = await repo.mutate('b', op)
  assert.equal(saved.authority, 'shared')
  assert.ok(saved.doc.cards.concurrent)
  assert.equal(f.writes(), 0)
  assert.equal(f.local().cards.new.title, 'New')
  await repo.mutate('b', op)
  assert.deepEqual(f.remote().columns[0].cardIds, ['concurrent', 'new'])
})
test('shared failure never falls back to writing the cache', async () => {
  const f = fixture(true)
  f.request = async () => { throw new Error('Offline') }
  const repo = createBoardRepository(f)
  await assert.rejects(repo.read('b'), /Offline/)
  await assert.rejects(repo.mutate('b', op), /Offline/)
  assert.equal(f.local().cards.new, undefined)
  assert.equal(f.writes(), 0)
})
test('one unavailable board does not hide healthy boards from discovery', async () => {
  const f = fixture(true)
  f.storage.list = async () => [{ name: 'b.json' }, { name: 'private.json' }]
  f.request = async () => { throw new Error('Shared host unavailable') }
  const rows = await createBoardRepository(f).list()
  assert.deepEqual(rows[0], {
    id: 'b', status: 'unavailable', error: 'Shared host unavailable',
  })
  assert.equal(rows[1].id, 'private')
  assert.equal(rows[1].title, 'Board')
  assert.equal(rows[1].authority, 'private')
  assert.equal(f.writes(), 0)
})
test('an unavailable board directory still fails instead of reporting no boards', async () => {
  const f = fixture()
  f.storage.list = async () => { throw new Error('Directory unavailable') }
  await assert.rejects(createBoardRepository(f).list(), /Directory unavailable/)
})
test('authoritative revocation overrides a stale local editor role', async () => {
  const f = fixture(true)
  f.request = async () => Response.json({ protocol: 'kanban/1', code: 'read-only', detail: 'Forbidden' }, { status: 403 })
  const error = await createBoardRepository(f).mutate('b', op).catch(value => value)
  assert.match(error.message, /read-only/)
  assert.equal(isRetryableBoardError(error), false)
  assert.equal(isDiscardableBoardError(error), true)
  assert.equal(f.local().cards.new, undefined)
  assert.equal(f.writes(), 0)
})
test('a host refusing an edit\'s history sets the edit aside instead of retrying forever', async () => {
  const f = fixture(true)
  f.request = async () => Response.json({ protocol: 'kanban/1', code: 'invalid-activity',
    detail: 'Activity must name the cards this save changes.' }, { status: 400 })
  const error = await createBoardRepository(f).mutate('b', op).catch(value => value)
  assert.equal(error.code, 'invalid-activity')
  assert.equal(isDiscardableBoardError(error), true)
})
test('sharing lookup failure never becomes a private-board edit', async () => {
  const f = fixture()
  f.storage.getWithVersion = async () => { throw new Error('Unavailable') }
  await assert.rejects(createBoardRepository(f).mutate('b', op), /Unavailable/)
  assert.equal(f.writes(), 0)
})
test('malformed sharing maps are terminal and never become private-board edits', async () => {
  const f = fixture()
  f.storage.getWithVersion = async path => path === 'shared.json'
    ? { value: { byBoard: [] }, version: 'map' }
    : { value: board(), version: 'local' }
  const error = await createBoardRepository(f).mutate('b', op).catch(value => value)
  assert.match(error.message, /malformed/)
  assert.equal(isRetryableBoardError(error), false)
  assert.equal(isDiscardableBoardError(error), false)
  assert.equal(f.writes(), 0)
})
test('cache failure after a shared commit does not report the operation as failed', async () => {
  const f = fixture(true)
  f.storage.set = async () => { throw new Error('Cache unavailable') }
  const saved = await createBoardRepository(f).mutate('b', op)
  assert.ok(saved.doc.cards.new)
  assert.ok(f.remote().cards.new)
})
test('viewer membership and missing targets cannot yield successful card edits', async () => {
  const f = fixture(true)
  f.entry.role = 'viewer'
  await assert.rejects(createBoardRepository(f).mutate('b', op), /read-only/)
  f.entry.role = 'editor'
  await assert.rejects(createBoardRepository(f).mutate('b', { ...op, columnId: 'missing' }), /no longer exists/)
  assert.equal(f.remote().cards.new, undefined)
})
test('automatic completion refuses a card whose title changed before the fresh write', async () => {
  const f = fixture()
  f.local().cards.card = { id: 'card', title: 'Renamed task', notes: '' }
  f.local().columns[0].cardIds.push('card')
  await assert.rejects(createBoardRepository(f).mutate('b', {
    type: 'complete-card', cardId: 'card', expectedTitle: 'Original task',
    summary: 'Shipped', prUrl: 'https://example.com/pr/1',
  }), /title changed before completion/)
  assert.equal(f.writes(), 0)
  assert.equal(f.local().cards.card.notes, '')
})
test('terminal board errors are classified and unsafe entity ids are rejected', async () => {
  const f = fixture(true)
  f.entry.role = 'viewer'
  const denied = await createBoardRepository(f).mutate('b', op).catch(value => value)
  assert.equal(isRetryableBoardError(denied), false)
  f.entry.role = 'editor'
  const unsafe = { ...op, card: { ...op.card, id: '__proto__' } }
  await assert.rejects(createBoardRepository(f).mutate('b', unsafe), /invalid/)
  assert.equal(Object.hasOwn(f.remote().cards, '__proto__'), false)
})
test('replayed adds and deletes stay idempotent after the original column disappears', async () => {
  const f = fixture(true)
  const repo = createBoardRepository(f)
  await repo.mutate('b', op)
  f.remote().columns = [{ id: 'other', name: 'Other', cardIds: ['new'] }]
  await repo.mutate('b', op)
  assert.deepEqual(f.remote().columns[0].cardIds, ['new'])
  await repo.mutate('b', { type: 'delete-card', cardId: 'new' })
  await repo.mutate('b', { type: 'delete-card', cardId: 'new' })
  assert.equal(f.remote().cards.new, undefined)
})

test.beforeEach(() => configureFixture('fixture', 1))

test('discovery bounds simultaneous reads without losing order or unavailable boards', async () => {
  const f = fixture()
  const ids = Array.from({ length: 48 }, (_, index) => 'board-' + index)
  f.storage.list = async () => ids.map(id => ({ name: id + '.json' }))
  const read = f.storage.getWithVersion
  let active = 0, peak = 0
  f.storage.getWithVersion = async path => {
    peak = Math.max(peak, ++active)
    await new Promise(setImmediate)
    active--
    if (path === 'boards/board-7.json') throw new Error('unavailable')
    return read(path)
  }
  const rows = await createBoardRepository(f).list()
  assert.deepEqual(rows.map(row => row.id), ids)
  assert.equal(rows[7].status, 'unavailable')
  assert.equal(rows.filter(row => row.authority === 'private').length, ids.length - 1)
  assert.ok(peak > 1 && peak <= 6, 'peak simultaneous reads: ' + peak)
})

test('discovery starts the next board as soon as any slot frees, while other reads are still open', async () => {
  const f = fixture()
  const ids = Array.from({ length: 8 }, (_, index) => 'board-' + index)
  f.storage.list = async () => ids.map(id => ({ name: id + '.json' }))
  const read = f.storage.getWithVersion
  const started = [], finish = {}, held = {}
  f.storage.getWithVersion = async path => {
    const id = ids.find(id => path === 'boards/' + id + '.json')
    if (id && !held[id]) {
      started.push(id)
      held[id] = new Promise(resolve => { finish[id] = resolve })
    }
    await held[id]
    return read(path)
  }
  const settle = () => new Promise(setImmediate)
  const listing = createBoardRepository(f).list()
  await settle()
  assert.deepEqual(started, ids.slice(0, 6))
  finish['board-3']()
  await settle()
  assert.deepEqual(started, ids.slice(0, 7))
  finish['board-6']()
  await settle()
  assert.deepEqual(started, ids)
  for (const id of ids.toReversed()) finish[id]()
  assert.deepEqual((await listing).map(row => row.id), ids)
})
