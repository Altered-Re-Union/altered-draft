// Regenerates a tournament sealed pool from a sealed_pools row (poolStore.js) — the
// nonce/binding model, replacing the earlier time-window-based event lookup.
import { buildPool } from '../../src/lib/poolBuilder.js'
import { configFromLegacyFormat } from '../../src/lib/tournamentConfig.js'
import { fetchSet, fetchUniques, isUniqueRef, SETS } from '../../src/lib/cardData.js'
import { getPoolById, linkMintedDeck, updateDeckSummary } from '../../src/lib/poolStore.js'
import { buildRandomDeck } from '../../src/lib/randomDeck.js'
import { setCodeFromRef } from '../../src/lib/assets.js'
import { endpoints } from '../../src/lib/endpoints.js'

/**
 * LEGACY rows only (created before pools were stored): regenerates the pool from the
 * row's snapshot columns + nonce. Bit-for-bit the pre-storage behaviour, via poolBuilder.
 * Used by loadPool() below and by scripts/freeze-sealed-pools.mjs.
 */
export async function regeneratePool(sub, poolRow) {
  const { cards, boosters } = await buildPool(sub, { config: configFromLegacyFormat(poolRow), nonce: poolRow.nonce })
  return { counts: cards, boosters }
}

/** The pool's contents: stored on the row when present, else regenerated (legacy rows). */
export async function loadPool(sub, poolRow) {
  if (poolRow.cards) return { counts: poolRow.cards, boosters: poolRow.boosters ?? [] }
  return regeneratePool(sub, poolRow)
}

/** Just the flat counts (deck-validation / summary callers). */
export async function loadPoolCounts(sub, poolRow) {
  return (await loadPool(sub, poolRow)).counts
}

/**
 * Card lookup (reference -> normalized card) for an arbitrary ref list drawn from a pool's
 * card counts. The sets present in the refs cover everything except uniques, which get resolved
 * individually — mirrors TournamentPoolView.jsx's own pool-load cardMap build.
 * Only codes known to SETS are fetched: deck refs are user-editable on decks-api, and a
 * malformed ref or a set the community DB does not serve would make fetchSet throw and skip
 * the whole deck reconciliation (the stray card just stays out of the map). A failure on a
 * known set still throws (transient error, handled by the callers).
 */
async function buildCardMap(refs) {
  const setCodes = [...new Set(refs.filter(r => !isUniqueRef(r)).map(setCodeFromRef))]
    .filter(code => SETS.some(s => s.code === code))
  const sets = await Promise.all(setCodes.map(code => fetchSet(code)))
  const map = {}
  for (const cards of sets) for (const c of cards) map[c.reference] = c
  const uniqueRefs = refs.filter(r => isUniqueRef(r) && !map[r])
  if (uniqueRefs.length) {
    const uCards = await fetchUniques(uniqueRefs)
    for (const c of uCards) map[c.reference] = c
  }
  return map
}

const DECKS_API = `${endpoints().decksApiUrl}/api/decks`

function toDeckCards(refs) {
  const counts = {}
  for (const ref of refs) counts[ref] = (counts[ref] ?? 0) + 1
  return Object.entries(counts).map(([cardReference, quantity]) => ({
    cardReference, quantity: Math.max(1, Math.min(quantity, 99)),
  }))
}

// Same shape as decks.js's deckCardsToRefs (frontend) — duplicated here rather than
// imported, since that module pulls in browser-only auth code (reunion.js).
function deckCardsToRefs(deck) {
  const cards = deck?.deckCards ?? deck?.cards ?? []
  const refs = []
  for (const c of cards) {
    const ref = String(c.cardReference ?? c.reference ?? '').toUpperCase()
    const qty = Math.max(1, parseInt(c.quantity ?? 1, 10) || 1)
    if (ref) for (let i = 0; i < qty; i++) refs.push(ref)
  }
  return refs
}

