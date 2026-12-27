// Integration tests for the user-created tournaments feature (store + handlers) against
// the REAL Postgres of docker-compose.test.yml. Pool generation is mocked (no network):
// buildPool returns a tiny fixed pool, which is all the SQL paths need.
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { query, getPool } from '../../src/lib/db.js'
import {
  getOrCreateNormalPool, resetNormalPool, getOrCreatePreparationPool,
  getOrCreateTournamentPool, getPoolForTournament, bindTournamentId, listBoundTournamentPools,
  countPoolsByTournament, countPoolsByOrigin, poolSummariesForTournaments,
} from '../../src/lib/poolStore.js'
import {
  createTournament, getTournament, getTournamentByBgaId, listTournaments, countOpenTournaments,
  updateTournament, countPoolsForTournament, deleteTournamentIfNoPools, toTournamentJson,
  detachTournament, setTournamentHidden, hiddenBgaTournamentIds,
} from '../../src/lib/tournamentStore.js'

const CONFIG = {
  v: 1, format: 'sealed',
  source: { type: 'set', setCode: 'CYCLONE', boosters: 7 },
  heroes: 'packs',
  uniques: { inBoosters: 1, guaranteed: 0, evenFactions: false },
  excludeBanlist: false,
}
const inDays = n => new Date(Date.now() + n * 86400000)

async function mkTournament(over = {}) {
  const bgaId = over.bgaTournamentId ?? String(Math.floor(Math.random() * 1e9))
  return createTournament({
    name: 'Winter Cup', description: 'desc', bgaUrl: `https://boardgamearena.com/tournament?id=${bgaId}`,
    bgaTournamentId: bgaId, startsAt: inDays(2), endsAt: null, organizerSub: 'org', organizerName: 'Org', config: CONFIG,
    ...over,
  })
}

vi.mock('../../src/lib/poolBuilder.js', async importOriginal => {
  const mod = await importOriginal()
  return {
    ...mod,
    buildPool: vi.fn(async (sub, { config, nonce }) => {
      const sets = config.source.type === 'set' ? [config.source.setCode] : Object.keys(config.source.sets)
      const refs = sets.map(s => `ALT_${s}_B_AX_01_C`)
      return {
        cards: { ...Object.fromEntries(refs.map(r => [r, 2])), [`ALT_${sets[0]}_B_BR_02_R1`]: 1, [`NONCE_${nonce}`]: 1 },
        boosters: [[...refs, ...refs, `ALT_${sets[0]}_B_BR_02_R1`, `NONCE_${nonce}`]],
      }
    }),
  }
})

vi.mock('../../src/lib/cardData.js', async importOriginal => {
  const mod = await importOriginal()
  const card = (reference, faction, cardType = 'CHARACTER') => ({ reference, name: reference, faction, cardType, rarity: 'C' })
  return {
    ...mod,
    fetchSet: vi.fn(async setCode => [card(`ALT_${setCode}_B_AX_01_C`, 'AX', 'HERO'), card(`ALT_${setCode}_B_BR_02_R1`, 'BR')]),
    fetchUniques: vi.fn(async () => []),
  }
})

vi.mock('../../api/_lib/auth.js', async importOriginal => {
  const mod = await importOriginal()
  return { ...mod, verifyUser: vi.fn(async () => null), verifySub: vi.fn(async () => null) }
})
import { verifyUser, verifySub } from '../../api/_lib/auth.js'
import { buildPool } from '../../src/lib/poolBuilder.js'
import bgaDecklist from '../../api/tournament-bga-decklist.js'
import fs from 'node:fs'
import path from 'node:path'
import tournamentsIndex from '../../api/tournaments/index.js'
import tournamentsItem from '../../api/tournaments/[id].js'
import tournamentPoolFor from '../../api/tournaments/[id]/pool.js'
import boundPools from '../../api/tournament-bound-pools.js'
import tournamentHidden from '../../api/tournament-hidden.js'
import { freezeSealedPools } from '../../scripts/freeze-sealed-pools.mjs'
import { replaceBannedCards } from '../../scripts/replace-banned-cards.mjs'

function mockRes() {
  const res = {
    statusCode: null, body: undefined, headers: {},
    status(code) { res.statusCode = code; return res },
    json(payload) { res.body = payload; return res },
    end() { return res },
    setHeader(name, value) { res.headers[name] = value; return res },
  }
  return res
}

async function call(handler, { method = 'GET', body, query: q = {}, auth = true } = {}) {
  const req = { method, body, query: q, url: '/api/x', headers: auth ? { authorization: 'Bearer t' } : {} }
  const res = mockRes()
  await handler(req, res)
  return res
}

const ALICE = { sub: 'alice', name: 'Alice', roles: [], isModerator: false }
const MOD = { sub: 'mod', name: 'Mod', roles: ['mod'], isModerator: true }
const asUser = user => verifyUser.mockImplementation(async req => (req.headers.authorization ? user : null))

beforeEach(async () => {
  await query('TRUNCATE sealed_pool_games, sealed_pools, hidden_tournaments, tournaments')
})

afterAll(async () => {
  await getPool().end()
})

describe('schema', () => {
  it('has the tournaments table and the new sealed_pools columns', async () => {
    const { rows } = await query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'sealed_pools' AND column_name = ANY($1)",
      [['tournament_ref', 'config', 'cards', 'boosters', 'created_by']],
    )
    expect(rows.map(r => r.column_name).sort()).toEqual(['boosters', 'cards', 'config', 'created_by', 'tournament_ref'])
    const t = await query("SELECT 1 FROM information_schema.tables WHERE table_name = 'tournaments'")
    expect(t.rows).toHaveLength(1)
    const v = await query("SELECT 1 FROM information_schema.columns WHERE table_name = 'tournaments' AND column_name = 'visibility'")
    expect(v.rows).toHaveLength(1)
  })
})

describe('legacy flows store their pools', () => {
  it('creates the normal pool with stored cards/boosters, the active format as config, and created_by', async () => {
    const p = await getOrCreateNormalPool('alice', { createdBy: 'page' })
    expect(p.kind).toBe('normal')
    expect(p.config.source.setCode).toBe('EOLE') // seeded by sealed-pools-schema.sql
    expect(p.cards['ALT_EOLE_B_AX_01_C']).toBe(2)
    expect(p.boosters).toHaveLength(1)
    expect(p.created_by).toBe('page')
    const again = await getOrCreateNormalPool('alice')
    expect(again.id).toBe(p.id)
  })

  it('reset regenerates + stores a fresh pool and reports the previous deck', async () => {
    const p = await getOrCreateNormalPool('alice')
    await query("UPDATE sealed_pools SET reset_at = now() - interval '1 hour', deck_id = $2, deck_card_quantity = 30 WHERE id = $1", [p.id, 'deck-1'])
    const r = await resetNormalPool('alice')
    expect(r.previousDeckId).toBe('deck-1')
    expect(r.pool.nonce).not.toBe(p.nonce)
    expect(r.pool.cards[`NONCE_${r.pool.nonce}`]).toBe(1)
    expect(r.pool.deck_id).toBeNull()
    expect(r.pool.config.source.setCode).toBe('EOLE')
  })

  it('still enforces the reset cooldown', async () => {
    await getOrCreateNormalPool('alice')
    await resetNormalPool('alice')
    const second = await resetNormalPool('alice')
    expect(second.cooldownRemainingMs).toBeGreaterThan(0)
  })

  it('creates one stored pending prep pool per player', async () => {
    const p = await getOrCreatePreparationPool('bob', { createdBy: 'bga' })
    expect(p.kind).toBe('tournament')
    expect(p.tournament_id).toBeNull()
    expect(p.tournament_ref).toBeNull()
    expect(p.cards).toBeTruthy()
    expect(p.created_by).toBe('bga')
    expect((await getOrCreatePreparationPool('bob')).id).toBe(p.id)
  })
})

describe('tournamentStore', () => {
  it('creates, reads by id and by BGA id, and rejects a duplicate BGA id', async () => {
    const t = await mkTournament({ bgaTournamentId: '597924' })
    expect(t.format).toBe('sealed')
    expect((await getTournament(t.id)).name).toBe('Winter Cup')
    expect((await getTournamentByBgaId('597924')).id).toBe(t.id)
    expect(await getTournament('not-a-uuid')).toBeNull()
    await expect(mkTournament({ bgaTournamentId: '597924' })).rejects.toMatchObject({ code: 'bga_tournament_taken' })
  })

  it('lists by derived status, ordered by start', async () => {
    const soon = await mkTournament({ name: 'Soon', startsAt: inDays(1) })
    const later = await mkTournament({ name: 'Later', startsAt: inDays(5) })
    const running = await mkTournament({ name: 'Running', startsAt: inDays(-1) })
    const over = await mkTournament({ name: 'Over', startsAt: inDays(-10), endsAt: inDays(-1) })
    const cancelled = await mkTournament({ name: 'Cancelled', startsAt: inDays(3) })
    await updateTournament(cancelled.id, { cancelledAt: new Date() })

    expect((await listTournaments('open')).map(r => r.name)).toEqual(['Running', 'Soon', 'Later'])
    expect((await listTournaments('upcoming')).map(r => r.name)).toEqual(['Soon', 'Later'])
    expect((await listTournaments('ongoing')).map(r => r.name)).toEqual(['Running'])
    expect((await listTournaments('all')).map(r => r.name)).toEqual(['Over', 'Running', 'Soon', 'Cancelled', 'Later'])
    expect(await countOpenTournaments('org')).toBe(3)
    void later; void over
  })

  it('updates fields, and refuses config/link edits once a pool exists when requireUnlocked', async () => {
    const t = await mkTournament()
    const renamed = await updateTournament(t.id, { name: 'Renamed', endsAt: inDays(9) })
    expect(renamed.name).toBe('Renamed')
    expect(renamed.ends_at).toBeInstanceOf(Date)
    expect(renamed.updated_at.getTime()).toBeGreaterThanOrEqual(t.updated_at.getTime())

    const ok = await updateTournament(t.id, { config: { ...CONFIG, heroes: 'free' } }, { requireUnlocked: true })
    expect(ok.config.heroes).toBe('free')

    await query(
      `INSERT INTO sealed_pools (sub, kind, set_code, unique_count, even_factions, heroes_in_pool, guaranteed_uniques, nonce, tournament_ref, tournament_id, bound_at)
       VALUES ('alice', 'tournament', 'CYCLONE', 0, false, true, 0, 'n', $1, $2, now())`, [t.id, t.bga_tournament_id])
    expect(await countPoolsForTournament(t.id)).toBe(1)
    expect(await updateTournament(t.id, { config: CONFIG }, { requireUnlocked: true })).toBeNull()
    expect((await updateTournament(t.id, { description: 'still editable' })).description).toBe('still editable')
  })

  it('deletes only when no pool exists', async () => {
    const t = await mkTournament()
    const u = await mkTournament()
    await query(
      `INSERT INTO sealed_pools (sub, kind, set_code, unique_count, even_factions, heroes_in_pool, guaranteed_uniques, nonce, tournament_ref, tournament_id, bound_at)
       VALUES ('alice', 'tournament', 'CYCLONE', 0, false, true, 0, 'n', $1, $2, now())`, [t.id, t.bga_tournament_id])
    expect(await deleteTournamentIfNoPools(t.id)).toBe('has_pools')
    expect(await deleteTournamentIfNoPools(u.id)).toBe('deleted')
    expect(await deleteTournamentIfNoPools(u.id)).toBe('not_found')
  })

  it('serializes to the API shape', async () => {
    const t = await mkTournament({ bgaTournamentId: '42' })
    const json = toTournamentJson(t, { poolCount: 3 })
    expect(json).toMatchObject({
      id: t.id, name: 'Winter Cup', description: 'desc', format: 'sealed',
      bgaUrl: 'https://boardgamearena.com/tournament?id=42', bgaTournamentId: '42',
      status: 'upcoming', organizer: { name: 'Org' }, config: CONFIG, poolCount: 3,
      endsAt: null, cancelledAt: null, endedAt: null,
    })
    expect(typeof json.startsAt).toBe('string')
    expect(json).not.toHaveProperty('organizerSub')
  })
})

