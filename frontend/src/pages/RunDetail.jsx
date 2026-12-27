// One investigation, in detail.
//
// What this page is careful about:
//
//   - The verification badge shows the backend's status. There is no code path
//     here that can turn a claim into "VERIFIED".
//   - The evidence list shows each citation next to the reason it was
//     accepted or rejected, so a reader can see the backend checked it.
//   - The log is rendered as text, never as HTML: it is someone else's CI
//     output and it is untrusted input.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from '../api/client.js';
import { TERMINAL_RUN_STATES, RUN_MUTATING_EVENTS } from '../constants.js';
import StatusBadge from '../components/StatusBadge.jsx';
import VerificationBadge from '../components/VerificationBadge.jsx';
import DiffView from '../components/DiffView.jsx';
import LogExcerpt from '../components/LogExcerpt.jsx';
import EmptyState from '../components/EmptyState.jsx';
import { LoadingBlock } from '../components/Spinner.jsx';
import { useRunStream } from '../hooks/useRunStream.js';
import { displaySource, errorMessage, formatDateTime, formatDuration } from '../utils/format.js';

const TIMELINE_MARKERS = {
  ok: 'timeline__marker--done',
  running: 'timeline__marker--active',
  failed: 'timeline__marker--failed',
  skipped: 'timeline__marker--skipped',
};

const STATE_LABELS = {
  CREATED: 'Created',
  QUEUED: 'Queued',
  FETCHING_SOURCE: 'Fetching source',
  INVESTIGATING: 'Investigating',
  PATCH_PROPOSED: 'Patch proposed',
  VALIDATING: 'Validating',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  TRACKING: 'Tracking workflow',
  TRACKING_EXPIRED: 'Tracking expired',
  CANCELLED: 'Cancelled',
};

function formatStateLabel(state) {
  if (!state) return '—';
  return STATE_LABELS[state] ?? state.replace(/_/g, ' ').toLowerCase();
}

