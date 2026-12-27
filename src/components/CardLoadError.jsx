import { SET_ABBREV, SET_FULL_NAMES } from '../lib/cardData.js'
import { useLang } from '../lib/i18n/i18n.jsx'

/**
 * Says which sets could not be loaded and why, with a Retry. The technical line is there on
 * purpose: a player's screenshot is then enough to know what failed.
 */
export default function CardLoadError({ failures, onRetry, retrying }) {
  const { t, tc } = useLang()
  if (!failures.length) return null
  return (
    <div role="alert" className="shrink-0 m-2 px-4 py-3 rounded-lg border border-danger/40 bg-danger-soft text-sm flex flex-wrap items-center gap-3">
      <div className="flex-1 min-w-[220px]">
        <p className="font-semibold text-danger">{t('cardLoadError.title')}</p>
        <p className="text-ink2">{t('cardLoadError.body')}</p>
        <ul className="mt-1 text-xs text-muted break-words">
          {failures.map(f => (
            <li key={f.setCode}>
              {SET_FULL_NAMES[SET_ABBREV[f.setCode]] ?? f.setCode} ({tc('cardLoadError.cards', f.refs.length)}) · API: {f.apiError} · DB: {f.dbError}
            </li>
          ))}
        </ul>
      </div>
      <button onClick={onRetry} disabled={retrying}
        className="px-4 py-2 rounded-lg bg-accent text-on-accent font-semibold disabled:opacity-50">
        {retrying ? t('cardLoadError.retrying') : t('cardLoadError.retry')}
      </button>
    </div>
  )
}