describe('tournament pools', () => {
  it('creates a stored pool from the tournament config, attached and pre-bound to the BGA id', async () => {
    const t = await mkTournament({ bgaTournamentId: '1001', name: 'AD name' })
    const p = await getOrCreateTournamentPool('alice', t, { createdBy: 'page' })
    expect(p.tournament_ref).toBe(t.id)
    expect(p.tournament_id).toBe('1001')
    expect(p.tournament_name).toBe('AD name')
    expect(p.bound_at).toBeInstanceOf(Date)
    expect(p.config.source.setCode).toBe('CYCLONE')
    expect(p.cards['ALT_CYCLONE_B_AX_01_C']).toBe(2)
    expect(p.created_by).toBe('page')
    expect((await getOrCreateTournamentPool('alice', t)).id).toBe(p.id)
    expect((await getPoolForTournament('alice', t.id)).id).toBe(p.id)
    expect(await getPoolForTournament('bob', t.id)).toBeNull()
  })

  it('does not consume the generic pending pool, and keeps it mintable', async () => {
    const t = await mkTournament()
    await getOrCreateTournamentPool('alice', t)
    const pending = await getOrCreatePreparationPool('alice')
    expect(pending.tournament_ref).toBeNull()
    expect(pending.tournament_id).toBeNull()
  })

  it('BGA path: a known BGA id creates from the tournament config and keeps the altered-draft name', async () => {
    const t = await mkTournament({ bgaTournamentId: '2002', name: 'AD name' })
    const p = await bindTournamentId('alice', '2002', 'BGA name - Stage 2')
    expect(p.tournament_ref).toBe(t.id)
    expect(p.tournament_name).toBe('AD name')
    expect(p.created_by).toBe('bga')
    const again = await bindTournamentId('alice', '2002', 'BGA name - Stage 3')
    expect(again.id).toBe(p.id)
    expect(again.tournament_name).toBe('AD name')
  })

  it('BGA path: an unknown BGA id still binds the legacy pending pool and takes the BGA name', async () => {
    const pending = await getOrCreatePreparationPool('alice')
    const bound = await bindTournamentId('alice', '3003', 'Some BGA tournament')
    expect(bound.id).toBe(pending.id)
    expect(bound.tournament_id).toBe('3003')
    expect(bound.tournament_ref).toBeNull()
    expect(bound.tournament_name).toBe('Some BGA tournament')
  })

  it('adopts a legacy pool already bound to the BGA id when the tournament is declared later', async () => {
    const legacy = await bindTournamentId('alice', '4004', 'Early bird')
    const t = await mkTournament({ bgaTournamentId: '4004' })
    const p = await getOrCreateTournamentPool('alice', t)
    expect(p.id).toBe(legacy.id)
    expect(p.tournament_ref).toBe(t.id)
    expect(await countPoolsByTournament([t.id])).toEqual({ [t.id]: 1 })
  })

  it('absorbs concurrent creations: one row, every caller gets it', async () => {
    const t = await mkTournament()
    const results = await Promise.all([
      getOrCreateTournamentPool('alice', t, { createdBy: 'page' }),
      getOrCreateTournamentPool('alice', t, { createdBy: 'bga' }),
      getOrCreateTournamentPool('alice', t, { createdBy: 'page' }),
      bindTournamentId('alice', t.bga_tournament_id, 'x'),
    ])
    const ids = new Set(results.map(r => r.id))
    expect(ids.size).toBe(1)
    const { rows } = await query('SELECT count(*)::int AS n FROM sealed_pools WHERE sub = $1', ['alice'])
    expect(rows[0].n).toBe(1)
  })

  it('counts by origin, lists the player\'s pools per tournament, and joins the tournament into bound pools', async () => {
    const t = await mkTournament({ name: 'Joined' })
    await getOrCreateTournamentPool('alice', t, { createdBy: 'page' })
    await getOrCreateTournamentPool('bob', t, { createdBy: 'bga' })
    expect(await countPoolsByOrigin(t.id)).toEqual({ page: 1, bga: 1, legacy: 0 })
    const mine = await poolSummariesForTournaments('alice', [t.id])
    expect(mine[t.id]).toMatchObject({ deckName: null, deckCardQuantity: null })
    const bound = await listBoundTournamentPools('alice')
    expect(bound).toHaveLength(1)
    expect(bound[0].t_name).toBe('Joined')
    expect(bound[0].t_starts_at).toBeInstanceOf(Date)
  })
})

describe('POST + GET /api/tournaments', () => {
  const body = {
    name: 'Winter Cup', description: 'Be there', bgaUrl: 'https://fr.boardgamearena.com/tournament/?id=9001',
    startsAt: inDays(3).toISOString(), endsAt: null, config: CONFIG,
  }

  it('creates for a logged-in user (201) and lists it publicly', async () => {
    asUser(ALICE)
    const created = await call(tournamentsIndex, { method: 'POST', body })
    expect(created.statusCode).toBe(201)
    expect(created.body).toMatchObject({ name: 'Winter Cup', bgaTournamentId: '9001', bgaUrl: 'https://boardgamearena.com/tournament?id=9001', status: 'upcoming', organizer: { name: 'Alice' }, poolCount: 0, locked: false })

    verifyUser.mockResolvedValue(null)
    const list = await call(tournamentsIndex, { method: 'GET', auth: false })
    expect(list.statusCode).toBe(200)
    expect(list.body.tournaments).toHaveLength(1)
    expect(list.body.tournaments[0]).not.toHaveProperty('viewer')
  })

  it('needs a login to create, validates fields + config, and rejects a reused BGA id', async () => {
    verifyUser.mockResolvedValue(null)
    expect((await call(tournamentsIndex, { method: 'POST', body })).statusCode).toBe(401)
    asUser(ALICE)
    const bad = await call(tournamentsIndex, { method: 'POST', body: { ...body, name: 'x', config: { ...CONFIG, heroes: 'nope' } } })
    expect(bad.statusCode).toBe(400)
    expect(bad.body).toEqual({ error: 'invalid_request', fields: { name: 'invalid_length' }, config: ['heroes'] })
    expect((await call(tournamentsIndex, { method: 'POST', body })).statusCode).toBe(201)
    const dup = await call(tournamentsIndex, { method: 'POST', body })
    expect(dup.statusCode).toBe(409)
    expect(dup.body).toEqual({ error: 'bga_tournament_taken' })
  })

  it('caps open tournaments at 10 per account, moderators exempt', async () => {
    asUser(ALICE)
    for (let i = 0; i < 10; i++) {
      expect((await call(tournamentsIndex, { method: 'POST', body: { ...body, bgaUrl: `https://boardgamearena.com/tournament?id=${100 + i}` } })).statusCode).toBe(201)
    }
    const eleventh = await call(tournamentsIndex, { method: 'POST', body: { ...body, bgaUrl: 'https://boardgamearena.com/tournament?id=999' } })
    expect(eleventh.statusCode).toBe(429)
    expect(eleventh.body).toEqual({ error: 'too_many_open_tournaments' })
    asUser(MOD)
    for (let i = 0; i < 11; i++) {
      expect((await call(tournamentsIndex, { method: 'POST', body: { ...body, bgaUrl: `https://boardgamearena.com/tournament?id=${200 + i}` } })).statusCode).toBe(201)
    }
  })

  it('a stale bearer on the public list still gets the anonymous view, not 401', async () => {
    await mkTournament()
    verifyUser.mockResolvedValue(null)
    const res = await call(tournamentsIndex, { method: 'GET', auth: true })
    expect(res.statusCode).toBe(200)
    expect(res.body.tournaments[0]).not.toHaveProperty('viewer')
  })

  it('adds the viewer block for a logged-in reader and filters by status', async () => {
    const t = await mkTournament({ startsAt: inDays(-1) })
    await mkTournament({ startsAt: inDays(4) })
    asUser(ALICE)
    await getOrCreateTournamentPool('alice', t)
    const ongoing = await call(tournamentsIndex, { method: 'GET', query: { status: 'ongoing' } })
    expect(ongoing.body.tournaments).toHaveLength(1)
    expect(ongoing.body.tournaments[0].viewer).toMatchObject({ hasPool: true })
    expect(ongoing.body.tournaments[0].poolCount).toBe(1)
    expect((await call(tournamentsIndex, { method: 'GET', query: { status: 'upcoming' } })).body.tournaments[0].viewer.hasPool).toBe(false)
    expect((await call(tournamentsIndex, { method: 'GET', query: { status: 'bogus' } })).statusCode).toBe(400)
  })
})

