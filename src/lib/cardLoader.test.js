import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const API = 'https://cards.alteredcore.org/api/cards/batch'
const CORE = 'ALT_CORE_B_AX_04_C', CORE2 = 'ALT_CORE_B_AX_05_R2', ALIZE = 'ALT_ALIZE_B_BR_32_C'

const apiCard = (reference, over = {}) => ({
  reference, name: { en: `api ${reference}`, fr: `fr ${reference}` }, faction: { code: 'AX', name: 'Axiom' },
  rarity: { reference: reference.endsWith('_C') ? 'COMMON' : 'RARE' }, cardType: { reference: 'CHARACTER' },
  mainCost: 2, recallCost: 1, forestPower: 1, mountainPower: 2, oceanPower: 3, ...over,
})
const dbCard = reference => ({
  reference, name: `db ${reference}`, mainFaction: { reference: 'AX', name: 'Axiom' }, rarity: { reference: 'COMMON' },
  cardType: { reference: 'CHARACTER' }, elements: { MAIN_COST: '#2#', RECALL_COST: '1' },
})
const ok = body => ({ ok: true, status: 200, json: async () => body })
const http = status => ({ ok: false, status, json: async () => ({}) })
const hang = (url, { signal } = {}) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))))
const DB_REFS = { CORE: [CORE, CORE2], ALIZE: [ALIZE] }
const setOfUrl = url => /\/([A-Z]+)_[A-Z]{2}\.json$/.exec(url)?.[1]