function Evidence({ diagnosis }) {
  const citations = diagnosis?.citations ?? [];
  const evidence = diagnosis?.evidence ?? null;

  if (citations.length === 0) {
    return (
      <p className="prose">
        No citation was produced for this diagnosis, so there is no evidence to show.
      </p>
    );
  }

  return (
    <div className="evidence">
      {citations.map((citation, index) => {
        const verdict =
          evidence?.results?.[index] ??
          evidence?.results?.find(
            (result) => result.file === citation.file && result.line === citation.line,
          );
        const supported = verdict?.status === 'SUPPORTED';
        return (
          <div className="evidence__item" key={`${citation.file}-${citation.line}-${index}`}>
            <div className="evidence__head">
              <span className="evidence__file">
                {citation.file}:{citation.line}
              </span>
              <span className="evidence__lines">
                {supported ? 'checked against the checkout' : verdict?.status ?? 'not checked'}
              </span>
            </div>
            <pre className="evidence__quote">{citation.quote}</pre>
            {citation.note ? <p className="evidence__note">{citation.note}</p> : null}
            {verdict && !supported ? (
              <p className="evidence__note field__error">{verdict.reason}</p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function VerificationControls({ run, patch, refresh }) {
  const base = `/runs/${encodeURIComponent(run.id)}`;
  const update = useMutation({
    mutationFn: ({ action, body }) => api.post(`${base}/${action}`, body),
    onSuccess: refresh,
  });
  const pending = update.isPending || !['COMPLETED', 'FAILED'].includes(run.state);
  const testChange = patch?.evidence?.reasonCode === 'PATCH_MODIFIES_TESTS' ||
    patch?.evidence?.testsModified || run.testsModifiedAcknowledged;

  return (
    <div className="stack stack--tight">
      <label className="checkbox">
        <input
          type="checkbox"
          checked={Boolean(run.executionConsent)}
          disabled={pending}
          onChange={(event) => update.mutate({ action: 'execution-consent', body: { allow: event.target.checked } })}
        />
        <span>Allow this run to execute repository code in the sandbox</span>
      </label>
      {testChange && (
        <label className="checkbox">
          <input
            type="checkbox"
            checked={Boolean(run.testsModifiedAcknowledged)}
            disabled={pending}
            onChange={(event) => update.mutate({
              action: 'acknowledgements', body: { testsModified: event.target.checked },
            })}
          />
          <span>Acknowledge that this patch changes tests</span>
        </label>
      )}
      <div>
        <button
          type="button"
          className="btn btn--ghost"
          disabled={pending}
          onClick={() => update.mutate({ action: 'revalidate' })}
        >
          Verify patch again
        </button>
      </div>
      {update.isError && (
        <p className="field__error" role="alert">
          {errorMessage(update.error, 'Could not update verification.')}
        </p>
      )}
    </div>
  );
}

function TestResult({ title, result }) {
  if (!result) return null;
  const exitSummary = result.timedOut
    ? 'timed out'
    : result.exitCode == null
      ? 'no exit code'
      : `exit ${result.exitCode}`;
  return (
    <details className="test-result">
      <summary>
        <span>{title} · {exitSummary}</span>
      </summary>
      <div className="test-result__body">
        <p className="mono test-result__cmd">
          {result.command} · {formatDuration(result.durationMs)}
        </p>
        {result.infrastructureError && <p className="field__error">{result.infrastructureError}</p>}
        <LogExcerpt text={[result.stdout, result.stderr].filter(Boolean).join('\n')} emptyMessage="No process output." />
      </div>
    </details>
  );
}

export default function RunDetail() {
  const { runId } = useParams();
  const queryClient = useQueryClient();
  const [streamStatus, setStreamStatus] = useState('live');

  const runQuery = useQuery({
    queryKey: ['run', runId],
    queryFn: () => api.get(`/runs/${encodeURIComponent(runId)}`),
    enabled: Boolean(runId),
  });

  const lastSeqRef = useRef(0);
  useEffect(() => {
    lastSeqRef.current = 0;
    setStreamStatus('live');
  }, [runId]);

  const currentRun = runQuery.data?.run ?? null;
  const currentValidationPending = Boolean(currentRun && ['PENDING', 'RUNNING'].includes(currentRun.validation));
  const streamEnabled = Boolean(
    runId &&
      currentRun &&
      (!TERMINAL_RUN_STATES.includes(currentRun.state) || currentValidationPending),
  );

  const refresh = useCallback(() => {
    return queryClient.invalidateQueries({ queryKey: ['run', runId] });
  }, [queryClient, runId]);

  // The stream tells us *that* something changed; only invalidate on new
  // mutating events so replays and transient stream errors do not cause
  // redundant refetches.
  const handleStreamEvent = useCallback(
    (event) => {
      if (!event) return;
      if (event.type === 'stream.error') {
        setStreamStatus('reconnecting');
        return;
      }
      setStreamStatus('live');
      const seq = Number(event.payload?.seq ?? 0);
      if (seq > 0) {
        if (seq <= lastSeqRef.current) return;
        lastSeqRef.current = seq;
      }
      if (RUN_MUTATING_EVENTS.includes(event.type)) {
        refresh();
      }
    },
    [refresh],
  );
  useRunStream(runId, handleStreamEvent, { enabled: streamEnabled });

  if (runQuery.isLoading) {
    return (
      <div className="page--narrow">
        <LoadingBlock label="Loading the investigation" />
      </div>
    );
  }

  if (runQuery.isError) {
    return (
      <div className="page--narrow">
        <EmptyState
          icon="!"
          title="This investigation is not available"
          description={errorMessage(runQuery.error, 'The run could not be loaded.')}
          action={
            <Link className="btn btn--ghost" to="/">
              Back to investigations
            </Link>
          }
        />
      </div>
    );
  }

  const run = runQuery.data?.run ?? {};
  const source = displaySource(run);
  const diagnosis = run.diagnosis ?? null;
  const patch = run.patches?.[0] ?? null;
  const verificationPending = ['PENDING', 'RUNNING'].includes(run.validation);
  const acknowledgedTestChange = run.testsModifiedAcknowledged &&
    patch?.evidence?.reasonCode === 'PATCH_MODIFIES_TESTS' && !run.verificationStatus;
  const result = verificationPending || acknowledgedTestChange || (run.state === 'FAILED' && !run.verificationStatus)
    ? null
    : patch;
  const steps = run.steps ?? [];
  const logStep = steps.find((step) => step.kind === 'log');
  const timeline = steps.filter((step) => step.kind !== 'log');

  return (
    <div className="stack">
      <header className="page-header">
        <div className="page-header__text">
          <Link className="back-link" to="/">
            ← Back to investigations
          </Link>
          <h1>{source.primary}</h1>
          <p className="page-header__subtitle">
            {source.secondary} · started {formatDateTime(run.createdAt)}
          </p>
        </div>
        <div className="page-header__actions">
          {streamEnabled ? (
            <span
              className={`badge ${streamStatus === 'reconnecting' ? 'badge--warning' : 'badge--success badge--live'}`}
              role="status"
              aria-live="polite"
            >
              <span className="badge__dot" aria-hidden="true" />
              {streamStatus === 'reconnecting' ? 'Reconnecting…' : 'Live'}
            </span>
          ) : null}
          <span aria-live="polite">
            <StatusBadge state={run.state} size="lg" />
          </span>
        </div>
      </header>

      <div className="split-main">
        <div className="stack">
          <section className="card">
            <div className="card__header">
              <h2 className="card__title">Diagnosis</h2>
              {diagnosis?.category ? <span className="pill">{diagnosis.category}</span> : null}
            </div>
            <div className="card__body stack">
              {diagnosis ? (
                <>
                  <p className="prose">{diagnosis.rootCause ?? diagnosis.summary}</p>
                  {diagnosis.suggestedFix ? (
                    <p className="prose card__hint">{diagnosis.suggestedFix}</p>
                  ) : null}
                  <p className="card__hint">
                    Produced by {diagnosis.producedBy ?? 'the agent'}
                    {diagnosis.confidence !== undefined
                      ? ` · confidence ${Math.round((diagnosis.confidence ?? 0) * 100)}%`
                      : ''}
                  </p>
                </>
              ) : (
                <p className="prose">
                  No diagnosis has been produced yet. The run is {formatStateLabel(run.state).toLowerCase()}.
                </p>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card__header">
              <h2 className="card__title">Evidence</h2>
              {diagnosis?.evidence ? (
                <span className="pill">
                  {diagnosis.evidence.validCount}/{diagnosis.evidence.total} citations checked
                </span>
              ) : null}
            </div>
            <div className="card__body">
              <Evidence diagnosis={diagnosis} />
            </div>
          </section>

          <section className="card">
            <div className="card__header">
              <h2 className="card__title">Patch</h2>
            </div>
            <div className="card__body">
              <DiffView diff={patch?.diff} emptyMessage="No patch was produced for this run." />
            </div>
          </section>

          <section className="card">
            <div className="card__header">
              <h2 className="card__title">CI log</h2>
            </div>
            <div className="card__body">
              <LogExcerpt
                text={logStep?.detail ?? ''}
                emptyMessage="No log was captured for this run."
                showLineNumbers
              />
            </div>
          </section>
        </div>

        <div className="stack">
          <section className="card">
            <div className="card__header">
              <h2 className="card__title">Verification</h2>
            </div>
            <div className="card__body stack">
              {verificationPending ? (
                <p role="status">Verification {run.validation === 'RUNNING' ? 'is running' : 'is queued'}.</p>
              ) : acknowledgedTestChange && run.state !== 'FAILED' ? (
                <p role="status">Test changes acknowledged. You can verify this patch again.</p>
              ) : (
                <VerificationBadge
                  status={result?.status ?? run.verificationStatus}
                  reason={run.validationReason ?? result?.reason ?? run.verificationReason ?? run.errorMessage}
                  showHint
                />
              )}
              {result?.evidence?.runtime && <p className="card__hint">Sandbox runtime {result.evidence.runtime}</p>}
              <TestResult title="Baseline" result={result?.baseline} />
              <TestResult title="Patched" result={result?.patched} />
              {patch?.diff && <VerificationControls run={run} patch={patch} refresh={refresh} />}
            </div>
          </section>

          <section className="card">
            <div className="card__header">
              <h2 className="card__title">Details</h2>
            </div>
            <div className="card__body">
              <dl className="meta-list">
                <dt>Run id</dt>
                <dd className="mono">{run.id}</dd>
                <dt>State</dt>
                <dd>{formatStateLabel(run.state)}</dd>
                <dt>Failure signature</dt>
                <dd className="mono">{run.failureSignature ?? '—'}</dd>
                <dt>Category</dt>
                <dd>{run.failureCategory ?? '—'}</dd>
                <dt>Completed</dt>
                <dd>{formatDateTime(run.completedAt)}</dd>
              </dl>
            </div>
          </section>

          <section className="card">
            <div className="card__header">
              <h2 className="card__title">Timeline</h2>
            </div>
            <div className="card__body">
              {timeline.length === 0 ? (
                <p className="prose">Nothing has happened yet.</p>
              ) : (
                <ol className="timeline">
                  {timeline.map((step) => (
                    <li className="timeline__item" key={step.id}>
                      <span className="timeline__rail">
                        <span
                          className={`timeline__marker ${TIMELINE_MARKERS[step.status] ?? ''}`}
                          aria-hidden="true"
                        />
                      </span>
                      <div className="timeline__body">
                        <div className="timeline__title">
                          <span>{step.title}</span>
                          <span className="timeline__time">{formatDateTime(step.createdAt)}</span>
                        </div>
                        {step.detail ? <p className="timeline__detail">{step.detail}</p> : null}
                        <span className="timeline__kind">{step.kind}</span>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