describe('GET/PATCH/DELETE /api/tournaments/:id', () => {
  it('404s unknown ids, exposes viewer/organizer data, hides poolsByOrigin from players', async () => {
    const t = await mkTournament({ organizerSub: 'alice', organizerName: 'Alice' })
    expect((await call(tournamentsItem, { query: { id: '00000000-0000-0000-0000-000000000000' }, auth: false })).statusCode).toBe(404)
    expect((await call(tournamentsItem, { query: { id: 'nope' }, auth: false })).statusCode).toBe(404)

    asUser({ ...ALICE, sub: 'bob', name: 'Bob' })
    const asBob = await call(tournamentsItem, { query: { id: t.id } })
    expect(asBob.body.viewer).toEqual({ isOrganizer: false, isModerator: false, hasPool: false, poolId: null, deck: null })
    expect(asBob.body).not.toHaveProperty('poolsByOrigin')

    asUser(ALICE)
    const asOrg = await call(tournamentsItem, { query: { id: t.id } })
    expect(asOrg.body.viewer.isOrganizer).toBe(true)
    expect(asOrg.body.poolsByOrigin).toEqual({ page: 0, bga: 0, legacy: 0 })
  })

  it('PATCH: organizer edits fields and actions; non-organizers get 403; locked fields 409', async () => {
    const t = await mkTournament({ organizerSub: 'alice', organizerName: 'Alice' })
    asUser({ ...ALICE, sub: 'bob' })
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { name: 'Hacked' } })).statusCode).toBe(403)

    asUser(ALICE)
    const renamed = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { name: 'Renamed', endsAt: inDays(10).toISOString() } })
    expect(renamed.statusCode).toBe(200)
    expect(renamed.body.name).toBe('Renamed')
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { endsAt: inDays(-5).toISOString() } })).statusCode).toBe(400)

    const cancelled = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { action: 'cancel' } })
    expect(cancelled.body.status).toBe('cancelled')
    // A cancelled tournament stays editable: that is how a BGA link gets reused (restore + fix).
    const editedWhileCancelled = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { name: 'Edited while cancelled', bgaUrl: 'https://boardgamearena.com/tournament?id=778' } })
    expect(editedWhileCancelled.statusCode).toBe(200)
    expect(editedWhileCancelled.body).toMatchObject({ name: 'Edited while cancelled', bgaTournamentId: '778', status: 'cancelled' })
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { action: 'restore' } })).body.status).toBe('upcoming')
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { action: 'close' } })).body.status).toBe('ended')
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { action: 'reopen' } })).body.status).toBe('upcoming')
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { action: 'explode' } })).statusCode).toBe(400)

    const relinked = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { bgaUrl: 'https://boardgamearena.com/tournament?id=777', config: { ...CONFIG, heroes: 'free' } } })
    expect(relinked.body.bgaTournamentId).toBe('777')
    expect(relinked.body.config.heroes).toBe('free')

    await getOrCreateTournamentPool('carol', (await getTournament(t.id)))
    const locked = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { config: CONFIG } })
    expect(locked.statusCode).toBe(409)
    expect(locked.body).toEqual({ error: 'tournament_locked' })
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { description: 'fine' } })).statusCode).toBe(200)

    asUser(MOD)
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { name: 'Moderated' } })).statusCode).toBe(200)
  })

  it('DELETE: 204 when no pool, 409 otherwise, 403 for strangers', async () => {
    const t = await mkTournament({ organizerSub: 'alice' })
    asUser({ ...ALICE, sub: 'bob' })
    expect((await call(tournamentsItem, { method: 'DELETE', query: { id: t.id } })).statusCode).toBe(403)
    asUser(ALICE)
    await getOrCreateTournamentPool('carol', t)
    const blocked = await call(tournamentsItem, { method: 'DELETE', query: { id: t.id } })
    expect(blocked.statusCode).toBe(409)
    expect(blocked.body).toEqual({ error: 'tournament_has_pools' })
    const u = await mkTournament({ organizerSub: 'alice' })
    expect((await call(tournamentsItem, { method: 'DELETE', query: { id: u.id } })).statusCode).toBe(204)
    expect(await getTournament(u.id)).toBeNull()
  })
})

describe('GET /api/tournaments/:id/pool', () => {
  it('creates the caller\'s pool once, returns the pool shape with the tournament block', async () => {
    const t = await mkTournament({ name: 'Pool me' })
    verifyUser.mockResolvedValue(null)
    expect((await call(tournamentPoolFor, { query: { id: t.id } })).statusCode).toBe(401)
    asUser(ALICE)
    const first = await call(tournamentPoolFor, { query: { id: t.id } })
    expect(first.statusCode).toBe(200)
    expect(first.body).toMatchObject({ kind: 'tournament', tournamentRef: t.id, tournamentName: 'Pool me', tournament: { id: t.id, name: 'Pool me', status: 'upcoming' }, gamesPlayed: 0, deck: null })
    expect(first.body.boosters).toHaveLength(1)
    expect(first.body.cards['ALT_CYCLONE_B_AX_01_C']).toBe(2)
    const second = await call(tournamentPoolFor, { query: { id: t.id } })
    expect(second.body.id).toBe(first.body.id)
  })

  it('refuses to CREATE on a cancelled/ended tournament but still returns an existing pool', async () => {
    const t = await mkTournament()
    asUser(ALICE)
    await call(tournamentPoolFor, { query: { id: t.id } })
    await updateTournament(t.id, { cancelledAt: new Date() })
    expect((await call(tournamentPoolFor, { query: { id: t.id } })).statusCode).toBe(200)
    asUser({ ...ALICE, sub: 'bob' })
    const refused = await call(tournamentPoolFor, { query: { id: t.id } })
    expect(refused.statusCode).toBe(409)
    expect(refused.body).toEqual({ error: 'tournament_closed', status: 'cancelled' })
    expect((await call(tournamentPoolFor, { query: { id: '00000000-0000-0000-0000-000000000000' } })).statusCode).toBe(404)
  })
})

describe('GET /api/tournament-bound-pools', () => {
  it('carries the tournament block for declared pools and null for legacy-bound ones', async () => {
    const t = await mkTournament({ name: 'Declared' })
    asUser(ALICE)
    await getOrCreateTournamentPool('alice', t)
    await bindTournamentId('alice', '5005', 'Legacy one')
    verifyUser.mockImplementation(async () => ALICE)
    const { verifySub } = await import('../../api/_lib/auth.js')
    verifySub.mockResolvedValue('alice')
    const res = await call(boundPools)
    expect(res.statusCode).toBe(200)
    const byName = Object.fromEntries(res.body.pools.map(p => [p.tournamentName, p]))
    expect(byName['Declared'].tournament).toMatchObject({ id: t.id, name: 'Declared', status: 'upcoming' })
    expect(byName['Legacy one'].tournament).toBeNull()
  })

  it('reports the pending prep pool without creating one', async () => {
    const { verifySub } = await import('../../api/_lib/auth.js')
    verifySub.mockResolvedValue('alice')
    let res = await call(boundPools)
    expect(res.body.pending).toBeNull()
    expect((await query("SELECT count(*)::int AS n FROM sealed_pools WHERE sub = 'alice'")).rows[0].n).toBe(0)

    const prep = await getOrCreatePreparationPool('alice')
    res = await call(boundPools)
    expect(res.body.pending).toEqual({ id: prep.id, deck: null })

    await bindTournamentId('alice', '6006', 'Now bound')
    res = await call(boundPools)
    expect(res.body.pending).toBeNull()
    expect(res.body.pools.map(p => p.id)).toEqual([prep.id])
  })
})

