// Loading the cards a page displays (src/lib/cardLoader.js): the cards API first, the set files
// as a fallback, and a visible error with a Retry when a set could not be loaded from either.
// Failures are simulated in the browser with 429s (the guards refuse any 5xx).
import { test, expect } from '../support/fixtures.js'
import { multisetTournamentBody } from '../support/api.js'
import { expectNoHorizontalScroll } from '../support/guards.js'
import { openPoolPage } from '../support/pages.js'
import { setOf } from '../support/pools.js'
import { t } from '../support/i18n.js'
import { startsWith } from '../support/text.js'

const BATCH = '**/cards/api/cards/batch'
const CORS = { 'access-control-allow-origin': '*' }
const refuse = route => route.fulfill({ status: 429, headers: CORS, json: { error: 'slow down' } })
const alertBox = page => page.getByRole('alert').filter({ hasText: t('cardLoadError.title') })
const retryButton = page => alertBox(page).getByRole('button', { name: t('cardLoadError.retry'), exact: true })
const unknownGroup = page => page.getByText('??', { exact: false })
const isUnique = ref => ref.includes('_U_')

// `set` can be loaded from neither source; returns a function that brings it back.
async function breakSet(target, set) {
  const batch = async route => {
    if (route.request().method() !== 'POST') return route.fallback()
    const res = await route.fetch()
    const cards = await res.json()
    return route.fulfill({ status: 200, headers: CORS, json: cards.filter(c => setOf(c.reference) !== set || isUnique(c.reference)) })
  }
  const file = `**/carddb/${set}/**`
  await target.route(BATCH, batch)
  await target.route(file, refuse)
  return async () => {
    await target.unroute(BATCH, batch)
    await target.unroute(file, refuse)
  }
}

const NO_UNIQUES = { inBoosters: 0, guaranteed: 0, evenFactions: false, faction: null, randomOneIn: null }
const twoSets = () => multisetTournamentBody({
  name: 'Two sets',
  config: { source: { type: 'multiset', sets: { CYCLONE: 4, EOLE: 3 } }, heroes: 'packs', uniques: NO_UNIQUES, excludeBanlist: false },
})

async function seedPool(seed, who = 'alice') {
  const tournament = await seed.tournament('alice', twoSets())
  return { tournament, pool: await seed.pool(who, tournament.id) }
}
const cardsOfSet = (pool, set) => Object.entries(pool.cards).filter(([ref]) => setOf(ref) === set).reduce((n, [, qty]) => n + qty, 0)

// Opens the pool page with the network rules of `before` in place from the first request.
async function openPool({ openAs, seed }, tournament, before = async () => {}) {
  let restore
  const page = await openPoolPage({ seed, openAs: async who => { const p = await openAs(who); restore = await before(p); return p } }, 'alice', tournament.id, 'Two sets')
  return { page, restore }
}

test.beforeEach(async ({ db, fakes }) => {
  await db.resetDb()
  await fakes.reset()
})

test('a multi-set pool loads from the cards API, without any set file', async ({ openAs, seed }) => {
  const { tournament } = await seedPool(seed)
  const files = []
  const { page } = await openPool({ openAs, seed }, tournament, async p => { p.on('request', r => { if (r.url().includes('/carddb/')) files.push(r.url()) }) })
  await expect(page.getByRole('img').first()).toBeVisible()
  await expect(page.getByText(t('tournamentPoolView.loadingYourDeck'))).toHaveCount(0)
  await expect(unknownGroup(page)).toHaveCount(0)
  await expect(alertBox(page)).toHaveCount(0)
  expect(files).toEqual([])
})

test('the cards API refusing everything: the set files take over silently', async ({ openAs, seed }) => {
  const { tournament } = await seedPool(seed)
  const { page } = await openPool({ openAs, seed }, tournament, p => p.route(BATCH, refuse))
  await expect(page.getByText(t('tournamentPoolView.loadingYourDeck'))).toHaveCount(0)
  await expect(unknownGroup(page)).toHaveCount(0)
  await expect(alertBox(page)).toHaveCount(0)
})

test('a set file that fails once is asked again', async ({ openAs, seed }) => {
  const { tournament } = await seedPool(seed)
  let calls = 0
  const { page } = await openPool({ openAs, seed }, tournament, async p => {
    await p.route(BATCH, refuse)
    await p.route('**/carddb/EOLE/**', route => ++calls === 1 ? refuse(route) : route.fallback())
  })
  await expect(page.getByText(t('tournamentPoolView.loadingYourDeck'))).toHaveCount(0)
  await expect(unknownGroup(page)).toHaveCount(0)
  await expect(alertBox(page)).toHaveCount(0)
  expect(calls).toBe(2)
})

test('one set out of two missing: named with its reason, Retry brings it back', async ({ openAs, seed }) => {
  const { tournament, pool } = await seedPool(seed)
  const { page, restore } = await openPool({ openAs, seed }, tournament, p => breakSet(p, 'EOLE'))
  await expect(alertBox(page)).toContainText('Roots of Corruption')
  await expect(alertBox(page)).not.toContainText('Skybound Odyssey')
  await expect(alertBox(page)).toContainText('API: not found · DB: HTTP 429')
  await expect(unknownGroup(page)).toContainText(`(${cardsOfSet(pool, 'EOLE')})`)
  await expect(page.getByRole('button', { name: t('tournamentPoolView.makeRandomDeck') })).toBeDisabled()

  // Still down: the message stays.
  await retryButton(page).click()
  await expect(retryButton(page)).toBeEnabled()
  await expect(unknownGroup(page)).toHaveCount(1)

  await restore()
  await retryButton(page).click()
  await expect(alertBox(page)).toHaveCount(0)
  await expect(unknownGroup(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: t('tournamentPoolView.makeRandomDeck') })).toBeEnabled()
})

