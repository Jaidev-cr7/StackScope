// The dashboard: every investigation this account owns, and a way to start a
// new one.
//
// The list is scoped by the session, not by a filter the client can change:
// the server only ever returns runs belonging to the signed-in account.
import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from '../api/client.js';
import StatusBadge from '../components/StatusBadge.jsx';
import EmptyState from '../components/EmptyState.jsx';
import Spinner from '../components/Spinner.jsx';
import { TERMINAL_RUN_STATES, parseRunUrl } from '../constants.js';
import RepositoryResolver from '../components/RepositoryResolver.jsx';
import RepositoryList from '../components/RepositoryList.jsx';
import { displaySource, errorMessage, formatRelative } from '../utils/format.js';

const SOURCES = [
  { id: 'repository', label: 'A GitHub repository' },
  { id: 'github', label: 'A workflow run URL' },
  { id: 'fixture', label: 'A fixture' },
];

function NewInvestigation({ fixtures, fixturesLoading, fixturesError, onCreated, repository, githubOrigins }) {
  const queryClient = useQueryClient();
  const [source, setSource] = useState('repository');
  const [fixtureId, setFixtureId] = useState('');
  const [runUrl, setRunUrl] = useState('');
  const [allowExecution, setAllowExecution] = useState(false);
  const tabRefs = useRef([]);

  // The URL is checked here as well as on the server, so the user finds out
  // that a URL is malformed before a request is sent. The server still
  // validates it - a client-side check is a convenience, never a control.
  const urlProblem = runUrl && !parseRunUrl(runUrl, githubOrigins) ? 'That is not a GitHub Actions run URL.' : null;
  const canSubmit =
    source === 'fixture' ? Boolean(fixtureId) : source === 'repository' ? true : Boolean(runUrl) && !urlProblem;

  const createRun = useMutation({
    mutationFn: (payload) => api.post('/runs', { ...payload, allowExecution }),
    onSuccess: (data) => {
      setFixtureId('');
      setRunUrl('');
      queryClient.invalidateQueries({ queryKey: ['runs'] });
      onCreated?.(data?.run);
    },
  });

  const selectSource = (nextId) => {
    setSource(nextId);
    createRun.reset();
  };

  const handleTabKeyDown = (event, index) => {
    let nextIndex = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % SOURCES.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + SOURCES.length) % SOURCES.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = SOURCES.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    selectSource(SOURCES[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  };

  const submit = (event) => {
    event.preventDefault();
    if (!canSubmit) return;
    createRun.mutate(source === 'fixture' ? { fixtureId } : { runUrl: runUrl.trim() });
  };

  const tabs = (
    <div className="tabs" role="tablist" aria-label="Source">
      {SOURCES.map((option, index) => (
        <button
          key={option.id}
          ref={(el) => {
            tabRefs.current[index] = el;
          }}
          id={`source-tab-${option.id}`}
          type="button"
          role="tab"
          className="tab"
          aria-selected={source === option.id}
          aria-controls={`source-panel-${option.id}`}
          tabIndex={source === option.id ? 0 : -1}
          onClick={() => selectSource(option.id)}
          onKeyDown={(event) => handleTabKeyDown(event, index)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );

  const executionConsent = (
    <label className="checkbox" htmlFor="new-run-execution">
      <input
        id="new-run-execution"
        type="checkbox"
        checked={allowExecution}
        onChange={(event) => setAllowExecution(event.target.checked)}
      />
      <span>
        Run this project&apos;s test command to verify a patch. Without it the run can
        analyse the failure but cannot prove a fix.
      </span>
    </label>
  );

  if (source === 'repository') {
    // Repository Mode has its own component: it resolves the link and then
    // offers the failures it found, which is a different shape of form from
    // "pick one thing and submit".
    return (
      <div className="stack">
        {tabs}
        <div
          id="source-panel-repository"
          role="tabpanel"
          aria-labelledby="source-tab-repository"
        >
          <RepositoryResolver
            key={repository?.id ?? 'new'}
            onCreated={onCreated}
            repository={repository}
            githubOrigins={githubOrigins}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="stack">
      {tabs}
      <form
        id={`source-panel-${source}`}
        role="tabpanel"
        aria-labelledby={`source-tab-${source}`}
        className="stack"
        onSubmit={submit}
      >
        <div className="row">
          {source === 'fixture' ? (
            <div className="field" style={{ flex: 1 }}>
              <label className="field__label" htmlFor="new-run-fixture">
                Fixture to investigate
              </label>
              <select
                id="new-run-fixture"
                className="select"
                value={fixtureId}
                onChange={(event) => setFixtureId(event.target.value)}
                disabled={fixturesLoading}
              >
                <option value="">
                  {fixturesLoading ? 'Loading…' : 'Choose a failing project…'}
                </option>
                {fixtures.map((fixture) => (
                  <option key={fixture.id} value={fixture.id}>
                    {fixture.title}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div className="field" style={{ flex: 1 }}>
              <label className="field__label" htmlFor="new-run-url">
                GitHub Actions run URL
              </label>
              <input
                id="new-run-url"
                className="input input--mono"
                type="url"
                placeholder="https://github.com/owner/repo/actions/runs/12345"
                aria-invalid={urlProblem ? 'true' : undefined}
                aria-describedby={urlProblem ? 'new-run-url-error' : undefined}
                value={runUrl}
                onChange={(event) => setRunUrl(event.target.value)}
              />
              {urlProblem ? (
                <p id="new-run-url-error" className="field__error">
                  {urlProblem}
                </p>
              ) : null}
            </div>
          )}

          <button
            type="submit"
            className="btn btn--primary"
            disabled={!canSubmit || createRun.isPending}
          >
            {createRun.isPending ? 'Starting…' : 'Start investigation'}
          </button>
        </div>

        {executionConsent}

        {source === 'fixture' && fixturesError ? (
          <p className="field__error" role="alert">
            {errorMessage(fixturesError, 'Could not load the fixtures.')}
          </p>
        ) : null}

        {createRun.isError ? (
          <p className="field__error" role="alert">
            {errorMessage(createRun.error)}
          </p>
        ) : null}
      </form>
    </div>
  );
}

export default function Dashboard() {
  const [notice, setNotice] = useState(null);
  const [openedRepository, setOpenedRepository] = useState(null);
  const [openCount, setOpenCount] = useState(0);
  const system = useQuery({ queryKey: ['system'], queryFn: () => api.get('/system') });

  const runsQuery = useQuery({
    queryKey: ['runs'],
    queryFn: () => api.get('/runs'),
    refetchInterval: (query) => {
      const list = query.state.data?.runs ?? [];
      return list.some((run) => !TERMINAL_RUN_STATES.includes(run.state)) ? 4000 : false;
    },
  });

  const repositoriesQuery = useQuery({
    queryKey: ['repositories'],
    queryFn: () => api.get('/repositories'),
  });

  const fixturesQuery = useQuery({
    queryKey: ['fixtures'],
    queryFn: () => api.get('/runs/fixtures'),
  });

  const runs = runsQuery.data?.runs ?? [];
  const totalInvestigations = runsQuery.data?.total ?? runs.length;
  const activeCount = runs.filter((run) => !TERMINAL_RUN_STATES.includes(run.state)).length;
  const verifiedCount = runs.filter(
    (run) => run.verificationStatus === 'VERIFIED' || run.patches?.[0]?.status === 'VERIFIED',
  ).length;
  const repoCount =
    repositoriesQuery.data?.total ?? repositoriesQuery.data?.repositories?.length ?? 0;

  return (
    <div className="stack">
      <header className="page-header">
        <div className="page-header__text">
          <h1>Investigations</h1>
          <p className="page-header__subtitle">
            Each run is analysed against the log the CI provider produced. The backend decides
            whether a claim is evidence-backed.
          </p>
        </div>
      </header>

      <section className="kpi-grid" aria-label="Summary">
        <div className="kpi-card">
          <span className="kpi-card__label">Total investigations</span>
          <span className="kpi-card__value">{runsQuery.isLoading ? '—' : totalInvestigations}</span>
          <span className="kpi-card__meta">Scoped to your account</span>
        </div>
        <div className={`kpi-card${activeCount > 0 ? ' kpi-card--accent' : ''}`}>
          <span className="kpi-card__label">Active</span>
          <span className="kpi-card__value">{runsQuery.isLoading ? '—' : activeCount}</span>
          <span className="kpi-card__meta">
            {activeCount > 0 ? 'Auto-refreshing every 4s' : 'All runs settled'}
          </span>
        </div>
        <div className={`kpi-card${verifiedCount > 0 ? ' kpi-card--success' : ''}`}>
          <span className="kpi-card__label">Verified patches</span>
          <span className="kpi-card__value">{runsQuery.isLoading ? '—' : verifiedCount}</span>
          <span className="kpi-card__meta">Failed, then passed in sandbox</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-card__label">Repositories</span>
          <span className="kpi-card__value">{repositoriesQuery.isLoading ? '—' : repoCount}</span>
          <span className="kpi-card__meta">Imported for quick reopen</span>
        </div>
      </section>

      {notice ? (
        <div className="banner banner--info" role="status">
          <div className="banner__body row row--between" style={{ flex: 1 }}>
            <span>
              Started investigation {notice.id ? <span className="mono">{notice.id}</span> : null}.{' '}
              {notice.id ? <Link to={`/runs/${notice.id}`}>View investigation →</Link> : null}
            </span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notice"
            >
              Dismiss
            </button>
          </div>
        </div>
      ) : null}

      <section className="card">
        <div className="card__header">
          <h2 className="card__title">Start a new investigation</h2>
        </div>
        <div className="card__body">
          <NewInvestigation
            key={openCount}
            fixtures={fixturesQuery.data?.fixtures ?? []}
            fixturesLoading={fixturesQuery.isLoading}
            fixturesError={fixturesQuery.error}
            repository={openedRepository}
            githubOrigins={system.data?.github?.webUrls}
            onCreated={(run) => setNotice({ id: run?.id ?? '' })}
          />
        </div>
      </section>

      <section className="card">
        <div className="card__header">
          <h2 className="card__title">Your repositories</h2>
        </div>
        <div className="card__body card__body--flush">
          <RepositoryList onReopen={(repository) => {
            setOpenedRepository(repository);
            setOpenCount((count) => count + 1);
          }} />
        </div>
      </section>

      <section className="card">
        <div className="card__header">
          <h2 className="card__title">Your runs</h2>
          <span className="pill">{runs.length}</span>
        </div>

        {runsQuery.isLoading ? (
          <div className="card__body">
            <Spinner label="Loading runs" />
          </div>
        ) : runsQuery.isError ? (
          <div className="card__body">
            <div className="banner banner--danger" role="alert">
              <div className="banner__body row row--between" style={{ flex: 1 }}>
                <span>{errorMessage(runsQuery.error, 'Could not load your runs.')}</span>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => runsQuery.refetch()}
                >
                  Retry
                </button>
              </div>
            </div>
          </div>
        ) : runs.length === 0 ? (
          <div className="card__body card__body--flush">
            <EmptyState
              icon="∅"
              title="No investigations yet"
              description="Import a GitHub repository or pick a fixture above to start your first investigation."
            />
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Run</th>
                  <th scope="col">State</th>
                  <th scope="col">Failure</th>
                  <th scope="col">Updated</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => {
                  const source = displaySource(run);
                  return (
                    <tr key={run.id}>
                      <td>
                        <Link className="table__link" to={`/runs/${run.id}`}>
                          {source.primary}
                        </Link>
                        <span className="table__secondary">{source.secondary}</span>
                      </td>
                      <td>
                        <StatusBadge state={run.state} />
                      </td>
                      <td>
                        <span className="mono table__primary">
                          {run.failureSignature ?? '—'}
                        </span>
                        {run.failureCategory ? (
                          <span className="table__secondary">{run.failureCategory}</span>
                        ) : null}
                      </td>
                      <td>
                        <span className="table__secondary">
                          {formatRelative(run.updatedAt ?? run.createdAt)}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
