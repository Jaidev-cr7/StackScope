import { useEffect, useMemo, useRef, useState } from 'react';

import EmptyState from './EmptyState.jsx';
import { toLines } from '../utils/format.js';

const COLLAPSED_LINES = 200;

/**
 * Monospace log output.
 *
 * Logs are untrusted input (they came from someone else's CI). They are
 * rendered as text nodes only - never as HTML - so a log line containing
 * `<img onerror=...>` shows up as those literal characters.
 */
export default function LogExcerpt({
  text = '',
  lines,
  title,
  maxLines = COLLAPSED_LINES,
  showLineNumbers = false,
  emptyMessage = 'No output captured yet.',
  emptyTitle = 'Nothing logged yet',
}) {
  const [expanded, setExpanded] = useState(false);
  const [tall, setTall] = useState(false);
  const [filter, setFilter] = useState('');
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const allLines = useMemo(() => (lines !== undefined ? toLines(lines) : toLines(text)), [lines, text]);

  const indexedLines = useMemo(
    () => allLines.map((line, index) => ({ line, number: index + 1 })),
    [allLines],
  );

  const query = filter.trim().toLowerCase();
  const matchedLines = useMemo(
    () => (query ? indexedLines.filter((entry) => entry.line.toLowerCase().includes(query)) : indexedLines),
    [indexedLines, query],
  );

  if (allLines.length === 0 || (allLines.length === 1 && allLines[0] === '')) {
    return <EmptyState icon="≡" title={emptyTitle} description={emptyMessage} />;
  }

  const isLong = matchedLines.length > maxLines;
  const visible = expanded || !isLong ? matchedLines : matchedLines.slice(0, maxLines);

  const copyLog = async () => {
    try {
      await navigator.clipboard?.writeText(allLines.join('\n'));
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts; fail silently.
    }
  };

  return (
    <div data-testid="log-excerpt">
      {title ? <p className="card__hint" style={{ marginBottom: 'var(--space-2)' }}>{title}</p> : null}

      <div className="toolbar">
        <span className="toolbar__summary">
          {query
            ? `${matchedLines.length} of ${allLines.length} lines`
            : `${allLines.length === 1 ? '1 line' : `${allLines.length} lines`}`}
        </span>
        <div className="toolbar__actions">
          <input
            type="search"
            className="input input--sm input--mono"
            placeholder="Filter lines…"
            aria-label="Filter log lines"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            aria-pressed={tall}
            onClick={() => setTall((current) => !current)}
          >
            {tall ? 'Default height' : 'Expand height'}
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={copyLog}>
            {copied ? 'Copied' : 'Copy log'}
          </button>
        </div>
      </div>

      <div
        className={`log${tall ? ' log--expanded' : ''}`}
        role="log"
        aria-label={title || 'Log output'}
      >
        {visible.length === 0 ? (
          <div className="log__line log__line--muted">No lines match &ldquo;{filter}&rdquo;.</div>
        ) : (
          visible.map(({ line, number }) => (
            <div
              className={`log__line${classifyLine(line)}`}
              key={`${number}-${line.slice(0, 24)}`}
            >
              {showLineNumbers ? <span className="log__line-number">{number}</span> : null}
              {line}
            </div>
          ))
        )}
      </div>

      {isLong ? (
        <p className="card__hint" style={{ marginTop: 'var(--space-2)' }}>
          {expanded ? (
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setExpanded(false)}>
              Show first {maxLines} lines
            </button>
          ) : (
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setExpanded(true)}>
              Show all {matchedLines.length} lines
            </button>
          )}
        </p>
      ) : null}
    </div>
  );
}

/** Cheap severity hints so a wall of output has some structure. */
function classifyLine(line) {
  const text = line.trimStart();
  if (text.startsWith('##[error]') || /^error[:\s]/i.test(text) || text.startsWith('FAIL')) {
    return ' log__line--stderr';
  }
  if (text.startsWith('##[') || text.startsWith('>')) return ' log__line--marker';
  if (text === '') return ' log__line--muted';
  return '';
}
