// Card data for the pages that DISPLAY cards already dealt (tournament pool, sealed, draft,
// results), by reference. Browser only: pool generation keeps reading the set files through
// `fetchSet`, because a seeded draw picks cards by their index in those files.
//
// 1. The cards API, which returns just the cards asked for (one small request per 100 refs,
//    instead of a ~1 MB file per set).
// 2. For whatever is still missing, the community set files.
// Each source is retried, and what could not be loaded is REPORTED, never dropped: a missing
// set used to leave the player with bare references and no way to tell why.
import { fetchSet, needsCardApi, normalizeAlteredCore, apiLocale } from './cardData.js'
import { endpoints } from './endpoints.js'

const BATCH_SIZE = 100 // the API refuses more than 200
const API_TIMEOUT_MS = 12000
const DB_TIMEOUT_MS = 45000 // ~1 MB: slow networks need the time
const RETRY_DELAY_MS = 600

const cache = new Map() // `${ref}_${lang}` -> card, successes only

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const httpError = status => Object.assign(new Error(`HTTP ${status}`), { status })
const reasonOf = err => (err?.status ? `HTTP ${err.status}` : String(err?.message || err || 'unknown error').slice(0, 120))

// Rejects with "timeout" after `ms`, headers received or not. AbortController rather than
// AbortSignal.timeout, which older iOS versions lack.
async function withTimeout(ms, run) {
  const controller = new AbortController()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('timeout'), { timedOut: true }))
      controller.abort()
    }, ms)
  })
  try {
    return await Promise.race([run(controller.signal), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function fetchBatch(references, lang) {
  return withTimeout(API_TIMEOUT_MS, async signal => {
    const res = await fetch(`${endpoints().cardsApiUrl}/api/cards/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ references }),
      signal,
    })
    if (!res.ok) throw httpError(res.status)
    const cards = await res.json()
    if (!Array.isArray(cards)) throw new Error('unexpected response')
    return cards.map(raw => normalizeAlteredCore(raw, apiLocale(lang), lang))
  })
}

// One chunk, tried twice. After a timeout the other source is a better bet than waiting again.
async function loadChunk(references, lang) {
  try {
    return { cards: await fetchBatch(references, lang) }
  } catch (err) {
    if (err.timedOut) return { cards: [], error: reasonOf(err) }
  }
  await wait(RETRY_DELAY_MS)
  try {
    return { cards: await fetchBatch(references, lang) }
  } catch (err) {
    return { cards: [], error: reasonOf(err) }
  }
}

const loadSetFile = (setCode, lang) => withTimeout(DB_TIMEOUT_MS, signal => fetchSet(setCode, lang, { signal }))

// Set files: all at once, then the ones that failed again, one at a time.
async function loadSetFiles(setCodes, lang) {
  const cards = [], errors = {}
  const retry = []
  await Promise.all(setCodes.map(async code => {
    try {
      cards.push(...await loadSetFile(code, lang))
    } catch (err) {
      errors[code] = reasonOf(err)
      if (!err.timedOut && err.status !== 404) retry.push(code)
    }
  }))
  if (retry.length) await wait(RETRY_DELAY_MS)
  for (const code of retry) {
    try {
      cards.push(...await loadSetFile(code, lang))
      delete errors[code]
    } catch (err) {
      errors[code] = reasonOf(err)
    }
  }
  return { cards, errors }
}

/**
 * Loads the cards of `references` (duplicates allowed). Uniques and non-booster printings are
 * ignored: `fetchUniques` resolves those.
 * @returns {Promise<{ cards: {[ref: string]: object},
 *   failures: { setCode: string, refs: string[], apiError: string, dbError: string }[] }>}
 */
export async function loadDisplayCards(references, lang = 'EN') {
  const refs = [...new Set(references)].filter(r => r && !needsCardApi(r))
  const missing = () => refs.filter(r => !cache.has(`${r}_${lang}`))
  const keep = loaded => {
    const wanted = new Set(refs)
    for (const card of loaded) if (wanted.has(card.reference)) cache.set(`${card.reference}_${lang}`, card)
  }

  const apiErrors = {}
  const toFetch = missing()
  const chunks = []
  for (let i = 0; i < toFetch.length; i += BATCH_SIZE) chunks.push(toFetch.slice(i, i + BATCH_SIZE))
  await Promise.all(chunks.map(async chunk => {
    const { cards, error } = await loadChunk(chunk, lang)
    keep(cards)
    if (error) for (const ref of chunk) apiErrors[ref] = error
  }))

  const bySet = {}
  for (const ref of missing()) (bySet[ref.split('_')[1]] ??= []).push(ref)
  let dbErrors = {}
  if (Object.keys(bySet).length) {
    console.warn('[cards] cards API incomplete, falling back to the set files:', Object.keys(bySet).join(', '))
    const files = await loadSetFiles(Object.keys(bySet), lang)
    keep(files.cards)
    dbErrors = files.errors
  }

  const stillMissing = new Set(missing())
  const failures = Object.entries(bySet)
    .map(([setCode, setRefs]) => ({ setCode, refs: setRefs.filter(r => stillMissing.has(r)) }))
    .filter(f => f.refs.length)
    .map(f => ({ ...f, apiError: apiErrors[f.refs[0]] ?? 'not found', dbError: dbErrors[f.setCode] ?? 'not found' }))

  const cards = {}
  for (const ref of refs) {
    const card = cache.get(`${ref}_${lang}`)
    if (card) cards[ref] = card
  }
  return { cards, failures }
}

/** Every distinct card reference found anywhere in a room state. */
export function cardRefsIn(value) {
  if (value == null) return []
  return [...new Set(JSON.stringify(value).match(/ALT_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+/g) ?? [])]
}
