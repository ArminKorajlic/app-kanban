import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'

test('CLI writes private and shared boards through their authority using JSON and stable retries', async t => {
  const makeBoard = () => ({ v: 1, title: 'Fixture', columns: [
    { id: 'todo', name: 'To do', cardIds: [] }, { id: 'done', name: 'Done', cardIds: [] },
  ], cards: {} })
  let local = makeBoard(), remote = makeBoard(), version = 1, shared = true
  let cacheWrites = 0, sharedWrites = 0, serviceUnavailable = false, hiddenUnavailable = false
  let loseNextWriteResponse = false
  let rivalEdit = null // another writer's change that beats the next private save
  const activityWrites = {}
  const pull = number => ({
    title: 'Fixture card', html_url: `https://github.com/mobius-os/app-kanban/pull/${number}`,
    body: null, repository_url: 'https://api.github.com/repos/mobius-os/app-kanban',
  })
  const results = (total_count, items) => ({ total_count, incomplete_results: false, items })
  const ordinarySearch = () => results(2, [pull(1), pull(2)])
  let search = ordinarySearch
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.headers.authorization !== 'Bearer fixture') { res.writeHead(401); res.end('{}'); return }
    let body = ''
    for await (const chunk of req) body += chunk
    const send = value => res.end(JSON.stringify(value))
    // The write has landed; drop the connection before the caller hears so.
    const loseResponse = () => {
      if (!loseNextWriteResponse) return false
      loseNextWriteResponse = false
      req.socket.destroy()
      return true
    }
    if (req.method === 'PUT' && req.headers['content-type'] !== 'application/json') {
      res.writeHead(415); send({ detail: 'JSON required' }); return
    }
    if (serviceUnavailable && req.url.startsWith('/api/apps/1/service/')) {
      res.writeHead(503); return send({detail:'Service unavailable'})
    }
    if (req.url.startsWith('/api/apps/1/service/boards/peer.example/obj/cards/')) {
      // The fixture host runs an older Kanban without card details.
      res.writeHead(400); return send({ protocol: 'kanban/1', code: 'invalid-operation', detail: 'Unsupported board operation.' })
    }
    if (req.url.startsWith('/api/storage/apps/1/activity/')) {
      if (req.method === 'PUT') { activityWrites[req.url] = JSON.parse(body); res.writeHead(204); res.end(); return }
      if (!activityWrites[req.url]) { res.writeHead(404); return send({}) }
      res.setHeader('ETag', '"activity"')
      return send(activityWrites[req.url])
    }
    if (req.url === '/api/apps/1/service/boards/resume-joins') return send({results:[]})
    if (req.url === '/api/apps/1/service/boards') return send({hosted:[],joined:[]})
    if (req.url === '/api/github/api/user') return send({ login: 'alice' })
    if (req.url.startsWith('/api/github/api/search/issues?')) {
      const query = new URL(req.url, 'http://localhost').searchParams
      const found = search(Number(query.get('page') || 1))
      if (!found) res.writeHead(502)
      return send(found || {})
    }
    if (req.url === '/api/apps/') return send([{ id: 1, slug: 'kanban' }])
    if (req.url.startsWith('/api/storage/apps-list/1/boards/')) return send({entries:[{name:'b.json',path:'boards/b.json'}],next_cursor:null})
    if (req.url === '/api/storage/apps/1/shared.json') {
      res.setHeader('ETag', '"map"')
      return send({ byBoard: {
        ...(shared ? { b: { oid: 'obj', transport: 'kanban/1', host: 'peer.example', role: 'editor' } } : {}),
        ...(hiddenUnavailable ? { hidden: { oid: 'hidden', transport: 'kanban/1', host: 'offline.example', role: 'editor' } } : {}),
      } })
    }
    if (req.url === '/api/storage/apps/1/boards/b.json') {
      if (req.method === 'PUT' && rivalEdit) {
        rivalEdit(); rivalEdit = null
        res.writeHead(412); return send({})
      }
      if (req.method === 'PUT') {
        cacheWrites++; local = JSON.parse(body)
        if (loseResponse()) return
        res.writeHead(204); res.end(); return
      }
      res.setHeader('ETag', '"local"')
      return send(local)
    }
    if (req.url === '/api/apps/1/service/boards/peer.example/obj/changes') {
      // A host from before boards were stored in pieces (see older-host.mjs).
      res.writeHead(400, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ protocol: 'kanban/1', code: 'invalid-operation', detail: 'Unsupported board operation.' }))
    }
    if (req.url.startsWith('/api/apps/1/service/boards/peer.example/obj/state')) {
      if (req.method === 'PUT') {
        const data = JSON.parse(body)
        if (data.expected_version !== version) return send({ status: 'conflict' })
        remote = data.doc; sharedWrites++; version++
        if (loseResponse()) return
        return send({ status: 'ok', version })
      }
      return send({ doc: remote, version })
    }
    res.writeHead(404); send({})
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const run = (command, input, boardId = 'b') => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/kanban.mjs', command, boardId], {
      cwd: new URL('../', import.meta.url),
      env: { PATH: process.env.PATH, API_BASE_URL: `http://127.0.0.1:${server.address().port}`, AGENT_TOKEN: 'fixture' },
    })
    let stdout = '', stderr = ''
    child.stdout.on('data', data => { stdout += data })
    child.stderr.on('data', data => { stderr += data })
    child.on('error', reject)
    child.on('close', code => code ? reject(new Error(stderr)) : resolve(JSON.parse(stdout)))
    child.stdin.end(JSON.stringify(input))
  })
  // A repeated add counts as saved only when the item on the card has the same
  // text and checked state, and it never edits the item that is already there.
  const assertDuplicateAddsAreHonest = async board => {
    const add = { cardId: 'stable', itemId: 'retry-1', text: 'Retried step' }
    const stored = () => board().cards.stable.checklist.filter(item => item.id === add.itemId)
    const unchecked = [{ id: 'retry-1', text: 'Retried step', done: false }]
    loseNextWriteResponse = true
    await assert.rejects(run('add-checklist-item', add), /not-confirmed/)
    assert.deepEqual(stored(), unchecked, 'the add landed although its response was lost')
    assert.equal((await run('add-checklist-item', add)).status, 'saved')
    await assert.rejects(run('add-checklist-item', { ...add, done: true }), /Conflict/)
    await assert.rejects(run('add-checklist-item', { ...add, text: 'Other step' }), /Conflict/)
    assert.deepEqual(stored(), unchecked)

    await run('set-checklist-item', { cardId: 'stable', itemId: add.itemId, done: true })
    await assert.rejects(run('add-checklist-item', add), /Conflict/)
    assert.equal((await run('add-checklist-item', { ...add, done: true })).status, 'saved')
    assert.deepEqual(stored(), [{ ...unchecked[0], done: true }])
  }
  // Saving a private board also rewrites old card fields, so an edit that is
  // refused, or is already there, must not reach the save at all.
  const assertNoNeedlessPrivateSaves = async () => {
    local.cards.legacy = { id: 'legacy', title: 'Old card', images: [{ id: 'img-1' }] }
    const item = { id: 'kept-1', text: 'Kept step', done: false }
    const add = { cardId: 'stable', itemId: item.id, text: item.text }
    const rename = { ...add, text: 'New words' }
    const checklist = () => local.cards.stable.checklist
    local.cards.stable.checklist = [{ ...item }]
    const writes = cacheWrites

    assert.equal((await run('add-checklist-item', add)).status, 'saved')
    await assert.rejects(run('add-checklist-item', { ...add, done: true }), /Conflict/)

    // The same refusals when the other writer arrives after the first read.
    rivalEdit = () => { local.cards.stable.checklist = [] }
    await assert.rejects(run('rename-checklist-item', rename), /Checklist item was not found/)
    rivalEdit = () => { local.cards.stable.checklist = [{ ...item, done: true }] }
    local.cards.stable.checklist = []
    await assert.rejects(run('add-checklist-item', add), /Conflict/)
    rivalEdit = () => { local.cards.stable.checklist = [{ ...item }] }
    local.cards.stable.checklist = []
    assert.equal((await run('add-checklist-item', add)).status, 'saved')

    assert.deepEqual(checklist(), [item])
    assert.equal(cacheWrites, writes)
    assert.deepEqual(local.cards.legacy.images, [{ id: 'img-1' }])
    delete local.cards.legacy
  }
  try {
    const input = { id: 'stable', columnId: 'todo', title: 'Fixture card' }
    assert.equal((await run('add-card', input)).authority, 'shared')
    await run('add-card', input)
    assert.deepEqual(remote.columns[0].cardIds, ['stable'])
    await run('update-card', { cardId: 'stable', patch: { notes: 'Edited' } })
    assert.equal(remote.cards.stable.notes, 'Edited')
    // Input cannot turn a move into an unrelated operation.
    await run('move-card', { type: 'delete-card', cardId: 'stable', toColumnId: 'done' })
    assert.ok(remote.cards.stable)
    assert.deepEqual(remote.columns[1].cardIds, ['stable'])
    // The repeated add changed nothing, so it sent nothing.
    assert.equal(sharedWrites, 3)
    await assert.rejects(run('update-card', { cardId: 'stable', patch: { notes: { unsafe: true } } }), /notes must be a string/)
    await assert.rejects(run('add-card', { id: '__proto__', columnId: 'todo', title: 'Unsafe' }), /safe non-empty string/)
    await assert.rejects(run('read', undefined, '../../2/boards/private'), /Usage/)
    assert.equal(sharedWrites, 3)
    const sharedWritesBeforeChecklist = sharedWrites
    const sharedAdd = await run('add-checklist-item', { cardId: 'stable', itemId: 'shared-1', text: 'Shared step' })
    assert.equal(sharedAdd.authority, 'shared')
    assert.deepEqual(remote.cards.stable.checklist, [{ id: 'shared-1', text: 'Shared step', done: false }])
    await run('rename-checklist-item', { cardId: 'stable', itemId: 'shared-1', text: 'Renamed step' })
    assert.equal(remote.cards.stable.checklist[0].text, 'Renamed step')
    await run('remove-checklist-item', { cardId: 'stable', itemId: 'shared-1' })
    assert.deepEqual(remote.cards.stable.checklist, [])
    assert.equal(sharedWrites, sharedWritesBeforeChecklist + 3)
    await assertDuplicateAddsAreHonest(() => remote)
    const sharedWritesAfterChecklist = sharedWrites

    const priorCacheWrites = cacheWrites
    serviceUnavailable = true
    await assert.rejects(run('update-card', {cardId:'stable', patch:{notes:'Unconfirmed'}}), /Service unavailable/)
    assert.equal(cacheWrites, priorCacheWrites)
    shared = false; local = makeBoard(); cacheWrites = 0
    assert.equal((await run('add-card', input)).authority, 'private')
    assert.equal(cacheWrites, 1)
    assert.equal(sharedWrites, sharedWritesAfterChecklist)

    local.cards.stable.assignee = 'Me'
    const firstPage = Array.from({ length: 50 }, (_, i) => ({ ...pull(i + 1), title: 'Unrelated' }))
    const secondPage = results(51, [pull(51)])
    const secondPageRow = fields => results(51, [{ ...pull(51), ...fields }])
    const unlinked = structuredClone(local)
    for (const [failure, page2] of Object.entries({
      'is refused by GitHub': null,
      'timed out': { ...secondPage, incomplete_results: true },
      'does not say whether it is complete': { total_count: 51, items: [pull(51)] },
      'has a row that is not an object': results(51, [null]),
      'has a numeric address': secondPageRow({ html_url: 51 }),
      'has a padded address': secondPageRow({ html_url: ` ${pull(51).html_url}` }),
      'has an address that is not a pull request': secondPageRow({ html_url: 'https://github.com/mobius-os/app-kanban/issues/51' }),
      'has no title': secondPageRow({ title: undefined }),
      'has a malformed description': secondPageRow({ body: { toString: null } }),
      'has no repository': secondPageRow({ repository_url: undefined }),
    })) {
      await t.test(`a first-page match is not linked when the second page ${failure}`, async () => {
        local = structuredClone(unlinked)
        const writesBefore = cacheWrites
        search = page => (page === 1 ? results(51, [pull(1), ...firstPage.slice(1)]) : page2)
        await assert.rejects(run('sync-open-prs'), page2 ? /incomplete github search/i : /could not fetch open pull requests/i)
        assert.equal(cacheWrites, writesBefore)
        assert.deepEqual(local, unlinked)
      })
    }
    await t.test('a repeated page cannot silently stand in for missing pull requests', async () => {
      search = () => results(100, firstPage)
      await assert.rejects(run('sync-open-prs', undefined, '--dry-run'), /incomplete/i)
    })
    await t.test('sync refuses searches beyond the result limit before making changes', async () => {
      search = () => results(1001, firstPage)
      await assert.rejects(run('sync-open-prs'), /too many open pull requests/i)
      assert.equal(cacheWrites, 1)
    })
    search = ordinarySearch
    const dryRun = await run('sync-open-prs', undefined, '--dry-run')
    assert.equal(dryRun.matched.length, 2)
    assert.equal(local.cards.stable.pullRequestUrls, undefined)
    const synced = await run('sync-open-prs')
    assert.equal(synced.matched.length, 2)
    assert.deepEqual(local.cards.stable.pullRequestUrls, [1, 2].map(number =>
      `https://github.com/mobius-os/app-kanban/pull/${number}`))
    assert.equal(local.cards.stable.pullRequestUrl, local.cards.stable.pullRequestUrls[0])
    const retried = await run('sync-open-prs')
    assert.equal(local.cards.stable.pullRequestUrls.length, 2, 'retry does not duplicate links')
    assert.deepEqual(retried.skipped.map(item => item.reason), ['already linked', 'already linked'],
      'a PR already linked to a card is never matched again')

    await t.test('sync links a match beyond the first fifty results once', async () => {
      search = page => (page === 1 ? results(51, firstPage) : secondPage)
      const writesBefore = cacheWrites
      const plan = await run('sync-open-prs', undefined, '--dry-run')
      assert.deepEqual(plan.matched.map(row => row.pr), [pull(51).html_url])
      assert.equal(plan.skipped.length, 50)
      assert.equal(cacheWrites, writesBefore)
      assert.deepEqual((await run('sync-open-prs')).matched, plan.matched)
      const linked = [1, 2, 51].map(number => pull(number).html_url)
      assert.deepEqual(local.cards.stable.pullRequestUrls, linked)
      const again = await run('sync-open-prs')
      assert.deepEqual(again.matched, [])
      assert.deepEqual(again.skipped.at(-1), { pr: pull(51).html_url, title: 'Fixture card', reason: 'already linked' })
      assert.deepEqual(local.cards.stable.pullRequestUrls, linked)
      assert.equal(cacheWrites, writesBefore + 1)
    })
    search = ordinarySearch

    local.cards.stable.checklist = [{ id: 'check-1', text: 'Review', done: false }]
    await run('set-checklist-item', { cardId: 'stable', itemId: 'check-1', done: true })
    assert.equal(local.cards.stable.checklist[0].done, true)
    await assert.rejects(run('set-checklist-item', { cardId: 'stable', itemId: 'stale', done: true }), /Checklist item was not found/)

    const added = await run('add-checklist-item', { cardId: 'stable', itemId: 'check-2', text: '  Ship  ' })
    assert.deepEqual(added.card.checklist.at(-1), { id: 'check-2', text: 'Ship', done: false })
    await run('add-checklist-item', { cardId: 'stable', itemId: 'check-2', text: 'Ship' })
    assert.deepEqual(local.cards.stable.checklist.map(item => item.id), ['check-1', 'check-2'],
      'a retried add with the same itemId does not duplicate the item')
    const generated = await run('add-checklist-item', { cardId: 'stable', text: 'Announce', done: true })
    assert.equal(local.cards.stable.checklist.find(item => item.text === 'Announce').done, true)
    assert.ok(generated.card.checklist.at(-1).id)
    await assert.rejects(run('add-checklist-item', { cardId: 'stable', text: '   ' }), /non-empty text/)
    await assert.rejects(run('add-checklist-item', { cardId: 'missing', text: 'Orphan' }), /Card was not found/)
    await assert.rejects(run('add-checklist-item', { cardId: 'stable', itemId: 'check-2', text: 'Different' }), /Conflict/)

    await run('rename-checklist-item', { cardId: 'stable', itemId: 'check-2', text: ' Ship it ' })
    assert.equal(local.cards.stable.checklist.find(item => item.id === 'check-2').text, 'Ship it')
    await assert.rejects(run('rename-checklist-item', { cardId: 'stable', itemId: 'check-2', text: ' ' }), /non-empty text/)
    await assert.rejects(run('rename-checklist-item', { cardId: 'stable', itemId: 'stale', text: 'Nope' }), /Checklist item was not found/)
    assert.equal(local.cards.stable.checklist.find(item => item.id === 'check-2').text, 'Ship it')

    await run('remove-checklist-item', { cardId: 'stable', itemId: 'check-2' })
    assert.equal(local.cards.stable.checklist.some(item => item.id === 'check-2'), false)
    await assert.rejects(run('remove-checklist-item', { cardId: 'stable', itemId: 'check-2' }), /Checklist item was not found/)
    await assert.rejects(run('remove-checklist-item', { cardId: 'stable', itemId: '__proto__' }), /itemId/)
    local.cards.stable.checklist = [{ id: 'check-1', text: 'Review', done: true }]
    await assertDuplicateAddsAreHonest(() => local)
    await assertNoNeedlessPrivateSaves()

    local.cards.stable.pullRequestUrls = []
    local.cards.stable.pullRequestUrl = ''
    local.cards.stable.assignee = ''
    assert.equal((await run('sync-open-prs', undefined, '--dry-run')).matched.length, 0,
      'unassigned cards are not claimed')
    local.cards.stable.assignee = '@alice'
    assert.equal((await run('sync-open-prs', undefined, '--dry-run')).matched.length, 2,
      'the UI handle representation matches the connected GitHub owner')

    const completion = { title: 'Fixture card', summary: 'Shipped the exact task', link: 'https://github.com/mobius-os/app-kanban/pull/19' }
    assert.equal((await run('complete-matching-card', completion)).status, 'saved')
    assert.match(local.cards.stable.notes, /Shipped the exact task/)
    assert.deepEqual(local.columns[1].cardIds, ['stable'])

    // An idempotent retry still repairs the destination column without
    // duplicating the completion note.
    await run('move-card', { cardId: 'stable', toColumnId: 'todo' })
    assert.equal((await run('complete-matching-card', completion)).status, 'already-saved')
    assert.deepEqual(local.columns[1].cardIds, ['stable'])
    assert.equal(local.cards.stable.notes.match(/pull\/19/g).length, 1)
    assert.match(local.cards.stable.notes, /^PR: https:\/\/github\.com\/mobius-os\/app-kanban\/pull\/19$/mu)
    assert.deepEqual(local.cards.stable.pullRequestUrls, ['https://github.com/mobius-os/app-kanban/pull/19'],
      'a completion PR also appears in the card’s linked pull requests, once')
    const { link, ...legacyCompletion } = completion
    assert.equal((await run('complete-matching-card', { ...legacyCompletion, prUrl: link })).status, 'already-saved',
      'the original prUrl input name is still accepted')
    await assert.rejects(run('complete-matching-card', { ...completion, link: 'not a url' }), /link, when given, must be a valid http\(s\) URL/)
    await assert.rejects(run('complete-matching-card', { ...completion, title: 'Similar card' }), /No Kanban card exactly matches/)

    hiddenUnavailable = true
    const writesBeforePartialDiscovery = cacheWrites
    await assert.rejects(run('complete-matching-card', completion), /Cannot safely complete a card by title while 1 recorded board is unavailable/)
    assert.equal(cacheWrites, writesBeforePartialDiscovery)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('CLI create-board makes a private board through a create-only write and returns its lists', async () => {
  const boards = {}
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    let body = ''
    for await (const chunk of req) body += chunk
    const send = value => res.end(JSON.stringify(value))
    if (req.url === '/api/apps/') return send([{ id: 1, slug: 'kanban' }])
    const board = req.url.match(/^\/api\/storage\/apps\/1\/(boards\/[^/?]+\.json)$/)
    if (board && req.method === 'PUT') {
      if (req.headers['if-none-match'] !== '*' || boards[board[1]]) { res.writeHead(412); return send({}) }
      boards[board[1]] = JSON.parse(body); res.writeHead(204); return res.end()
    }
    if (board && boards[board[1]]) { res.setHeader('ETag', '"v1"'); return send(boards[board[1]]) }
    if (req.url === '/api/apps/1/service/boards') return send({ hosted: [], joined: [] })
    res.writeHead(404); send({})
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const child = spawn(process.execPath, ['scripts/kanban.mjs', 'create-board'], {
      env: { ...process.env, API_BASE_URL: base, AGENT_TOKEN: 'fixture' },
    })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stdin.end(JSON.stringify({ title: '  Code health  ' }))
    const code = await new Promise(resolve => child.on('close', resolve))
    assert.equal(code, 0)
    const result = JSON.parse(out)
    assert.equal(result.status, 'saved')
    assert.equal(result.title, 'Code health')
    assert.deepEqual(result.columns.map(column => column.name), ['To do', 'In progress', 'Done'])
    assert.equal(boards[`boards/${result.boardId}.json`].title, 'Code health')
  } finally {
    server.close()
  }
})