describe('PATCH /api/tournament-hidden', () => {
  const hide = (bgaTournamentId, hidden = true) => call(tournamentHidden, { method: 'PATCH', body: { bgaTournamentId, hidden } })

  it('hides a legacy pool by its BGA id, for the caller only, and shows it again', async () => {
    const legacy = await bindTournamentId('alice', '7007', 'ROC Launch Sealed Event 2')
    await bindTournamentId('bob', '7007', 'ROC Launch Sealed Event 2')
    verifySub.mockResolvedValue('alice')
    let res = await hide('7007')
    expect(res.statusCode).toBe(200)
    expect((await hide('7007')).statusCode).toBe(200) // idempotent
    res = await call(boundPools)
    expect(res.body.pools.find(p => p.id === legacy.id).hidden).toBe(true)

    verifySub.mockResolvedValue('bob')
    res = await call(boundPools)
    expect(res.body.pools[0].hidden).toBe(false)

    verifySub.mockResolvedValue('alice')
    await hide('7007', false)
    res = await call(boundPools)
    expect(res.body.pools.find(p => p.id === legacy.id).hidden).toBe(false)
  })

  it('one hide covers a declared tournament everywhere: the list (viewer.hidden) and the pool', async () => {
    const t = await mkTournament({ name: 'Forgotten', startsAt: inDays(-1), bgaTournamentId: '9009' })
    asUser(ALICE)
    verifySub.mockResolvedValue('alice')
    await hide('9009')
    let res = await call(tournamentsIndex, { query: { status: 'open' } })
    expect(res.body.tournaments.find(x => x.id === t.id).viewer).toMatchObject({ hidden: true, hasPool: false })

    await getOrCreateTournamentPool('alice', t)
    res = await call(boundPools)
    expect(res.body.pools.find(p => p.tournament?.id === t.id).hidden).toBe(true)

    asUser(MOD)
    res = await call(tournamentsIndex, { query: { status: 'open' } })
    expect(res.body.tournaments.find(x => x.id === t.id).viewer.hidden).toBe(false)
  })

  describe('a new declaration on a BGA id starts unhidden', () => {
    const hiddenFor = async (sub, bgaId) => (await hiddenBgaTournamentIds(sub, [bgaId])).has(bgaId)

    it('deleted, then declared again on the same BGA id', async () => {
      const first = await mkTournament({ bgaTournamentId: '9101' })
      await setTournamentHidden('alice', '9101', true)
      expect(await deleteTournamentIfNoPools(first.id)).toBe('deleted')
      await mkTournament({ bgaTournamentId: '9101' })
      expect(await hiddenFor('alice', '9101')).toBe(false)
    })

    it('detached, then redeclared: the readopted legacy pool is not hidden either', async () => {
      // A legacy pool adopted by the squat, released by the detach, readopted by the real one.
      await bindTournamentId('alice', '9102', 'Legacy event')
      const squat = await mkTournament({ bgaTournamentId: '9102' })
      await setTournamentHidden('alice', '9102', true)
      await detachTournament(squat.id)
      expect(await hiddenFor('alice', '9102')).toBe(true) // a detach alone keeps it
      const real = await mkTournament({ bgaTournamentId: '9102' })
      expect(real.adopted_pools).toBe(1)
      expect(await hiddenFor('alice', '9102')).toBe(false)
      const pool = (await listBoundTournamentPools('alice')).find(p => p.tournament_id === '9102')
      expect(pool.hidden).toBe(false)
    })

    it('a link change onto a hidden BGA id resets it; an edit keeping its id resets nothing', async () => {
      await setTournamentHidden('alice', '9103', true)
      await setTournamentHidden('bob', '9104', true)
      const t = await mkTournament({ bgaTournamentId: '9104' })
      expect(await hiddenFor('bob', '9104')).toBe(false) // created on it
      await setTournamentHidden('bob', '9104', true)
      // Same id sent again (the form always sends the link): the hide stays.
      await updateTournament(t.id, { name: 'Renamed', bgaUrl: 'https://boardgamearena.com/tournament?id=9104', bgaTournamentId: '9104' }, { requireUnlocked: true })
      expect(await hiddenFor('bob', '9104')).toBe(true)
      await updateTournament(t.id, { bgaUrl: 'https://boardgamearena.com/tournament?id=9103', bgaTournamentId: '9103' }, { requireUnlocked: true })
      expect(await hiddenFor('alice', '9103')).toBe(false)
      expect(await hiddenFor('bob', '9104')).toBe(true) // the id it left keeps its hides
    })
  })

  it('400s on a bad body, 401s logged out, 405s on GET', async () => {
    verifySub.mockResolvedValue('alice')
    expect((await call(tournamentHidden, { method: 'PATCH', body: { hidden: true } })).statusCode).toBe(400)
    expect((await call(tournamentHidden, { method: 'PATCH', body: { bgaTournamentId: '  ', hidden: true } })).statusCode).toBe(400)
    expect((await call(tournamentHidden, { method: 'PATCH', body: { bgaTournamentId: '1', hidden: 'yes' } })).statusCode).toBe(400)
    expect((await call(tournamentHidden, { method: 'GET' })).statusCode).toBe(405)
    verifySub.mockResolvedValue(null)
    expect((await hide('1')).statusCode).toBe(401)
  })
})

describe('freeze-sealed-pools', () => {
  it('stores cards/boosters/config on rows that lack them, skips the others, survives one failure', async () => {
    await query(
      `INSERT INTO sealed_pools (sub, kind, set_code, unique_count, even_factions, heroes_in_pool, guaranteed_uniques, nonce)
       VALUES ('a', 'normal', 'EOLE', 1, false, false, 1, 'n1'), ('b', 'normal', 'EOLE', 1, false, false, 1, 'n2')`)
    const stored = await getOrCreateNormalPool('c')
    const regenerate = vi.fn(async (sub, row) => {
      if (sub === 'b') throw new Error('network down')
      return { counts: { X: 1 }, boosters: [['X']] }
    })
    const result = await freezeSealedPools({ regenerate })
    expect(result).toEqual({ total: 2, frozen: 1, failed: 1 })
    const a = (await query("SELECT * FROM sealed_pools WHERE sub = 'a'")).rows[0]
    expect(a.cards).toEqual({ X: 1 })
    expect(a.config.source.setCode).toBe('EOLE')
    expect((await query("SELECT cards FROM sealed_pools WHERE sub = 'b'")).rows[0].cards).toBeNull()
    expect(regenerate).not.toHaveBeenCalledWith('c', expect.anything())
    void stored
  })
})

describe('replace-banned-cards', () => {
  const LYRA_C = 'ALT_CORE_B_LY_29_C'
  const card = (reference, faction, rarity) => ({ reference, name: reference, faction, rarity, cardType: 'PERMANENT' })
  const fetchCards = vi.fn(async () => [card(LYRA_C, 'LY', 'C'), card('ALT_CORE_B_LY_10_C', 'LY', 'C')])
  const insertPool = (sub, tournamentRef, boosters, deckId = null) => {
    const cards = {}
    for (const ref of boosters.flat()) cards[ref] = (cards[ref] ?? 0) + 1
    return query(
      `INSERT INTO sealed_pools (sub, kind, nonce, tournament_ref, cards, boosters, config, created_by, deck_id, deck_name)
       VALUES ($1, 'tournament', $1, $2, $3, $4, '{}', 'page', $5, $6) RETURNING id`,
      [sub, tournamentRef, JSON.stringify(cards), JSON.stringify(boosters), deckId, deckId && `deck of ${sub}`])
  }
  const boostersOf = async sub => (await query('SELECT boosters FROM sealed_pools WHERE sub = $1', [sub])).rows[0].boosters

  it('fixes only the open ban-list tournaments, dry run first, and lists the saved decks', async () => {
    const banned = await mkTournament({ config: { ...CONFIG, excludeBanlist: true } })
    const allowed = await mkTournament({ config: CONFIG })
    const ended = await mkTournament({ config: { ...CONFIG, excludeBanlist: true }, endsAt: inDays(-1), startsAt: inDays(-2) })
    await insertPool('alice', banned.id, [[LYRA_C, 'ALT_CORE_B_LY_10_C']], 'deck-1')
    await insertPool('bob', allowed.id, [[LYRA_C]])
    await insertPool('carol', ended.id, [[LYRA_C]])
    const log = vi.fn()

    const dry = await replaceBannedCards({ fetchCards, log })
    expect(dry).toMatchObject({ scanned: 1, pools: 1, replaced: 1, unresolved: 0, conflicts: 0 })
    expect(dry.decks).toEqual([expect.objectContaining({ deckId: 'deck-1', sub: 'alice' })])
    expect(await boostersOf('alice')).toEqual([[LYRA_C, 'ALT_CORE_B_LY_10_C']])

    const applied = await replaceBannedCards({ apply: true, fetchCards, log })
    expect(applied).toMatchObject({ pools: 1, replaced: 1 })
    const row = (await query("SELECT cards, boosters FROM sealed_pools WHERE sub = 'alice'")).rows[0]
    expect(row.boosters).toEqual([['ALT_CORE_B_LY_10_C', 'ALT_CORE_B_LY_10_C']])
    expect(row.cards).toEqual({ ALT_CORE_B_LY_10_C: 2 })
    expect(await boostersOf('bob')).toEqual([[LYRA_C]])
    expect(await boostersOf('carol')).toEqual([[LYRA_C]])

    expect(await replaceBannedCards({ apply: true, fetchCards, log })).toMatchObject({ pools: 0, replaced: 0 })
  })

  it('replaces under the ban-list version of each tournament', async () => {
    // Lyra Festival R1's only same-faction rare candidate is Dr. Frankenstein's Lyra R2:
    // banned by the legacy list (whole card), legal in v2.
    const LYRA_R1 = 'ALT_CORE_B_LY_29_R1'
    const FRANK_R2 = 'ALT_CORE_B_AX_17_R2'
    const fetch = vi.fn(async () => [card(LYRA_R1, 'LY', 'R1'), card(FRANK_R2, 'LY', 'R2')])
    const legacy = await mkTournament({ config: { ...CONFIG, excludeBanlist: true } })
    const current = await mkTournament({ config: { ...CONFIG, excludeBanlist: true, banlist: 'v2' } })
    await insertPool('dave', legacy.id, [[LYRA_R1]])
    await insertPool('erin', current.id, [[LYRA_R1]])

    const result = await replaceBannedCards({ apply: true, fetchCards: fetch, log: vi.fn() })
    expect(result).toMatchObject({ pools: 1, replaced: 1, unresolved: 1 })
    expect(await boostersOf('dave')).toEqual([[LYRA_R1]])
    expect(await boostersOf('erin')).toEqual([[FRANK_R2]])
  })
})

describe('final review fixes', () => {
  it('PATCH to a BGA link already used by another tournament answers 409 bga_tournament_taken, not 500', async () => {
    const t = await mkTournament({ organizerSub: 'alice' })
    await mkTournament({ bgaTournamentId: '31337' })
    asUser(ALICE)
    const res = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { bgaUrl: 'https://boardgamearena.com/tournament?id=31337' } })
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual({ error: 'bga_tournament_taken' })
  })

  it('renaming a tournament renames its existing pools (deck names derive from tournament_name)', async () => {
    const t = await mkTournament({ organizerSub: 'alice', name: 'Old name' })
    await getOrCreateTournamentPool('bob', t)
    asUser(ALICE)
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { name: 'New name' } })).statusCode).toBe(200)
    expect((await getPoolForTournament('bob', t.id)).tournament_name).toBe('New name')
  })

  it('an adopted legacy pool takes the altered-draft name', async () => {
    await bindTournamentId('alice', '6006', 'BGA stage name')
    const t = await mkTournament({ bgaTournamentId: '6006', name: 'AD name' })
    const p = await getOrCreateTournamentPool('alice', t)
    expect(p.tournament_name).toBe('AD name')
  })
})