describe('loadDisplayCards', () => {
  const originalFetch = global.fetch
  let load, api, db, apiCalls, dbCalls

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    ;({ loadDisplayCards: load } = await import('./cardLoader.js'))
    apiCalls = []
    dbCalls = []
    api = refs => ok(refs.map(r => apiCard(r)))
    db = set => ok(DB_REFS[set].map(dbCard))
    global.fetch = vi.fn(async (url, opts) => {
      if (url === API) {
        const refs = JSON.parse(opts.body).references
        apiCalls.push(refs)
        return api(refs, url, opts)
      }
      dbCalls.push(setOfUrl(url))
      return db(setOfUrl(url), url, opts)
    })
  })
  afterEach(() => {
    global.fetch = originalFetch
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const run = async (refs, lang) => {
    const p = load(refs, lang)
    await vi.runAllTimersAsync()
    return p
  }

  it('asks the cards API once for the distinct refs, and never the set files', async () => {
    const { cards, failures } = await run([CORE, ALIZE, CORE])
    expect(apiCalls).toEqual([[CORE, ALIZE]])
    expect(dbCalls).toEqual([])
    expect(failures).toEqual([])
    expect(cards[CORE]).toMatchObject({ reference: CORE, name: `api ${CORE}`, faction: 'AX', rarity: 'C', mainCost: 2 })
    expect(cards[CORE].imagePath).toContain('/cards/en/CORE/')
  })

  it('leaves uniques and promo prints to fetchUniques', async () => {
    await run(['ALT_CORE_B_AX_04_U_1437', 'ALT_BISE_P_BR_64_C', undefined])
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('splits large pools under the API limit of 200 refs per call', async () => {
    const refs = Array.from({ length: 250 }, (_, i) => `ALT_CORE_B_AX_${i}_C`)
    const { cards } = await run(refs)
    expect(apiCalls.map(c => c.length)).toEqual([100, 100, 50])
    expect(Object.keys(cards)).toHaveLength(250)
  })

  it('names the cards in the requested language', async () => {
    expect((await run([CORE], 'FR')).cards[CORE].name).toBe(`fr ${CORE}`)
  })

  it('keeps loaded cards: a second call makes no request', async () => {
    await run([CORE])
    await run([CORE])
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('retries the API before falling back', async () => {
    let n = 0
    api = refs => { if (n++ === 0) throw new TypeError('Load failed'); return ok(refs.map(r => apiCard(r))) }
    const { cards, failures } = await run([CORE])
    expect(apiCalls).toHaveLength(2)
    expect(dbCalls).toEqual([])
    expect(cards[CORE].name).toBe(`api ${CORE}`)
    expect(failures).toEqual([])
  })

  it('falls back to the set files when the API is down', async () => {
    api = () => http(503)
    const { cards, failures } = await run([CORE, ALIZE])
    expect(dbCalls.sort()).toEqual(['ALIZE', 'CORE'])
    expect(cards[ALIZE].name).toBe(`db ${ALIZE}`)
    expect(failures).toEqual([])
  })

  it('starts the set files after 3 s when the API is slow, without waiting for it', async () => {
    api = (refs, url, opts) => hang(url, opts)
    let done = false
    const p = load([CORE]).then(r => { done = true; return r })
    await vi.advanceTimersByTimeAsync(2900)
    expect(dbCalls).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(done).toBe(true)
    expect((await p).cards[CORE].name).toBe(`db ${CORE}`)
  })

  it('uses a slow API answer when the set files fail', async () => {
    api = refs => new Promise(resolve => setTimeout(() => resolve(ok(refs.map(r => apiCard(r)))), 8000))
    db = () => http(503)
    const { cards, failures } = await run([CORE])
    expect(cards[CORE].name).toBe(`api ${CORE}`)
    expect(failures).toEqual([])
  })

  it('hands over the cards as they arrive, without waiting for a slow set', async () => {
    api = () => http(503)
    db = (set, url, opts) => set === 'ALIZE' ? hang(url, opts) : ok(DB_REFS[set].map(dbCard))
    const seen = []
    const p = load([CORE, ALIZE], 'EN', cards => seen.push(Object.keys(cards)))
    await vi.advanceTimersByTimeAsync(2000)
    expect(seen).toEqual([[CORE]])
    await vi.runAllTimersAsync()
    expect((await p).failures.map(f => f.setCode)).toEqual(['ALIZE'])
  })

  it('moves on without a second try when the API hangs', async () => {
    api = (refs, url, opts) => hang(url, opts)
    const { cards } = await run([CORE])
    expect(apiCalls).toHaveLength(1)
    expect(cards[CORE].name).toBe(`db ${CORE}`)
  })

  it('times out a response whose body never arrives', async () => {
    api = () => ({ ok: true, status: 200, json: () => new Promise(() => {}) })
    expect((await run([CORE])).cards[CORE].name).toBe(`db ${CORE}`)
  })

  it('fetches only the sets of the cards the API left out', async () => {
    api = refs => ok(refs.filter(r => r !== ALIZE).map(r => apiCard(r)))
    const { cards, failures } = await run([CORE, ALIZE])
    expect(dbCalls).toEqual(['ALIZE'])
    expect(cards[CORE].name).toBe(`api ${CORE}`)
    expect(cards[ALIZE].name).toBe(`db ${ALIZE}`)
    expect(failures).toEqual([])
  })

  it('treats an unexpected API body as a failure', async () => {
    api = () => ok({ error: 'nope' })
    expect((await run([CORE])).cards[CORE].name).toBe(`db ${CORE}`)
  })

  // The reported bug: with two sets, one of the two files failed on every load.
  it('retries a set file that failed once', async () => {
    api = () => { throw new TypeError('Load failed') }
    let n = 0
    db = set => { if (set === 'ALIZE' && n++ === 0) throw new TypeError('Load failed'); return ok(DB_REFS[set].map(dbCard)) }
    const { cards, failures } = await run([CORE, ALIZE])
    expect(Object.keys(cards).sort()).toEqual([ALIZE, CORE])
    expect(failures).toEqual([])
  })

  it('reports the set, its cards and both reasons when everything failed, keeping the rest', async () => {
    api = () => http(503)
    db = set => { if (set === 'ALIZE') throw new TypeError('Load failed'); return ok(DB_REFS[set].map(dbCard)) }
    const { cards, failures } = await run([CORE, ALIZE])
    expect(Object.keys(cards)).toEqual([CORE])
    expect(failures).toEqual([{ setCode: 'ALIZE', refs: [ALIZE], apiError: 'HTTP 503', dbError: 'Load failed' }])
  })

  it('reports a timeout as such', async () => {
    api = (refs, url, opts) => hang(url, opts)
    db = (set, url, opts) => hang(url, opts)
    expect((await run([CORE])).failures).toEqual([{ setCode: 'CORE', refs: [CORE], apiError: 'timeout', dbError: 'timeout' }])
  })

  it('reports a card neither source knows, without retrying a missing file', async () => {
    api = () => ok([])
    db = () => http(404)
    const { failures } = await run(['ALT_NOPE_B_AX_01_C'])
    expect(dbCalls).toHaveLength(1)
    expect(failures).toEqual([{ setCode: 'NOPE', refs: ['ALT_NOPE_B_AX_01_C'], apiError: 'not found', dbError: 'HTTP 404' }])
  })

  it('does not remember a failure: a later call loads the cards', async () => {
    api = () => http(503)
    db = () => http(503)
    expect((await run([CORE])).failures).toHaveLength(1)
    api = refs => ok(refs.map(r => apiCard(r)))
    expect((await run([CORE])).failures).toEqual([])
  })
})

describe('cardRefsIn', () => {
  it('collects every distinct card ref of a room state', async () => {
    const { cardRefsIn } = await import('./cardLoader.js')
    const state = { packs: { 0: [CORE, ALIZE] }, picks: { 0: [CORE] }, remainingPacks: [[CORE2]], pickDeadline: '2026|30', config: { freeHeroPool: ['ALT_BISE_P_BR_64_C'] }, lastBlind: { ref: 'ALT_CORE_B_AX_04_U_1437' } }
    expect(cardRefsIn(state).sort()).toEqual([CORE, CORE2, ALIZE, 'ALT_BISE_P_BR_64_C', 'ALT_CORE_B_AX_04_U_1437'].sort())
    expect(cardRefsIn(null)).toEqual([])
  })
})