test('a deck edited while a set was missing survives the Retry and is saved again', async ({ openAs, seed, fakes }) => {
  const { tournament } = await seedPool(seed)
  const { page, restore } = await openPool({ openAs, seed }, tournament, p => breakSet(p, 'EOLE'))
  await expect(alertBox(page)).toBeVisible()
  await page.getByRole('button', { name: '+', exact: true }).first().click()
  await expect(page.getByText(t('deckValidity.cardsOf30Plus', { n: 1 }))).toBeVisible()
  await expect.poll(async () => (await fakes.decks('alice')).length).toBe(1)
  await expect(page.getByText(t('tournamentPoolView.syncingDeck'))).toHaveCount(0)

  await restore()
  const saved = page.waitForRequest(r => r.method() === 'PATCH' && r.url().includes('/api/decks/'))
  await retryButton(page).click()
  await saved
  await expect(alertBox(page)).toHaveCount(0)
  await expect(page.getByText(t('deckValidity.cardsOf30Plus', { n: 1 }))).toBeVisible()
  expect(await fakes.decks('alice')).toHaveLength(1)
})

test('the booster opening reports a missing set instead of spinning forever', async ({ openAs, seed }) => {
  const { tournament, pool } = await seedPool(seed)
  const page = await openAs('alice')
  const restore = await breakSet(page, setOf(pool.boosters[0][0]))
  await page.goto(`/tournament/t/${tournament.id}/pool`)
  await expect(page.getByText(t('packReveal.openingYourPool'))).toBeVisible()
  await expect(alertBox(page).first()).toBeVisible()
  const reveal = page.locator('.fixed.inset-0').filter({ hasText: t('packReveal.openingYourPool') })
  await expect(alertBox(reveal)).toBeVisible()
  await expect(reveal.getByText(t('packReveal.openingBooster'))).toHaveCount(0)
  await restore()
  await retryButton(reveal).click()
  await expect(alertBox(page)).toHaveCount(0)
  await expect(page.getByRole('img').first()).toBeVisible()
})

test('the message fits a phone', { tag: ['@mobile'] }, async ({ openAs, seed }) => {
  const { tournament } = await seedPool(seed)
  const { page } = await openPool({ openAs, seed }, tournament, p => breakSet(p, 'EOLE'))
  await expect(retryButton(page)).toBeInViewport()
  await expectNoHorizontalScroll(page)
})

const cycloneRefs = async db => (await db.query('SELECT state FROM draft_rooms')).rows[0].state

async function startRoom(page, modeId) {
  await page.goto('/')
  await page.getByRole('button', { name: t('home.createRoom') }).click()
  await page.getByPlaceholder(t('home.displayNamePlaceholderAlice')).fill('alice')
  await page.getByRole('button', { name: t('home.createRoomBtn') }).click()
  await page.waitForURL(/\/room\/[A-Z0-9]+$/)
  await page.getByRole('button', { name: startsWith(t(`lobby.modes.${modeId}.name`)) }).click()
  const next = page.getByRole('button', { name: t('lobby.next'), exact: true })
  await next.click()
  await page.getByRole('button', { name: 'Skybound Odyssey' }).click()
  await next.click()
}

test('a room sealed: missing set reported, Retry shows the cards', async ({ page, db }) => {
  await startRoom(page, 'sealed')
  await page.getByRole('button', { name: t('lobby.startSealed') }).click()
  await page.waitForURL(/\/sealed$/)
  await expect(page.getByRole('img').first()).toBeVisible()
  await expect(alertBox(page)).toHaveCount(0)
  expect((await cycloneRefs(db)).phase).toBe('sealed')

  const restore = await breakSet(page, 'CYCLONE')
  await page.reload()
  await expect(alertBox(page)).toContainText('Skybound Odyssey')
  await restore()
  await retryButton(page).click()
  await expect(alertBox(page)).toHaveCount(0)
  await expect.poll(() => page.getByRole('img').count()).toBeGreaterThanOrEqual(12)
})

for (const phase of ['drafting', 'done']) {
  test(`a ${phase} room: missing set reported, Retry shows the cards`, async ({ page, db }) => {
    await startRoom(page, 'sealed')
    await page.getByRole('button', { name: t('lobby.startSealed') }).click()
    await page.waitForURL(/\/sealed$/)
    // The same dealt cards, as a one-player draft in progress / finished.
    const state = await cycloneRefs(db)
    const packs = state.sealedPacks['0']
    const next = {
      ...state, phase, round: 1, sealedPacks: undefined,
      packs: { 0: phase === 'done' ? [] : packs[0] }, picks: { 0: packs[1] },
      remainingPacks: [], waitingFor: phase === 'done' ? [] : [0], pickDeadline: null,
    }
    await db.query('UPDATE draft_rooms SET state = $1', [JSON.stringify(next)])
    const url = page.url().replace(/sealed$/, phase === 'done' ? 'results' : 'draft')
    const restore = await breakSet(page, 'CYCLONE')
    await page.goto(url)
    await expect(alertBox(page)).toContainText('Skybound Odyssey')
    await expect(page).toHaveURL(url)
    await restore()
    await retryButton(page).click()
    await expect(alertBox(page)).toHaveCount(0)
    await expect.poll(() => page.getByRole('img').count()).toBeGreaterThanOrEqual(12)
  })
}