describe('detach (moderators) and other follow-ups', () => {
  it('a moderator detaches a squatted declaration: every pool deleted, BGA id freed for the real organizer', async () => {
    const squat = await mkTournament({ organizerSub: 'alice', bgaTournamentId: '7007', name: 'Squat' })
    const played = await getOrCreateTournamentPool('bob', squat)
    await query('INSERT INTO sealed_pool_games (pool_id, game_id) VALUES ($1, $2)', [played.id, 'g1'])
    await getOrCreateTournamentPool('carol', squat)

    asUser(ALICE)
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: squat.id }, body: { action: 'detach' } })).statusCode).toBe(403)

    asUser(MOD)
    const detached = await call(tournamentsItem, { method: 'PATCH', query: { id: squat.id }, body: { action: 'detach' } })
    expect(detached.statusCode).toBe(200)
    expect(detached.body).toMatchObject({ status: 'detached', poolCount: 0 })
    expect(typeof detached.body.detachedAt).toBe('string')
    expect((await query('SELECT count(*)::int AS n FROM sealed_pools WHERE tournament_ref = $1', [squat.id])).rows[0].n).toBe(0)

    // Frozen: no edit, no new pool, hidden from the open list and from the creation cap.
    asUser(ALICE)
    const edit = await call(tournamentsItem, { method: 'PATCH', query: { id: squat.id }, body: { name: 'Back' } })
    expect(edit.statusCode).toBe(409)
    expect(edit.body).toEqual({ error: 'tournament_detached' })
    expect((await call(tournamentPoolFor, { query: { id: squat.id } })).body).toEqual({ error: 'tournament_closed', status: 'detached' })
    expect((await listTournaments('open')).map(r => r.id)).not.toContain(squat.id)
    expect(await countOpenTournaments('alice')).toBe(0)

    // The real organizer declares the same BGA tournament; BGA's call now lands on it.
    const real = await mkTournament({ organizerSub: 'dave', bgaTournamentId: '7007', name: 'Real' })
    const p = await bindTournamentId('bob', '7007', 'BGA name')
    expect(p.tournament_ref).toBe(real.id)
    expect(p.tournament_name).toBe('Real')
  })

  it('reopen clears an end date already reached, so the tournament is open again', async () => {
    const t = await mkTournament({ organizerSub: 'alice', startsAt: inDays(-5), endsAt: inDays(-1) })
    asUser(ALICE)
    const res = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { action: 'reopen' } })
    expect(res.body).toMatchObject({ status: 'ongoing', endsAt: null })
    const future = await mkTournament({ organizerSub: 'alice', endsAt: inDays(9) })
    await call(tournamentsItem, { method: 'PATCH', query: { id: future.id }, body: { action: 'close' } })
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: future.id }, body: { action: 'reopen' } })).body.endsAt).not.toBeNull()
  })

  it('lists declared tournaments first in the player\'s bound pools', async () => {
    const t = await mkTournament({ name: 'Declared' })
    await getOrCreateTournamentPool('alice', t)
    await bindTournamentId('alice', '8008', 'Legacy bound later')
    expect((await listBoundTournamentPools('alice')).map(p => p.tournament_name)).toEqual(['Declared', 'Legacy bound later'])
  })
})

describe('GET /api/tournaments?bgaId= (form duplicate-link check)', () => {
  it('returns the live declaration of that BGA id whatever its status, and nothing for a free or detached id', async () => {
    const t = await mkTournament({ bgaTournamentId: '424201', name: 'Declared' })
    await updateTournament(t.id, { cancelledAt: new Date() })
    const old = await mkTournament({ bgaTournamentId: '424202' })
    await query('UPDATE tournaments SET detached_at = now() WHERE id = $1', [old.id])
    verifyUser.mockResolvedValue(null)
    const taken = await call(tournamentsIndex, { query: { bgaId: '424201' }, auth: false })
    expect(taken.statusCode).toBe(200)
    expect(taken.body.tournaments.map(x => [x.id, x.name, x.status])).toEqual([[t.id, 'Declared', 'cancelled']])
    expect((await call(tournamentsIndex, { query: { bgaId: '424202' }, auth: false })).body.tournaments).toEqual([])
    expect((await call(tournamentsIndex, { query: { bgaId: '999' }, auth: false })).body.tournaments).toEqual([])
    expect((await call(tournamentsIndex, { query: { bgaId: 'abc' }, auth: false })).statusCode).toBe(400)
  })
})

describe('GET /api/tournaments?mine=1 (my created tournaments)', () => {
  it('lists every tournament the caller organizes, whatever its status, most recent start first; 401 logged out', async () => {
    const soon = await mkTournament({ organizerSub: 'alice', name: 'Soon', startsAt: inDays(1) })
    const later = await mkTournament({ organizerSub: 'alice', name: 'Later', startsAt: inDays(9) })
    const gone = await mkTournament({ organizerSub: 'alice', name: 'Cancelled', startsAt: inDays(4) })
    await updateTournament(gone.id, { cancelledAt: new Date() })
    await mkTournament({ organizerSub: 'bob', name: 'Not mine' })
    asUser(ALICE)
    const res = await call(tournamentsIndex, { query: { mine: '1' } })
    expect(res.statusCode).toBe(200)
    expect(res.body.tournaments.map(x => [x.name, x.status])).toEqual([['Later', 'upcoming'], ['Cancelled', 'cancelled'], ['Soon', 'upcoming']])
    expect(res.body.tournaments[0].viewer.isOrganizer).toBe(true)
    void soon; void later
    verifyUser.mockResolvedValue(null)
    expect((await call(tournamentsIndex, { query: { mine: '1' }, auth: false })).statusCode).toBe(401)
  })
})

describe('declaring a BGA tournament already played with legacy pools (option A)', () => {
  // A legacy pool bound to a BGA id, with explicit snapshot columns (the generic format of the day).
  const legacyPool = (sub, bgaId, setCode = 'EOLE') => query(
    `INSERT INTO sealed_pools (sub, kind, set_code, unique_count, even_factions, heroes_in_pool, guaranteed_uniques, nonce, tournament_id, tournament_name, bound_at, cards, boosters, created_by)
     VALUES ($1, 'tournament', $2, 1, false, false, 1, $3, $4, 'BGA name', now(), '{"X":1}', '[]', 'bga') RETURNING id`,
    [sub, setCode, `n-${sub}-${bgaId}`, bgaId])
  const body = bgaId => ({ name: 'Late cup', bgaUrl: `https://boardgamearena.com/tournament?id=${bgaId}`, startsAt: inDays(3).toISOString(), config: CONFIG })

  it('POST adopts every legacy pool at once and takes their format, locked from the start', async () => {
    await legacyPool('carol', '515151'); await legacyPool('dave', '515151')
    asUser(ALICE)
    const res = await call(tournamentsIndex, { method: 'POST', body: body('515151') })
    expect(res.statusCode).toBe(201)
    expect(res.body.config).toMatchObject({ source: { setCode: 'EOLE' }, heroes: 'free', uniques: { inBoosters: 1, guaranteed: 1 } })
    expect(res.body).toMatchObject({ poolCount: 2, locked: true })
    const { rows } = await query('SELECT tournament_ref, tournament_name FROM sealed_pools WHERE tournament_id = $1', ['515151'])
    expect(rows).toEqual([{ tournament_ref: res.body.id, tournament_name: 'Late cup' }, { tournament_ref: res.body.id, tournament_name: 'Late cup' }])
    // carol's page now sees her pool right away
    asUser({ ...ALICE, sub: 'carol' })
    expect((await call(tournamentsItem, { query: { id: res.body.id } })).body.viewer.hasPool).toBe(true)
  })

  it('POST refuses when the legacy pools of that BGA id do not share one format', async () => {
    await legacyPool('carol', '525252', 'EOLE'); await legacyPool('dave', '525252', 'CYCLONE')
    asUser(ALICE)
    const res = await call(tournamentsIndex, { method: 'POST', body: body('525252') })
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual({ error: 'bga_tournament_mixed_formats' })
    expect((await query("SELECT count(*)::int AS n FROM tournaments WHERE bga_tournament_id = '525252'")).rows[0].n).toBe(0)
  })

  it('PATCH to a BGA link with legacy pools adopts them and takes their format', async () => {
    const t = await mkTournament({ organizerSub: 'alice' })
    await legacyPool('carol', '535353')
    asUser(ALICE)
    const res = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { bgaUrl: 'https://boardgamearena.com/tournament?id=535353', config: CONFIG } })
    expect(res.statusCode).toBe(200)
    expect(res.body).toMatchObject({ bgaTournamentId: '535353', poolCount: 1, locked: true, config: { source: { setCode: 'EOLE' } } })
    await legacyPool('dave', '545454', 'EOLE'); await legacyPool('erin', '545454', 'CYCLONE')
    const u = await mkTournament({ organizerSub: 'alice' })
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: u.id }, body: { bgaUrl: 'https://boardgamearena.com/tournament?id=545454' } })).body)
      .toEqual({ error: 'bga_tournament_mixed_formats' })
  })

  it('the ?bgaId= lookup reports the imposed (or mixed) legacy format to the form', async () => {
    await legacyPool('carol', '555555')
    verifyUser.mockResolvedValue(null)
    const one = await call(tournamentsIndex, { query: { bgaId: '555555' }, auth: false })
    expect(one.body).toMatchObject({ tournaments: [], legacy: { pools: 1, mixed: false, config: { source: { setCode: 'EOLE' } } } })
    await legacyPool('dave', '555555', 'CYCLONE')
    expect((await call(tournamentsIndex, { query: { bgaId: '555555' }, auth: false })).body.legacy).toEqual({ pools: 2, mixed: true, config: null })
    expect((await call(tournamentsIndex, { query: { bgaId: '565656' }, auth: false })).body.legacy).toBeNull()
  })
})


