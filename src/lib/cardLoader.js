// Card data for the pages that DISPLAY cards already dealt (tournament pool, sealed, draft,
// results), by reference. Browser only: pool generation keeps reading the set files through
// `fetchSet`, because a seeded draw picks cards by their index in those files.
//
// 1. The cards API, which returns just the cards asked for, up to 100 refs per request.
// 2. For whatever is still missing after a few seconds, the community set files (a whole set
//    each).
// A failed request is tried once more (not after a timeout, nor for a set file that does not
// exist), and what could not be loaded is REPORTED, never dropped: a missing set used to leave
// the player with bare references and no way to tell why.
import { fetchSet, needsCardApi, normalizeAlteredCore, apiLocale } from './cardData.js'
import { endpoints } from './endpoints.js'

const BATCH_SIZE = 100 // the API refuses more than 200
const API_TIMEOUT_MS = 12000
const API_HEAD_START_MS = 3000 // then the set files start too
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

// Set files: all at once, then the ones that failed again, one at a time. Each file goes to
// `keep` as it lands; `errors` gets the reason of the sets that could not be loaded.
async function loadSetFiles(setCodes, lang, keep, errors) {
  const retry = []
  await Promise.all(setCodes.map(async code => {
    try {
      keep(await loadSetFile(code, lang))
    } catch (err) {
      errors[code] = reasonOf(err)
      if (!err.timedOut && err.status !== 404) retry.push(code)
    }
  }))
  if (retry.length) await wait(RETRY_DELAY_MS)
  for (const code of retry) {
    try {
      keep(await loadSetFile(code, lang))
      delete errors[code]
    } catch (err) {
      errors[code] = reasonOf(err)
    }
  }
}

/**
 * Loads the cards of `references` (duplicates allowed). Uniques and non-booster printings are
 * ignored: `fetchUniques` resolves those.
 * @param {(cards: {[ref: string]: object}) => void} [onCards] - called with each group of cards
 *   as it arrives, so a slow source never holds back what is already there.
 * @returns {Promise<{ cards: {[ref: string]: object},
 *   failures: { setCode: string, refs: string[], apiError: string, dbError: string }[] }>}
 */
export async function loadDisplayCards(references, lang = 'EN', onCards = () => {}) {
  const refs = [...new Set(references)].filter(r => r && !needsCardApi(r))
  const wanted = new Set(refs)
  const missing = () => refs.filter(r => !cache.has(`${r}_${lang}`))
  const cached = () => Object.fromEntries(refs.map(r => [r, cache.get(`${r}_${lang}`)]).filter(([, card]) => card))

  let onComplete
  const complete = new Promise(resolve => { onComplete = resolve })
  const keep = loaded => {
    const fresh = {}
    for (const card of loaded) {
      if (!wanted.has(card.reference) || cache.has(`${card.reference}_${lang}`)) continue
      cache.set(`${card.reference}_${lang}`, card)
      fresh[card.reference] = card
    }
    if (Object.keys(fresh).length) onCards(fresh)
    if (!missing().length) onComplete()
  }

  const toFetch = missing()
  if (!toFetch.length) return { cards: cached(), failures: [] }
  if (toFetch.length < refs.length) onCards(cached())

  const apiErrors = {}
  const chunks = []
  for (let i = 0; i < toFetch.length; i += BATCH_SIZE) chunks.push(toFetch.slice(i, i + BATCH_SIZE))
  const api = Promise.all(chunks.map(async chunk => {
    const { cards, error } = await loadChunk(chunk, lang)
    if (error) for (const ref of chunk) apiErrors[ref] = error
    keep(cards)
  }))
  // A slow API is not cancelled, but the set files start without waiting for it any longer.
  await Promise.race([api, wait(API_HEAD_START_MS)])

  const bySet = {}
  for (const ref of missing()) (bySet[ref.split('_')[1]] ??= []).push(ref)
  const setCodes = Object.keys(bySet)
  if (!setCodes.length) return { cards: cached(), failures: [] }

  console.warn('[cards] cards API slow or incomplete, falling back to the set files:', setCodes.join(', '))
  const dbErrors = {}
  await Promise.race([complete, Promise.all([api, loadSetFiles(setCodes, lang, keep, dbErrors)])])

  const stillMissing = new Set(missing())
  const failures = setCodes
    .map(setCode => ({ setCode, refs: bySet[setCode].filter(r => stillMissing.has(r)) }))
    .filter(f => f.refs.length)
    .map(f => ({ ...f, apiError: apiErrors[f.refs[0]] ?? 'not found', dbError: dbErrors[f.setCode] ?? 'not found' }))
  return { cards: cached(), failures }
}

/** Every distinct card reference found anywhere in a room state. */
export function cardRefsIn(value) {
  if (value == null) return []
  return [...new Set(JSON.stringify(value).match(/ALT_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+/g) ?? [])]
}
