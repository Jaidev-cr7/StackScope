import { useEffect, useMemo, useRef, useState } from 'react';

/**
 * Unified-diff parser.
 *
 * This turns patch text into a structure the renderer can colour. It is a pure
 * text parse: nothing here is ever inserted as HTML, and the line contents are
 * rendered as text nodes further down.
 */
export function parseUnifiedDiff(diff) {
  const files = [];
  const lines = String(diff ?? '').split(/\r?\n/);

  let file = null;
  let hunk = null;

  const startFile = (path) => {
    file = {
      oldPath: path ?? null,
      newPath: path ?? null,
      headerPath: path ?? null,
      binary: false,
      hunks: [],
      added: 0,
      removed: 0,
    };
    files.push(file);
    hunk = null;
    return file;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line.startsWith('diff --git ')) {
      const match = /^diff --git (.+?) (.+)$/.exec(line);
      const a = match ? match[1] : null;
      const b = match ? match[2] : null;
      file = startFile(stripPrefix(a) ?? stripPrefix(b));
      if (a) file.oldPath = stripPrefix(a);
      if (b) file.newPath = stripPrefix(b);
      hunk = null;
      continue;
    }

    if (line.startsWith('--- ')) {
      const path = stripPrefix(line.slice(4));
      if (!file) file = startFile(path);
      file.oldPath = path === '/dev/null' ? null : path;
      if (line.slice(4).includes('\t')) file.headerPath = stripPrefix(line.slice(4).split('\t')[0]);
      continue;
    }

    if (line.startsWith('+++ ')) {
      const path = stripPrefix(line.slice(4));
      if (!file) file = startFile(path);
      file.newPath = path === '/dev/null' ? null : path;
      if (line.slice(4).includes('\t')) file.headerPath = stripPrefix(line.slice(4).split('\t')[0]);
      continue;
    }

    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      if (file) file.binary = true;
      continue;
    }

    if (line.startsWith('new file mode') || line.startsWith('deleted file mode')) {
      continue;
    }

    if (line.startsWith('@@')) {
      const match = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@+(.*)$/.exec(line);
      if (!file) file = startFile(null);
      hunk = {
        header: line,
        oldStart: match ? Number(match[1]) : 0,
        oldCount: match && match[2] !== undefined ? Number(match[2]) : 1,
        newStart: match ? Number(match[3]) : 0,
        newCount: match && match[4] !== undefined ? Number(match[4]) : 1,
        heading: match ? match[5].trim() : '',
        rows: [],
        oldIndex: match ? Number(match[1]) : 1,
        newIndex: match ? Number(match[3]) : 1,
      };
      file.hunks.push(hunk);
      continue;
    }

    if (!hunk || !file) continue;

    if (line.startsWith('\\')) {
      hunk.rows.push({ type: 'meta', oldNo: null, newNo: null, text: line.slice(1) });
      continue;
    }

    const marker = line[0];
    const text = line.slice(1);

    if (marker === '+') {
      hunk.rows.push({ type: 'add', oldNo: null, newNo: hunk.newIndex, text });
      hunk.newIndex += 1;
      file.added += 1;
    } else if (marker === '-') {
      hunk.rows.push({ type: 'del', oldNo: hunk.oldIndex, newNo: null, text });
      hunk.oldIndex += 1;
      file.removed += 1;
    } else if (marker === ' ' || line === '') {
      hunk.rows.push({
        type: 'context',
        oldNo: hunk.oldIndex,
        newNo: hunk.newIndex,
        text,
      });
      hunk.oldIndex += 1;
      hunk.newIndex += 1;
    } else {
      // Not part of a hunk body (trailing junk, a commit message, ...).
      hunk = null;
    }
  }

  return files;
}

function stripPrefix(value) {
  if (value === undefined || value === null) return null;
  const cleaned = String(value).trim();
  if (cleaned === '/dev/null') return '/dev/null';
  return cleaned.replace(/^[ab]\//, '');
}

function fileLabel(file) {
  if (file.newPath && file.oldPath && file.newPath !== file.oldPath) {
    return `${file.oldPath} → ${file.newPath}`;
  }
  return file.newPath || file.oldPath || file.headerPath || 'unknown file';
}

export default function DiffView({ diff, emptyMessage = 'No patch was produced.' }) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!diff || typeof diff !== 'string' || diff.trim() === '') {
    return <p className="prose">{emptyMessage}</p>;
  }

  const copyDiff = async () => {
    try {
      await navigator.clipboard?.writeText(diff);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard may be unavailable in restricted contexts; fail silently.
    }
  };

  if (files.length === 0) {
    // A diff we cannot parse is still worth showing verbatim - better a wall
    // of monospace than nothing.
    return (
      <div>
        <div className="toolbar">
          <span className="toolbar__summary">Raw patch</span>
          <div className="toolbar__actions">
            <button type="button" className="btn btn--ghost btn--sm" onClick={copyDiff}>
              {copied ? 'Copied' : 'Copy diff'}
            </button>
          </div>
        </div>
        <pre className="log diff__raw" data-testid="diff-raw">
          {diff}
        </pre>
      </div>
    );
  }

  const totalAdded = files.reduce((sum, file) => sum + file.added, 0);
  const totalRemoved = files.reduce((sum, file) => sum + file.removed, 0);

  return (
    <div>
      <div className="toolbar">
        <span className="toolbar__summary">
          <span>{files.length === 1 ? '1 file' : `${files.length} files`}</span>
          <span className="added">+{totalAdded}</span>
          <span className="removed">−{totalRemoved}</span>
        </span>
        <div className="toolbar__actions">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            aria-pressed={wrap}
            onClick={() => setWrap((current) => !current)}
          >
            Wrap lines
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={copyDiff}>
            {copied ? 'Copied' : 'Copy diff'}
          </button>
        </div>
      </div>

      <div className={`diff${wrap ? ' diff--wrap' : ''}`} data-testid="diff-view">
        {files.map((file, index) => (
          <section className="diff__file" key={`${fileLabel(file)}-${index}`}>
            <header className="diff__file-header">
              <span className="diff__path">{fileLabel(file)}</span>
              <span className="diff__stat">
                <span className="added">+{file.added}</span>{' '}
                <span className="removed">−{file.removed}</span>
              </span>
            </header>

            {file.binary ? (
              <p className="diff__note">Binary file - no textual diff.</p>
            ) : null}

            {file.hunks.map((hunk, hunkIndex) => (
              <div className="diff__hunk" key={`${hunk.header}-${hunkIndex}`}>
                <div className="diff__hunk-header">
                  {hunk.header}
                </div>
                <div className="diff__lines">
                  {hunk.rows.map((row, rowIndex) => (
                    <div
                      className={`diff__row diff__row--${row.type}`}
                      key={`${rowIndex}-${row.text}`}
                      data-diff-type={row.type}
                    >
                      <span className="diff__no">{row.oldNo ?? ''}</span>
                      <span className="diff__no">{row.newNo ?? ''}</span>
                      <span className="diff__marker">
                        {row.type === 'add' ? '+' : row.type === 'del' ? '−' : row.type === 'meta' ? '\\' : ' '}
                      </span>
                      <span className="diff__text">{row.text}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}