describe('PR #20 review fixes', () => {
  const sleep = ms => new Promise(r => setTimeout(r, ms))

  it('a pool left attached to a detached declaration is re-adopted by the new declaration (never null)', async () => {
    const old = await mkTournament({ bgaTournamentId: '707070', name: 'Squat' })
    const stray = await getOrCreateTournamentPool('alice', old)
    await query('UPDATE tournaments SET detached_at = now() WHERE id = $1', [old.id]) // e.g. a pool inserted during a detach
    const real = await mkTournament({ bgaTournamentId: '707070', name: 'Real' })
    const p = await getOrCreateTournamentPool('alice', real)
    expect(p).not.toBeNull()
    expect(p.id).toBe(stray.id)
    expect(p.tournament_ref).toBe(real.id)
  })

  it('a stale tournament row cannot create a pool with an outdated config', async () => {
    const t = await mkTournament()
    await query("UPDATE tournaments SET config = jsonb_set(config, '{source,setCode}', '\"EOLE\"') WHERE id = $1", [t.id])
    const p = await getOrCreateTournamentPool('alice', t) // t still says CYCLONE
    expect(p.config.source.setCode).toBe('EOLE')
  })

  it('a stale row of a detached tournament refuses to create a pool', async () => {
    const t = await mkTournament()
    await query('UPDATE tournaments SET detached_at = now() WHERE id = $1', [t.id])
    await expect(getOrCreateTournamentPool('alice', t)).rejects.toMatchObject({ code: 'tournament_unavailable' })
  })

  it('a config change racing the first pool never leaves a pool in an outdated format', async () => {
    const base = vi.mocked(buildPool).getMockImplementation()
    for (let i = 0; i < 4; i++) {
      const t = await mkTournament({ organizerSub: 'alice' })
      vi.mocked(buildPool).mockImplementationOnce(async (...a) => { await sleep(150); return base(...a) })
      asUser(ALICE)
      const [pool, patch] = await Promise.all([
        getOrCreateTournamentPool(`p${i}`, t),
        sleep(30).then(() => call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { config: { ...CONFIG, source: { type: 'set', setCode: 'EOLE' } } } })),
      ])
      const final = await getTournament(t.id)
      expect(pool.config.source.setCode).toBe(final.config.source.setCode)
      expect([200, 409]).toContain(patch.statusCode)
    }
  })

  it('detach releases the adopted pools (re-adopted by the next declaration) and deletes only the declaration\'s own', async () => {
    const legacy = await bindTournamentId('carol', '717171', 'BGA name') // carol already plays it
    const squat = await mkTournament({ bgaTournamentId: '717171', name: 'Squat', config: { ...CONFIG, source: { type: 'set', setCode: 'EOLE', boosters: 7 } } })
    const native = await getOrCreateTournamentPool('dave', squat)
    expect((await query('SELECT tournament_ref, adopted_at FROM sealed_pools WHERE id = $1', [legacy.id])).rows[0]).toMatchObject({ tournament_ref: squat.id })
    asUser(MOD)
    const res = await call(tournamentsItem, { method: 'PATCH', query: { id: squat.id }, body: { action: 'detach' } })
    expect(res.statusCode).toBe(200)
    const after = (await query('SELECT id, tournament_ref, adopted_at, tournament_id FROM sealed_pools WHERE id = ANY($1)', [[legacy.id, native.id]])).rows
    expect(after).toEqual([{ id: legacy.id, tournament_ref: null, adopted_at: null, tournament_id: '717171' }])
    const real = await mkTournament({ bgaTournamentId: '717171', name: 'Real', config: { ...CONFIG, source: { type: 'set', setCode: 'EOLE', boosters: 7 } } })
    expect((await query('SELECT tournament_ref, tournament_name FROM sealed_pools WHERE id = $1', [legacy.id])).rows[0]).toEqual({ tournament_ref: real.id, tournament_name: 'Real' })
  })

  it('tournament-bga-decklist end to end on a declared tournament: creates the pool, records the game, mints a Random deck', async () => {
    const t = await mkTournament({ bgaTournamentId: '727272', name: 'Declared cup' })
    vi.mocked(verifySub).mockResolvedValue('erin')
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      calls.push(`${init.method ?? 'GET'} ${new URL(url).pathname}`)
      if ((init.method ?? 'GET') === 'POST') return { ok: true, status: 201, json: async () => ({ id: 'deck-erin', ...JSON.parse(init.body) }) }
      return { ok: true, status: 200, json: async () => ({}) }
    }))
    try {
      const res = await call(bgaDecklist, { query: { tournamentId: '727272', tournamentName: 'BGA - Stage 1', gameId: 'g1' } })
      expect(res.statusCode).toBe(200)
      expect(res.body['hydra:totalItems']).toBe(1)
      expect(res.body['hydra:member'][0]).toMatchObject({ id: 'deck-erin', name: 'Random Declared cup', format: 'sealed' })
      const pool = (await query("SELECT * FROM sealed_pools WHERE sub = 'erin'")).rows[0]
      expect(pool).toMatchObject({ tournament_ref: t.id, tournament_id: '727272', created_by: 'bga', deck_id: 'deck-erin' })
      expect((await query('SELECT game_id FROM sealed_pool_games WHERE pool_id = $1', [pool.id])).rows).toEqual([{ game_id: 'g1' }])
      expect(calls).toEqual(['POST /api/decks', 'PATCH /api/decks/deck-erin'])
    } finally {
      vi.unstubAllGlobals()
      vi.mocked(verifySub).mockResolvedValue(null)
    }
  })

  describe('BGA deck list: saving the random deck', () => {
    const LIST = { tournamentId: '737301', tournamentName: 'BGA cup', gameId: 'g1' }
    const answer = (status, body = {}) => ({ ok: status < 400, status, json: async () => body })
    let sent

    /** decks-api stub: `respond(method)` answers, every call is kept in `sent`. */
    function decksApi(respond) {
      sent = []
      vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
        const method = init.method ?? 'GET'
        sent.push({ method, headers: init.headers })
        return respond(method, init)
      }))
    }

    beforeEach(() => vi.mocked(verifySub).mockResolvedValue('hugo'))
    afterEach(() => {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      vi.mocked(verifySub).mockResolvedValue(null)
    })

    it('sends our service key next to the player token on the writes', async () => {
      vi.stubEnv('DECKS_API_KEY', 'svc-key')
      decksApi(method => (method === 'POST' ? answer(201, { id: 'deck-hugo' }) : answer(200)))
      const res = await call(bgaDecklist, { query: LIST })
      expect(res.body['hydra:member'][0].id).toBe('deck-hugo')
      expect(sent.map(c => c.method)).toEqual(['POST', 'PATCH'])
      for (const { headers } of sent) expect(headers).toMatchObject({ Authorization: 'Bearer t', 'X-Api-Key': 'svc-key' })
    })

    it('sends no key when none is configured', async () => {
      vi.stubEnv('DECKS_API_KEY', '')
      decksApi(method => (method === 'POST' ? answer(201, { id: 'deck-hugo' }) : answer(200)))
      await call(bgaDecklist, { query: LIST })
      expect(sent).toHaveLength(2)
      for (const { headers } of sent) expect(headers).not.toHaveProperty('X-Api-Key')
    })

    it('answers 502, not an empty list, when the deck cannot be saved; the next call recovers', async () => {
      decksApi(() => answer(403))
      const failed = await call(bgaDecklist, { query: LIST })
      expect(failed.statusCode).toBe(502)
      expect(failed.body).toEqual({ error: 'random_deck_failed' })

      decksApi(method => (method === 'POST' ? answer(201, { id: 'deck-hugo' }) : answer(200)))
      const retried = await call(bgaDecklist, { query: LIST })
      expect(retried.statusCode).toBe(200)
      expect(retried.body['hydra:totalItems']).toBe(1)
      expect((await query("SELECT count(*)::int AS n FROM sealed_pools WHERE sub = 'hugo'")).rows[0].n).toBe(1)
    })

    it('never serves the id of a deck that is gone and could not be replaced', async () => {
      decksApi(method => (method === 'POST' ? answer(201, { id: 'deck-gone' }) : answer(200)))
      await call(bgaDecklist, { query: LIST })
      decksApi(method => answer(method === 'GET' ? 404 : 403))
      const res = await call(bgaDecklist, { query: LIST })
      expect(sent.map(c => c.method)).toEqual(['GET', 'POST'])
      expect(res.statusCode).toBe(502)
    })

    it('two first calls at once both answer the deck the pool ends up linked to', async () => {
      decksApi(() => answer(503))
      await call(bgaDecklist, { query: LIST }) // only binds the pool
      let n = 0
      let release
      const bothPosted = new Promise(resolve => { release = resolve })
      decksApi(async method => {
        if (method !== 'POST') return answer(200)
        const id = `deck-${++n}`
        if (n === 2) release()
        await bothPosted
        return answer(201, { id })
      })
      const answers = await Promise.all([call(bgaDecklist, { query: LIST }), call(bgaDecklist, { query: LIST })])
      const linked = (await query("SELECT deck_id FROM sealed_pools WHERE sub = 'hugo'")).rows[0].deck_id
      expect(answers.map(a => a.body['hydra:member'][0].id)).toEqual([linked, linked])
    })

    it('does not replace a deck the player saves while the random one is being created', async () => {
      decksApi(async method => {
        if (method !== 'POST') return answer(200)
        await query("UPDATE sealed_pools SET deck_id = 'deck-mine', deck_name = 'BGA cup', deck_card_quantity = 30 WHERE sub = 'hugo'")
        return answer(201, { id: 'deck-random' })
      })
      const res = await call(bgaDecklist, { query: LIST })
      expect(res.body['hydra:member'][0].id).toBe('deck-mine')
      expect((await query("SELECT deck_id FROM sealed_pools WHERE sub = 'hugo'")).rows[0].deck_id).toBe('deck-mine')
    })

    it('simultaneous first calls never fail on the pool binding', async () => {
      decksApi(method => (method === 'POST' ? answer(201, { id: 'deck-hugo' }) : answer(200)))
      for (let i = 0; i < 10; i++) {
        const q = { ...LIST, tournamentId: `7374${i}` }
        const answers = await Promise.all([1, 2, 3].map(() => call(bgaDecklist, { query: q })))
        expect(answers.map(a => a.statusCode)).toEqual([200, 200, 200])
      }
    })

    it('keeps serving the known deck while decks-api is down', async () => {
      decksApi(method => (method === 'POST' ? answer(201, { id: 'deck-hugo' }) : answer(200)))
      await call(bgaDecklist, { query: LIST })
      decksApi(() => answer(503))
      const res = await call(bgaDecklist, { query: LIST })
      expect(res.statusCode).toBe(200)
      expect(res.body['hydra:member'][0].id).toBe('deck-hugo')
    })
  })

  it('sealed-pools-schema.sql replays twice on a populated database without touching the data', async () => {
    const t = await mkTournament({ name: 'Survivor' })
    const p = await getOrCreateTournamentPool('alice', t)
    await query("UPDATE sealed_pools SET created_by = 'page' WHERE id = $1", [p.id])
    const sql = fs.readFileSync(path.resolve(__dirname, '../../sealed-pools-schema.sql'), 'utf8')
    await query(sql)
    await query(sql)
    expect((await query('SELECT tournament_ref, created_by, cards IS NOT NULL AS stored FROM sealed_pools WHERE id = $1', [p.id])).rows[0]).toEqual({ tournament_ref: t.id, created_by: 'page', stored: true })
    const fks = (await query("SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'sealed_pools'::regclass AND contype = 'f' AND confrelid = 'tournaments'::regclass")).rows[0].n
    expect(fks).toBe(1)
    const idx = (await query("SELECT indexname FROM pg_indexes WHERE tablename IN ('sealed_pools', 'tournaments')")).rows.map(r => r.indexname)
    expect(idx).toEqual(expect.arrayContaining(['tournaments_bga_tournament_id_live', 'sealed_pools_one_per_sub_per_tournament_ref', 'sealed_pools_by_tournament_ref', 'sealed_pools_legacy_by_bga_id']))
    expect(idx).not.toContain('tournaments_bga_tournament_id')
  })
})

