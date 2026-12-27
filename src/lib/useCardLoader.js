import { useState, useRef, useCallback } from 'react'
import { loadDisplayCards } from './cardLoader.js'

/**
 * `loadDisplayCards` plus what a page needs to report a failure (CardLoadError.jsx):
 * `loadCards` returns the ref -> card map and keeps the failures; `retry` loads only the
 * missing cards and merges them through the page's own `setCardMap`.
 */
export function useCardLoader(setCardMap) {
  const [failures, setFailures] = useState([])
  const [retrying, setRetrying] = useState(false)
  const langRef = useRef('EN')
  const runRef = useRef(0) // a load started later wins over one still in flight

  const loadCards = useCallback(async (refs, lang = 'EN') => {
    const run = ++runRef.current
    langRef.current = lang
    const result = await loadDisplayCards(refs, lang)
    if (run === runRef.current) setFailures(result.failures)
    return result.cards
  }, [])

  async function retry() {
    if (retrying) return
    setRetrying(true)
    try {
      const cards = await loadCards(failures.flatMap(f => f.refs), langRef.current)
      setCardMap(map => ({ ...map, ...cards }))
    } finally {
      setRetrying(false)
    }
  }

  return { loadCards, failures, retry, retrying }
}
