import { useState, useRef, useCallback } from 'react'
import { loadDisplayCards } from './cardLoader.js'

/**
 * `loadDisplayCards` for a page: cards are merged into its `setCardMap` as they arrive, and what
 * could not be loaded is kept for CardLoadError.jsx.
 * - `loadCards(refs, lang)` starts over: the failures of the previous load are dropped at once,
 *   so their Retry can't compete with it. With `{ append: true }` it adds to the current load.
 * - `retry` loads only the missing cards.
 */
export function useCardLoader(setCardMap) {
  const [failures, setFailures] = useState([])
  const [retrying, setRetrying] = useState(false)
  const langRef = useRef('EN')
  const runRef = useRef(0) // the latest page load: an older one (or its Retry) reports nothing

  const load = useCallback((refs, lang) =>
    loadDisplayCards(refs, lang, cards => setCardMap(prev => ({ ...prev, ...cards }))), [setCardMap])

  const loadCards = useCallback(async (refs, lang = 'EN', { append = false } = {}) => {
    const run = append ? runRef.current : ++runRef.current
    if (!append) {
      langRef.current = lang
      setFailures([])
      setRetrying(false)
    }
    const result = await load(refs, lang)
    if (run === runRef.current && result.failures.length) setFailures(prev => [...prev, ...result.failures])
    return result.cards
  }, [load])

  async function retry() {
    if (retrying) return
    const run = runRef.current
    setRetrying(true)
    const result = await load(failures.flatMap(f => f.refs), langRef.current)
    if (run !== runRef.current) return
    setFailures(result.failures)
    setRetrying(false)
  }

  return { loadCards, failures, retry, retrying }
}