const FACTION_CONFIG = { ...CONFIG, source: { type: 'faction', faction: 'AX', sets: { CYCLONE: 1, EOLE: 2 }, boosters: 7 }, uniques: { inBoosters: 0, guaranteed: 0, evenFactions: false, faction: null } }

describe('mono-faction tournaments', () => {
  it('stores a faction pool with a null set_code and the config', async () => {
    const tn = await mkTournament({ config: FACTION_CONFIG })
    const pool = await getOrCreateTournamentPool('alice', tn, { createdBy: 'page' })
    const { rows: [row] } = await query('SELECT set_code, config, cards, boosters FROM sealed_pools WHERE id = $1', [pool.id])
    expect(row.set_code).toBeNull()
    expect(row.config.source).toEqual(FACTION_CONFIG.source)
    expect(Object.keys(row.cards).some(r => r.startsWith('ALT_CYCLONE_'))).toBe(true)
    expect(Object.keys(row.cards).some(r => r.startsWith('ALT_EOLE_'))).toBe(true)
  })

  it('BGA path: the deck-list call resolves cards from every set of a faction pool', async () => {
    const tn = await mkTournament({ config: FACTION_CONFIG, bgaTournamentId: '737373' })
    const { fetchSet } = await import('../../src/lib/cardData.js')
    fetchSet.mockClear()
    vi.mocked(verifySub).mockResolvedValue('frank')
    let posted = null
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if ((init.method ?? 'GET') === 'POST') { posted = JSON.parse(init.body); return { ok: true, status: 201, json: async () => ({ id: 'deck-frank', ...posted }) } }
      return { ok: true, status: 200, json: async () => ({}) }
    }))
    try {
      const res = await call(bgaDecklist, { query: { tournamentId: tn.bga_tournament_id, tournamentName: 'x', gameId: 'g1' } })
      expect(res.statusCode).toBe(200)
      expect(fetchSet.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining(['CYCLONE', 'EOLE'])) // the mock's NONCE_ ref is not a known set: never fetched
      for (const c of fetchSet.mock.calls) expect(c).toHaveLength(1) // never the Array.map index as the language
      const pool = (await query("SELECT cards FROM sealed_pools WHERE sub = 'frank'")).rows[0]
      expect(posted.deckCards.length).toBeGreaterThan(0)
      for (const { cardReference } of posted.deckCards) expect(Object.keys(pool.cards)).toContain(cardReference)
    } finally {
      vi.unstubAllGlobals()
      vi.mocked(verifySub).mockResolvedValue(null)
    }
  })

  it('BGA path: a deck holding a stray ref (unknown set, malformed) is still reconciled, not "trusting cache"', async () => {
    const tn = await mkTournament({ name: 'Stray cup', bgaTournamentId: '747474' })
    const pool = await getOrCreateTournamentPool('gina', tn, { createdBy: 'bga' })
    await query("UPDATE sealed_pools SET deck_id = 'deck-gina', deck_card_quantity = 3 WHERE id = $1", [pool.id])
    const { fetchSet, SETS } = await import('../../src/lib/cardData.js')
    const base = fetchSet.getMockImplementation()
    // Like the real community DB: a set it does not serve (or no set at all) is a fetch error.
    fetchSet.mockImplementation(async code => {
      if (!SETS.some(s => s.code === code)) throw new Error(`HTTP 404 for ${code}`)
      return base(code)
    })
    vi.mocked(verifySub).mockResolvedValue('gina')
    const patches = []
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      const method = init.method ?? 'GET'
      if (method === 'PATCH') { patches.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) } }
      if (method === 'GET' && new URL(url).pathname === '/api/decks/deck-gina') {
        return { ok: true, status: 200, json: async () => ({
          id: 'deck-gina', name: 'Stray cup', format: 'standard', isDraft: true,
          deckCards: [
            { cardReference: 'ALT_CYCLONE_B_AX_01_C', quantity: 1 },
            { cardReference: 'ALT_DUSTEROP_B_AX_98_C', quantity: 1 },
            { cardReference: 'GARBAGE', quantity: 1 },
          ],
        }) }
      }
      return { ok: false, status: 500, json: async () => ({}) }
    }))
    try {
      const res = await call(bgaDecklist, { query: { tournamentId: '747474', tournamentName: 'x', gameId: 'g1' } })
      expect(res.statusCode).toBe(200)
      // Invalid → "Invalid " prefix only. isDraft is left alone: DeckApi owns it (sealed
      // decks are always archived there), so it is never part of the reconciling PATCH.
      expect(patches).toEqual([{ format: 'sealed', name: 'Invalid Stray cup' }])
      const row = (await query('SELECT deck_name FROM sealed_pools WHERE id = $1', [pool.id])).rows[0]
      expect(row.deck_name).toBe('Invalid Stray cup')
    } finally {
      fetchSet.mockImplementation(base)
      vi.unstubAllGlobals()
      vi.mocked(verifySub).mockResolvedValue(null)
    }
  })
})

const MULTISET_CONFIG = { ...CONFIG, source: { type: 'multiset', sets: { CYCLONE: 4, EOLE: 3 }, boosters: 7 }, uniques: { inBoosters: 0, guaranteed: 0, evenFactions: false, faction: null, randomOneIn: null } }

