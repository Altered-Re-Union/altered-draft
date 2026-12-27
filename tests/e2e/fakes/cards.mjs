// Fake cards.alteredcore.org: synthesises a unique from its reference, in the shape
// normalizeAlteredCore (src/lib/cardData.js) reads. The faction comes from the same
// faction-range windows pickDeterministicUniques draws from, so a faction check against
// this fake is a check against real data, not an echo.
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT_DIR } from '../support/env.js'

const FACTION_NAMES = { AX: 'Axiom', BR: 'Bravos', LY: 'Lyra', MU: 'Muna', OR: 'Ordis', YZ: 'Yzmir' }
const UNIQUE_REF = /^ALT_([A-Z]+)_B_([A-Z]{2})_(\d+)_U_(\d+)$/
const rangesCache = new Map()

function rangesOf(set, rangesDir) {
  const file = path.resolve(ROOT_DIR, rangesDir, `${set}.json`)
  if (!rangesCache.has(file)) rangesCache.set(file, fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null)
  return rangesCache.get(file)
}

export function factionOfUnique(ref, rangesDir = 'src/lib/data/factionRanges') {
  const m = UNIQUE_REF.exec(String(ref))
  if (!m) return null
  const [, set, fam, num, serialStr] = m
  const windows = rangesOf(set, rangesDir)?.[`${fam}_${num}`]
  if (!windows) return null
  const serial = Number(serialStr)
  for (const [faction, ranges] of Object.entries(windows)) {
    if (ranges.some(([lo, hi]) => serial >= lo && serial <= hi)) return faction
  }
  return null
}

export function synthesizeUnique(ref) {
  const code = factionOfUnique(ref)
  if (!code) return null
  const [, , fam, num, serial] = UNIQUE_REF.exec(ref)
  return {
    reference: ref,
    name: { en: `Unique ${fam}_${num} #${serial}` },
    faction: { code, name: FACTION_NAMES[code] },
    rarity: { reference: 'UNIQUE' },
    cardType: { reference: 'CHARACTER' },
    mainCost: 3, recallCost: 2, forestPower: 1, mountainPower: 1, oceanPower: 1,
    imagePath: '',
  }
}

// A booster card, from the e2e set fixtures (community card DB shape) to the API's shape.
const POWERS = { forestPower: 'FOREST_POWER', mountainPower: 'MOUNTAIN_POWER', oceanPower: 'OCEAN_POWER' }
const setCache = new Map()

function setCards(set) {
  if (!setCache.has(set)) {
    const file = path.join(ROOT_DIR, 'tests/e2e/fixtures/cards', set, `${set}_EN.json`)
    const cards = /^[A-Z]+$/.test(set) && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []
    setCache.set(set, new Map(cards.map(c => [c.reference, c])))
  }
  return setCache.get(set)
}

const int = v => v == null ? null : Number(String(v).replace(/#/g, ''))

export function boosterCard(ref) {
  const card = setCards(ref.split('_')[1] ?? '').get(ref)
  if (!card) return null
  const { reference: code, name } = card.mainFaction
  return {
    reference: ref,
    name: { en: card.name },
    faction: { code, name },
    rarity: { reference: card.rarity.reference },
    cardType: { reference: card.cardType.reference },
    mainCost: int(card.elements?.MAIN_COST),
    recallCost: int(card.elements?.RECALL_COST),
    ...Object.fromEntries(Object.entries(POWERS).map(([key, el]) => [key, int(card.elements?.[el])])),
    imagePath: '',
  }
}

export function createCardsApi() {
  const router = express.Router()
  router.get('/api/cards', (req, res) => {
    if (req.query.reference) {
      const card = synthesizeUnique(String(req.query.reference))
      return res.json({ member: card ? [card] : [] })
    }
    // Rooms' "add random uniques" (out of scope): must answer, never crash.
    res.json({ member: [] })
  })
  // The cards a page displays (src/lib/cardLoader.js) and the renderer's data for the unique
  // faces (src/lib/uniqueFaces.js): an array, the references the API doesn't know are left
  // out. Same limit as the real one.
  router.post('/api/cards/batch', (req, res) => {
    const refs = Array.isArray(req.body?.references) ? req.body.references : []
    if (refs.length > 200) return res.status(400).json({ error: 'Maximum 200 references per request' })
    res.json(refs.map(ref => synthesizeUnique(String(ref)) ?? boosterCard(String(ref))).filter(Boolean))
  })
  return { router }
}
