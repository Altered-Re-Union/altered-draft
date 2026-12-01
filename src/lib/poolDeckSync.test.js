import { describe, it, expect } from 'vitest'
import { syncDeckToPool } from './poolDeckSync.js'

// Records every call in order, so the tests can assert the sequence decks-api sees.
function fakes({ updateFails = null } = {}) {
  const calls = []
  return {
    calls,
    deps: {
      createDeck: async body => { calls.push(['create', body]); return { id: 'new-deck' } },
      updateDeck: async (id, body) => {
        calls.push(['update', id, body])
        if (updateFails && body.deckCards) { const e = new Error('gone'); e.status = updateFails; throw e }
        return { id }
      },
      syncPoolDeck: async (poolId, summary) => { calls.push(['link', poolId, summary.deckId]); return { id: poolId, deck: { id: summary.deckId } } },
    },
  }
}

const summary = { name: 'Cup', deckCards: [{ cardReference: 'X', quantity: 30 }], format: 'sealed' }
const extra = { heroRef: 'H', faction: 'AX', cardQuantity: 30 }

describe('syncDeckToPool', () => {
  it('creates a new deck, links it, and only then saves it again so the decks API re-validates with the link', async () => {
    const { calls, deps } = fakes()
    const pool = await syncDeckToPool({ poolId: 'p1', deckId: null, summary, ...extra }, deps)
    expect(calls).toEqual([
      ['create', summary],
      ['link', 'p1', 'new-deck'],
      ['update', 'new-deck', { name: 'Cup' }],
    ])
    expect(pool.deck.id).toBe('new-deck')
  })

  it('never sends isDraft (DeckApi owns it: sealed decks are always archived there)', async () => {
    const { calls, deps } = fakes()
    await syncDeckToPool({ poolId: 'p1', deckId: null, summary, ...extra }, deps)
    await syncDeckToPool({ poolId: 'p1', deckId: 'd1', summary, ...extra }, deps)
    for (const call of calls) {
      const body = call[0] === 'create' ? call[1] : call[0] === 'update' ? call[2] : {}
      expect(body).not.toHaveProperty('isDraft')
    }
  })

  it('updates an existing linked deck in place (the link already exists, validation can run)', async () => {
    const { calls, deps } = fakes()
    await syncDeckToPool({ poolId: 'p1', deckId: 'd1', summary, ...extra }, deps)
    expect(calls).toEqual([['update', 'd1', summary], ['link', 'p1', 'd1']])
  })

  it('recreates a deck deleted on decks-api with the same create-link-save sequence', async () => {
    const { calls, deps } = fakes({ updateFails: 404 })
    await syncDeckToPool({ poolId: 'p1', deckId: 'gone', summary, ...extra }, deps)
    expect(calls.map(c => c[0])).toEqual(['update', 'create', 'link', 'update'])
    expect(calls[3]).toEqual(['update', 'new-deck', { name: 'Cup' }])
  })

  it('rethrows a non-404 update failure', async () => {
    const { deps } = fakes({ updateFails: 500 })
    await expect(syncDeckToPool({ poolId: 'p1', deckId: 'd1', summary, ...extra }, deps)).rejects.toThrow('gone')
  })
})

describe('syncDeckToPool when the save after linking fails', () => {
  it('still returns the linked pool (the next sync saves the deck again)', async () => {
    const { calls, deps } = fakes()
    deps.updateDeck = async (id, body) => { calls.push(['update', id, body]); if (!body.deckCards) throw new Error('decks-api down'); return { id } }
    const pool = await syncDeckToPool({ poolId: 'p1', deckId: null, summary, ...extra }, deps)
    expect(pool.deck.id).toBe('new-deck')
    expect(calls.map(c => c[0])).toEqual(['create', 'link', 'update'])
  })
})