describe('V3: multi-set sealed and random uniques', () => {
  const body = {
    name: 'Mixed Cup', description: 'Be there', bgaUrl: 'https://fr.boardgamearena.com/tournament/?id=9301',
    startsAt: inDays(3).toISOString(), endsAt: null, config: MULTISET_CONFIG,
  }

  it('POST stores a multiset split, normalizes a single set to a set source', async () => {
    asUser(ALICE)
    const created = await call(tournamentsIndex, { method: 'POST', body })
    expect(created.statusCode).toBe(201)
    expect(created.body.config.source).toEqual(MULTISET_CONFIG.source)

    const single = await call(tournamentsIndex, {
      method: 'POST',
      body: { ...body, bgaUrl: 'https://boardgamearena.com/tournament?id=9302', config: { ...MULTISET_CONFIG, source: { type: 'multiset', sets: { CYCLONE: 7 }, boosters: 7 } } },
    })
    expect(single.statusCode).toBe(201)
    expect(single.body.config.source).toEqual({ type: 'set', setCode: 'CYCLONE', boosters: 7 })
    const { rows: [row] } = await query("SELECT config->'source'->>'type' AS type FROM tournaments WHERE id = $1", [single.body.id])
    expect(row.type).toBe('set')
  })

  it('POST refuses each V3 problem with its code', async () => {
    asUser(ALICE)
    const post = async (config, n) => call(tournamentsIndex, { method: 'POST', body: { ...body, bgaUrl: `https://boardgamearena.com/tournament?id=${9310 + n}`, config } })
    const sum6 = await post({ ...MULTISET_CONFIG, source: { type: 'multiset', sets: { CYCLONE: 3, EOLE: 3 }, boosters: 7 } }, 1)
    expect(sum6.statusCode).toBe(400)
    expect(sum6.body.config).toEqual(['source.sets'])
    expect((await post({ ...MULTISET_CONFIG, uniques: { ...MULTISET_CONFIG.uniques, randomOneIn: 11 } }, 2)).body.config).toEqual(['uniques.randomOneIn'])
    expect((await post({ ...MULTISET_CONFIG, source: { type: 'multiset', sets: { CYCLONE: 1, FUGUE: 6 }, boosters: 7 }, uniques: { ...MULTISET_CONFIG.uniques, inBoosters: 4 } }, 3)).body.config).toEqual(['uniques.inBoosters'])
    expect((await post({ ...CONFIG, source: { type: 'set', setCode: 'FUGUE', boosters: 7 }, uniques: { inBoosters: 0, guaranteed: 1, evenFactions: false, randomOneIn: 8 } }, 4)).body.config).toEqual(['uniques.unsupportedSet'])
  })

  it('POST in random mode forces inBoosters to 0 and even factions off', async () => {
    asUser(ALICE)
    const res = await call(tournamentsIndex, {
      method: 'POST',
      body: { ...body, bgaUrl: 'https://boardgamearena.com/tournament?id=9320', config: { ...MULTISET_CONFIG, uniques: { inBoosters: 3, guaranteed: 1, evenFactions: true, randomOneIn: 8 } } },
    })
    expect(res.statusCode).toBe(201)
    expect(res.body.config.uniques).toEqual({ inBoosters: 0, guaranteed: 1, evenFactions: false, faction: null, randomOneIn: 8 })
  })

  it('PATCH normalizes a multiset config too', async () => {
    const t = await mkTournament({ organizerSub: 'alice', organizerName: 'Alice' })
    asUser(ALICE)
    const patched = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { config: { ...MULTISET_CONFIG, source: { type: 'multiset', sets: { EOLE: 7, CYCLONE: 0 }, boosters: 7 } } } })
    expect(patched.statusCode).toBe(200)
    expect(patched.body.config.source).toEqual({ type: 'set', setCode: 'EOLE', boosters: 7 })
    const multi = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { config: MULTISET_CONFIG } })
    expect(multi.body.config.source).toEqual(MULTISET_CONFIG.source)
  })

  it('a multiset pool is stored with set_code NULL and reports sourceType multiset; a set pool reports set', async () => {
    const multi = await mkTournament({ config: MULTISET_CONFIG })
    const plain = await mkTournament()
    asUser(ALICE)
    const m = await call(tournamentPoolFor, { query: { id: multi.id } })
    expect(m.statusCode).toBe(200)
    expect(m.body.sourceType).toBe('multiset')
    expect((await query('SELECT set_code IS NULL AS n FROM sealed_pools WHERE id = $1', [m.body.id])).rows[0].n).toBe(true)
    const s = await call(tournamentPoolFor, { query: { id: plain.id } })
    expect(s.body.sourceType).toBe('set')
    expect((await query('SELECT set_code IS NULL AS n FROM sealed_pools WHERE id = $1', [s.body.id])).rows[0].n).toBe(false)
  })

  it('BGA path on a multiset tournament creates the pool from its config', async () => {
    const tn = await mkTournament({ config: MULTISET_CONFIG, bgaTournamentId: '939393' })
    const { fetchSet } = await import('../../src/lib/cardData.js')
    fetchSet.mockClear()
    vi.mocked(verifySub).mockResolvedValue('hugo')
    let posted = null
    vi.stubGlobal('fetch', vi.fn(async (url, init = {}) => {
      if ((init.method ?? 'GET') === 'POST') { posted = JSON.parse(init.body); return { ok: true, status: 201, json: async () => ({ id: 'deck-hugo', ...posted }) } }
      return { ok: true, status: 200, json: async () => ({}) }
    }))
    try {
      const res = await call(bgaDecklist, { query: { tournamentId: tn.bga_tournament_id, tournamentName: 'x', gameId: 'g1' } })
      expect(res.statusCode).toBe(200)
      expect(fetchSet.mock.calls.map(c => c[0])).toEqual(expect.arrayContaining(['CYCLONE', 'EOLE']))
      const pool = (await query("SELECT set_code, cards, config FROM sealed_pools WHERE sub = 'hugo'")).rows[0]
      expect(pool.set_code).toBeNull()
      expect(pool.config.source).toEqual(MULTISET_CONFIG.source)
      expect(posted.deckCards.length).toBeGreaterThan(0)
      for (const { cardReference } of posted.deckCards) expect(Object.keys(pool.cards)).toContain(cardReference)
    } finally {
      vi.unstubAllGlobals()
      vi.mocked(verifySub).mockResolvedValue(null)
    }
  })
})

describe('private tournaments (V4)', () => {
  const bga = id => `https://boardgamearena.com/tournament?id=${id}`
  const postBody = { name: 'Winter Cup', description: 'Be there', startsAt: inDays(3).toISOString(), endsAt: null, config: CONFIG }

  it('the schema adds visibility, public by default, checked', async () => {
    const { rows } = await query("SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'tournaments' AND column_name = 'visibility'")
    expect(rows[0].is_nullable).toBe('NO')
    expect(rows[0].column_default).toContain('public')
    const t = await mkTournament()
    expect(t.visibility).toBe('public')
    await expect(query("UPDATE tournaments SET visibility = 'hidden' WHERE id = $1", [t.id])).rejects.toMatchObject({ code: '23514' })
  })

  it('lists a private tournament to its organizer, a pool holder (page or BGA) and a moderator, to nobody else', async () => {
    const priv = await mkTournament({ visibility: 'private' })
    const pub = await mkTournament()
    await getOrCreateTournamentPool('holder', priv, { createdBy: 'page' })
    await getOrCreateTournamentPool('bgaholder', priv, { createdBy: 'bga' })
    const ids = async viewer => (await listTournaments('open', viewer)).map(r => r.id).sort()
    expect(await ids(null)).toEqual([pub.id])
    expect(await ids({ sub: 'stranger', isModerator: false })).toEqual([pub.id])
    for (const viewer of [{ sub: 'org', isModerator: false }, { sub: 'holder', isModerator: false }, { sub: 'bgaholder', isModerator: false }, { sub: 'mod', isModerator: true }]) {
      expect(await ids(viewer), viewer.sub).toEqual([priv.id, pub.id].sort())
    }
    expect((await listTournaments('upcoming', { sub: 'org', isModerator: false })).map(r => r.visibility)).toContain('private')
  })

  it('GET /api/tournaments filters by the caller; POST defaults to public and refuses other values', async () => {
    const priv = await mkTournament({ visibility: 'private' })
    verifyUser.mockResolvedValue(null)
    expect((await call(tournamentsIndex, { method: 'GET', auth: false })).body.tournaments).toEqual([])
    asUser(ALICE)
    expect((await call(tournamentsIndex, { method: 'GET' })).body.tournaments).toEqual([])
    asUser(MOD)
    expect((await call(tournamentsIndex, { method: 'GET' })).body.tournaments.map(t => [t.id, t.visibility])).toEqual([[priv.id, 'private']])
    asUser(ALICE)
    expect((await call(tournamentsIndex, { method: 'POST', body: { ...postBody, bgaUrl: bga('9101') } })).body.visibility).toBe('public')
    const created = await call(tournamentsIndex, { method: 'POST', body: { ...postBody, bgaUrl: bga('9102'), visibility: 'private' } })
    expect(created.statusCode).toBe(201)
    expect(created.body.visibility).toBe('private')
    expect((await call(tournamentsIndex, { method: 'GET', query: { mine: '1' } })).body.tournaments.map(t => t.visibility).sort()).toEqual(['private', 'public'])
    const bad = await call(tournamentsIndex, { method: 'POST', body: { ...postBody, bgaUrl: bga('9103'), visibility: 'hidden' } })
    expect(bad.statusCode).toBe(400)
    expect(bad.body.fields).toEqual({ visibility: 'invalid_visibility' })
  })

  it('PATCH visibility works whatever the status and on a locked tournament, not on a detached one', async () => {
    const t = await mkTournament({ organizerSub: 'alice' })
    await getOrCreateTournamentPool('bob', t)
    asUser(ALICE)
    const toPrivate = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { visibility: 'private' } })
    expect(toPrivate.statusCode).toBe(200)
    expect(toPrivate.body).toMatchObject({ visibility: 'private', locked: true })
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { action: 'cancel', visibility: 'public' } })).body).toMatchObject({ visibility: 'public', status: 'cancelled' })
    const cancelledToPrivate = await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { visibility: 'private' } })
    expect(cancelledToPrivate.statusCode).toBe(200)
    expect(cancelledToPrivate.body).toMatchObject({ visibility: 'private', status: 'cancelled' })
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { visibility: 'nope' } })).statusCode).toBe(400)
    expect((await call(tournamentsItem, { method: 'GET', query: { id: t.id } })).body.visibility).toBe('private')
    asUser(MOD)
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { action: 'detach' } })).statusCode).toBe(200)
    expect((await call(tournamentsItem, { method: 'PATCH', query: { id: t.id }, body: { visibility: 'private' } })).body).toEqual({ error: 'tournament_detached' })
  })

  it('?bgaId= redacts a private declaration the caller may not see', async () => {
    const priv = await mkTournament({ visibility: 'private', bgaTournamentId: '777', organizerSub: 'alice' })
    const lookup = () => call(tournamentsIndex, { method: 'GET', query: { bgaId: '777' } })
    verifyUser.mockResolvedValue(null)
    const anon = await call(tournamentsIndex, { method: 'GET', query: { bgaId: '777' }, auth: false })
    expect(anon.body).toEqual({ tournaments: [{ visibility: 'private' }], legacy: null })
    asUser({ ...ALICE, sub: 'stranger' })
    expect((await lookup()).body.tournaments).toEqual([{ visibility: 'private' }])
    asUser(ALICE)
    expect((await lookup()).body.tournaments[0]).toMatchObject({ id: priv.id, name: 'Winter Cup', visibility: 'private', viewer: { isOrganizer: true } })
    await getOrCreateTournamentPool('holder', priv)
    asUser({ ...ALICE, sub: 'holder' })
    expect((await lookup()).body.tournaments[0]).toMatchObject({ id: priv.id, viewer: { hasPool: true } })
    asUser(MOD)
    expect((await lookup()).body.tournaments[0].id).toBe(priv.id)
    const pub = await mkTournament({ bgaTournamentId: '778' })
    verifyUser.mockResolvedValue(null)
    expect((await call(tournamentsIndex, { method: 'GET', query: { bgaId: '778' }, auth: false })).body.tournaments[0].id).toBe(pub.id)
  })

  it('bound pools carry the tournament visibility', async () => {
    const priv = await mkTournament({ visibility: 'private' })
    await getOrCreateTournamentPool('alice', priv)
    const { verifySub } = await import('../../api/_lib/auth.js')
    verifySub.mockResolvedValue('alice')
    const res = await call(boundPools)
    expect(res.body.pools[0].tournament).toMatchObject({ id: priv.id, visibility: 'private' })
  })
})