// "Invalid " is the literal token the BGA-side integration matches on (see
// TournamentPoolView.jsx, whose throttled sync enforces this same rule + prefix on every
// app-side edit).
const INVALID_PREFIX = 'Invalid '
// Flags an unreviewed auto-built deck (see ensureDeck below); stripped/dropped the moment
// the player makes their own edit, since TournamentPoolView.jsx's sync never adds it back.
const RANDOM_PREFIX = 'Random '

// The base deck name (no date, no prefix) always tracks the tournament this pool is/will be
// bound to — the real tournament name once bound (see poolStore.js's bindTournamentId),
// else a generic placeholder for the still-pending preparation pool or the out-of-tournament
// normal pool. Fixed English (no user locale available on this backend-only path) — mirrors
// TournamentPoolView.jsx's own fallback strings, which recompute the same name from the
// player's own sync and take over as soon as they touch their deck.
function baseDeckName(poolRow) {
  if (poolRow.kind === 'tournament') return poolRow.tournament_name || 'Next tournament sealed set 6'
  return 'Sealed set 6 · out of tournament'
}

function isSealedValid(refs, cardMap) {
  const heroCount = refs.filter(r => cardMap[r]?.cardType === 'HERO').length
  const factions = new Set(refs.map(r => cardMap[r]?.faction).filter(Boolean))
  return refs.length >= 30 && factions.size <= 3 && heroCount <= 1
}

// DeckApi wants the `write-deck` scope on writes, and the token BGA forwards (the deck-list call)
// only has `read-decks`. DeckApi accepts this key (its ApiKeys:AlteredDraft) in place of the
// scope, on sealed decks only; the player's token still says whose deck it is. Server-side only:
// never add it to endpoints.js, whose config is partly served to the browser.
function decksApiWriteHeaders(bearerToken, contentType) {
  const key = (process.env.DECKS_API_KEY || '').trim()
  return {
    Authorization: `Bearer ${bearerToken}`, Accept: 'application/json', 'Content-Type': contentType,
    ...(key ? { 'X-Api-Key': key } : {}),
  }
}

