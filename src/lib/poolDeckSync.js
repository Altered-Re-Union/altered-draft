// Saves the deck being built on a sealed pool to decks-api and links it to the pool
// (TournamentPoolView.jsx's throttled sync). Pure orchestration, decks-api / altered-draft
// calls injected.
//
// Order matters for a NEW deck: the decks API validates a sealed deck as soon as it is
// saved, by asking altered-draft for the pool linked to that deck id — a link that only
// exists once syncPoolDeck has run. So a new deck is created, linked, and then saved once
// more: the decks API re-validates on that save, with the link in place. The same
// sequence as the backend's ensureDeck (api/_lib/tournamentPool.js).
//
// isDraft is never sent: DeckApi owns it (sealed decks are always archived there, i.e.
// hidden from BGA's own deck lists — BGA gets sealed decks from altered-draft instead),
// and legality is computed by the decks API, not signalled through isDraft.

/**
 * @param {object} p
 * @param {string} p.poolId
 * @param {string|null} p.deckId - the deck currently linked to the pool, if any
 * @param {{ name, deckCards, format }} p.summary
 * @param {string|null} p.heroRef
 * @param {string|null} p.faction
 * @param {number} p.cardQuantity
 * @param {{ createDeck, updateDeck, syncPoolDeck }} deps - src/lib/decks.js + tournamentApi.js
 * @returns {Promise<object>} the updated pool (syncPoolDeck's response)
 */
export async function syncDeckToPool({ poolId, deckId, summary, heroRef, faction, cardQuantity }, { createDeck, updateDeck, syncPoolDeck }) {
  const link = id => syncPoolDeck(poolId, { deckId: id, name: summary.name, heroRef, faction, cardQuantity })

  if (deckId) {
    try {
      await updateDeck(deckId, summary)
      return await link(deckId)
    } catch (e) {
      // The deck we last synced to was deleted server-side (e.g. from the deckbuilder):
      // recreate it below instead of repeating this same 404 on every future edit.
      if (e.status !== 404) throw e
    }
  }

  const created = await createDeck(summary)
  const pool = await link(created.id)
  // The deck is created and linked: losing that would make the next sync create ANOTHER
  // deck. If this re-validating save fails, keep the link — the next sync saves it again
  // (and DeckApi also re-checks an illegal sealed deck when BGA loads it).
  try {
    await updateDeck(created.id, { name: summary.name })
  } catch (e) {
    console.warn(`syncDeckToPool: could not re-save deck ${created.id} after linking it: ${e?.message}`)
  }
  return pool
}