async function patchDeck(deckId, bearerToken, body) {
  const res = await fetch(`${DECKS_API}/${encodeURIComponent(deckId)}`, {
    method: 'PATCH',
    // decks-api's api_platform.yaml restricts PATCH to application/merge-patch+json
    // (patch_formats) — application/json here gets rejected outright.
    headers: decksApiWriteHeaders(bearerToken, 'application/merge-patch+json'),
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`Could not update deck ${deckId} (HTTP ${res.status}).`)
  return res.json()
}

/**
 * Whether `poolRow.deck_id` still exists on decks-api — and, if it does, reconciles it back
 * onto the rules the app's own sync enforces (TournamentPoolView.jsx): a deck edited
 * out-of-band (directly through decks-api, or a third-party deckbuilder) can drift from
 * both `format` and the "Invalid " convention with no signal to invalidate the cached
 * summary on `sealed_pools`, so this always re-derives from the deck's live card list
 * rather than trusting the cache:
 *  - `format` is forced back to `'sealed'` whenever it's anything else.
 *  - the deck's actual legality (>=30 cards, <=3 factions, <=1 hero) drives the "Invalid "
 *    name prefix (added/stripped to match), regardless of whatever name it walked in with.
 *  - `isDraft` is left alone: DeckApi owns it (sealed decks are always archived there, i.e.
 *    hidden from BGA's own deck lists — BGA gets sealed decks from altered-draft) and
 *    re-archived any `isDraft: false` we sent, so forcing it only made every BGA listing
 *    write, re-validate and re-sync the deck for nothing.
 *  - the base name itself is always re-derived from the pool (see baseDeckName below), not
 *    trusted from the deck, so a prep pool getting bound to a real tournament renames its
 *    already-minted deck too.
 * Any reconciling PATCH is written to decks-api immediately, and the pool's cached summary
 * is refreshed to match so later responses (built from the cache, not a live fetch) don't
 * serve the stale name. Returns the (possibly refreshed) pool row, or `null` if the deck is
 * definitively gone (404) — non-404 failures (network hiccup, decks-api outage, an expired
 * bearer token) are NOT treated as "gone", so a transient error can't wipe a perfectly good
 * cached deck.
 */
async function deckStillExists(poolRow, bearerToken) {
  const deckId = poolRow.deck_id
  const res = await fetch(`${DECKS_API}/${encodeURIComponent(deckId)}`, {
    headers: { Authorization: `Bearer ${bearerToken}`, Accept: 'application/json' },
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Could not verify deck ${deckId} (HTTP ${res.status}).`)
  const deck = await res.json()

  const refs = deckCardsToRefs(deck)
  const cardMap = await buildCardMap(refs)
  const valid = isSealedValid(refs, cardMap)
  // Always re-derive the base name from the pool itself (tournament name / placeholder),
  // not from whatever's currently on the deck — so a pool binding to a real tournament (or
  // the tournament's name changing) renames an already-minted deck the next time BGA loads
  // it, same as any other drift this function reconciles. Only the "still unreviewed"
  // Random flag is read off the existing name, since nothing else records that state.
  const isRandom = deck.name?.startsWith(RANDOM_PREFIX) ?? false
  const base = baseDeckName(poolRow)
  const desiredName = isRandom ? `${RANDOM_PREFIX}${base}` : (valid ? base : `${INVALID_PREFIX}${base}`)

  const patch = {}
  if (deck.format !== 'sealed') patch.format = 'sealed'
  if (deck.name !== desiredName) patch.name = desiredName
  if (!Object.keys(patch).length) return poolRow

  try {
    await patchDeck(deckId, bearerToken, patch)
  } catch (e) {
    console.log(`deckStillExists: could not reconcile deck ${deckId}: ${e?.message}`)
    return poolRow
  }

  const heroRef = refs.find(r => cardMap[r]?.cardType === 'HERO') ?? null
  const faction = heroRef ? (cardMap[heroRef]?.faction ?? null) : null
  const updated = await updateDeckSummary(poolRow.id, {
    deckId, name: desiredName, heroRef, faction, cardQuantity: refs.length,
  })
  return updated ?? poolRow
}

/**
 * If `poolRow` has no linked deck yet (or one with zero cards, or one that's since been
 * deleted/edited away on decks-api directly), mints a random valid-shaped deck from the
 * pool's own cards, saves it via decks-api, and caches the summary onto the pool row — so a
 * BGA game that loads before the player has built anything still gets a legal deck instead
 * of none (or a dead deck id that 404s when BGA fetches its content). The name is prefixed
 * "Random " so the BGA-side integration can flag it as unreviewed; any later edit through
 * the app's own deckbuilder overwrites the name (dropping the prefix) the next time it
 * syncs via decks-api, since that sync always recomputes the name from scratch.
 * @returns {Promise<object>} the pool row, updated if a deck was minted (unchanged otherwise)
 * @throws when a deck is needed and could not be saved: `poolRow` then has no deck, or a dead one
 */
export async function ensureDeck(sub, poolRow, bearerToken) {
  if (poolRow.deck_id && poolRow.deck_card_quantity) {
    try {
      const reconciled = await deckStillExists(poolRow, bearerToken)
      if (reconciled) return reconciled
      console.log(`ensureDeck: cached deck ${poolRow.deck_id} for pool ${poolRow.id} no longer exists — reminting`)
    } catch (e) {
      console.log(`ensureDeck: existence check failed for deck ${poolRow.deck_id}, trusting cache: ${e?.message}`)
      return poolRow
    }
  }

  const { counts } = await loadPool(sub, poolRow)
  const cardMap = await buildCardMap(Object.keys(counts))
  const deckCounts = buildRandomDeck(counts, cardMap)
  const refs = Object.entries(deckCounts).flatMap(([ref, qty]) => Array(qty).fill(ref))
  if (!refs.length) return poolRow // the pool itself is empty — nothing to build a deck from

  const heroRef = refs.find(r => cardMap[r]?.cardType === 'HERO') ?? null
  const faction = heroRef ? (cardMap[heroRef]?.faction ?? null) : null
  const name = `${RANDOM_PREFIX}${baseDeckName(poolRow)}`

  // Create, link, then save once more (works with both decks APIs). The decks API validates
  // pool membership by calling BACK into altered-draft's own /api/tournament-pool-by-deck —
  // for a brand-new deck id, that link doesn't exist on our side yet (we only write it
  // below, via linkMintedDeck), so the first validation fails. The save after the link
  // re-validates with the link in place (DeckApi does not cache "no pool linked"). isDraft
  // is not sent: DeckApi owns it (sealed decks are always archived there).
  const res = await fetch(DECKS_API, {
    method: 'POST',
    headers: decksApiWriteHeaders(bearerToken, 'application/json'),
    body: JSON.stringify({ name, format: 'sealed', isPublic: false, deckCards: toDeckCards(refs) }),
  })
  if (!res.ok) throw new Error(`Could not save the random deck (HTTP ${res.status}).`)
  const created = await res.json()

  const updated = await linkMintedDeck(poolRow.id, poolRow.deck_id, {
    deckId: created.id,
    name,
    heroRef,
    faction,
    cardQuantity: refs.length,
  })
  if (!updated) {
    // The pool got a deck meanwhile: that one is played, ours stays unused in the player's decks
    // (deleting needs write-deck, which BGA's token does not have).
    const current = await getPoolById(sub, poolRow.id)
    if (!current?.deck_id) throw new Error(`Pool ${poolRow.id} changed while its random deck was created.`)
    console.log(`ensureDeck: pool ${poolRow.id} already got deck ${current.deck_id}, random deck ${created.id} left unused`)
    return current
  }

  // Now that the pool<->deck link exists on our side, save it again: the decks API
  // re-validates on this PATCH, and this time the pool-membership lookup succeeds.
  try {
    await patchDeck(created.id, bearerToken, { name })
  } catch (e) {
    console.log(`ensureDeck: could not re-save deck ${created.id} after linking it: ${e?.message}`)
  }

  return updated
}

/**
 * Shapes a pool row + its regenerated cards into the response the frontend consumes.
 * Pass `boosters` (from loadPool) to expose the pack-by-pack structure; omit it for
 * callers that only need the flat pool (deck validation / summary updates). Pass
 * `gamesPlayed` (from poolStore.js's countGamesPlayed) when the caller has already fetched
 * it; omitted callers just don't get the field, no extra query forced on every response.
 */
export function poolResponse(poolRow, cardCounts, boosters = null, gamesPlayed = null, extra = {}) {
  return {
    id: poolRow.id,
    kind: poolRow.kind,
    setCode: poolRow.set_code,
    sourceType: poolRow.config?.source?.type ?? 'set',
    tournamentId: poolRow.tournament_id,
    tournamentName: poolRow.tournament_name,
    boundAt: poolRow.bound_at,
    resetAt: poolRow.reset_at,
    cards: cardCounts,
    ...(boosters ? { boosters } : {}),
    ...(gamesPlayed !== null ? { gamesPlayed } : {}),
    ...(poolRow.tournament_ref ? { tournamentRef: poolRow.tournament_ref } : {}),
    ...(extra.tournament ? { tournament: extra.tournament } : {}),
    deck: poolRow.deck_id
      ? {
          id: poolRow.deck_id,
          name: poolRow.deck_name,
          heroRef: poolRow.deck_hero_ref,
          faction: poolRow.deck_faction,
          cardQuantity: poolRow.deck_card_quantity,
        }
      : null,
  }
}
