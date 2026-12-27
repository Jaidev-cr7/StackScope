// Repository Mode: paste a GitHub link, see what failed, pick the failure.
//
// This is the primary workflow of the product, so it is a first-class
// component rather than a field inside the fixture picker.
//
// The rule the component is built around: **the server decides what is
// true.** The link is checked here only so the user finds out sooner that
// it is malformed. Which runs exist, which of them failed, and what a run
// is called all come from the backend.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from '../api/client.js';
import { Link } from 'react-router-dom';
import { CLASSIFICATION_META, parseRepositoryUrl } from '../constants.js';
import Spinner from './Spinner.jsx';
import { errorMessage, formatDateTime } from '../utils/format.js';

function CandidateBadge({ classification }) {
  const meta = CLASSIFICATION_META[classification] ?? CLASSIFICATION_META.unknown;
  return <span className={`badge badge--${meta.tone}`}>{meta.label}</span>;
}

function CandidateRow({ candidate, onSelect, busy }) {
  const rowId = `candidate-${candidate.runId}-${candidate.jobId ?? 'run'}`;
  return (
    <tr>
      <td id={rowId}>
        <span className="table__primary">{candidate.workflowName ?? 'Workflow'}</span>
        <span className="table__secondary mono">Run {candidate.runId}{candidate.runNumber != null ? ` · #${candidate.runNumber}` : ''}</span>
        {candidate.jobId && <span className="table__secondary">Job {candidate.jobName ?? candidate.jobId}</span>}
      </td>
      <td>
        <CandidateBadge classification={candidate.classification} />
        <span className="table__secondary">
          {candidate.jobId ? 'Run ' : ''}{candidate.status ?? 'Unknown status'} · {candidate.conclusion ?? 'No conclusion'}
        </span>
        {candidate.jobId && (
          <span className="table__secondary">Job {candidate.jobStatus ?? 'unknown'} · {candidate.jobConclusion ?? 'No conclusion'}</span>
        )}
      </td>
      <td>
        <span className="table__primary mono">{candidate.branch ?? '—'}</span>
        {candidate.headSha ? (
          <span className="table__secondary mono">{candidate.headSha}</span>
        ) : null}
      </td>
      <td>
        <span className="table__secondary">{candidate.event ?? '—'}</span>
        {candidate.pullRequestNumber != null ? (
          <span className="table__secondary">PR #{candidate.pullRequestNumber}</span>
        ) : null}
      </td>
      <td>
        <span className="table__secondary">{formatDateTime(candidate.createdAt)}</span>
      </td>
      <td>
        {candidate.relevant ? (
          <button
            type="button"
            className="btn btn--sm"
            aria-describedby={rowId}
            disabled={busy}
            onClick={() => onSelect(candidate)}
          >
            Investigate
          </button>
        ) : (
          <span className="table__secondary">—</span>
        )}
      </td>
    </tr>
  );
}

export default function RepositoryResolver({ onCreated, repository, githubOrigins = [] }) {
  const queryClient = useQueryClient();
  const [link, setLink] = useState(repository?.htmlUrl ?? '');
  const [allowExecution, setAllowExecution] = useState(false);
  const [page, setPage] = useState(1);
  const repositoryPath = repository ? `/repositories/${encodeURIComponent(repository.id)}` : null;
  const saved = useQuery({
    queryKey: ['repository', repository?.id],
    queryFn: () => api.get(repositoryPath),
    enabled: Boolean(repositoryPath),
  });
  const savedRuns = useQuery({
    queryKey: ['repository-runs', repository?.id],
    queryFn: () => api.get(`${repositoryPath}/runs`),
    enabled: Boolean(repositoryPath && link === repository?.htmlUrl),
  });

  const localProblem = link.trim() && !parseRepositoryUrl(link, githubOrigins)
    ? 'That does not look like a GitHub repository, run, pull request, commit, branch or file link.'
    : null;

  const resolve = useMutation({
    mutationFn: ({ url, page }) => api.post('/repositories/resolve', { url, ...(page > 1 && { page }) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['repositories'] }),
  });
  const start = useMutation({
    mutationFn: ({ url, runId, page }) =>
      api.post('/runs', { repositoryUrl: url, runId, allowExecution, ...(page > 1 && { page }) }),
    onSuccess: (data) => {
      resolve.reset();
      setLink('');
      setPage(1);
      setAllowExecution(false);
      queryClient.invalidateQueries({ queryKey: ['runs'] });
      queryClient.invalidateQueries({ queryKey: ['repositories'] });
      queryClient.invalidateQueries({ queryKey: ['repository', repository?.id] });
      onCreated?.(data?.run);
    },
  });

  const resolution = resolve.isSuccess && resolve.variables.url === link.trim()
    ? resolve.data
    : !resolve.isPending && !resolve.isError && link === repository?.htmlUrl
      ? savedRuns.data
      : null;
  const submit = (event) => {
    event.preventDefault();
    const url = link.trim();
    if (!url || localProblem || resolve.isPending || start.isPending) return;
    setPage(1);
    setAllowExecution(false);
    resolve.mutate({ url, page: 1 });
  };

  const candidates = resolution?.candidates ?? [];
  const imports = saved.data?.repository?.imports ?? [];

  return (
    <div className="stack">
      <form className="stack" onSubmit={submit}>
        <div className="row">
          <div className="field" style={{ flex: 1 }}>
            <label className="field__label" htmlFor="repository-link">
              GitHub repository link
            </label>
            <input
              id="repository-link"
              className="input input--mono"
              type="text"
              placeholder="https://github.com/owner/repo"
              aria-invalid={localProblem ? 'true' : undefined}
              aria-describedby={localProblem ? 'repository-link-error repository-link-hint' : 'repository-link-hint'}
              value={link}
              disabled={resolve.isPending || start.isPending}
              onChange={(event) => {
                setLink(event.target.value);
                setAllowExecution(false);
                setPage(1);
                resolve.reset();
                start.reset();
              }}
            />
            {localProblem ? (
              <p id="repository-link-error" className="field__error">
                {localProblem}
              </p>
            ) : null}
            <p id="repository-link-hint" className="field__hint">
              A repository, a workflow run, a job, a pull request, a commit, a branch or a file.
            </p>
          </div>

          <button
            type="submit"
            className="btn btn--primary"
            disabled={!link.trim() || Boolean(localProblem) || resolve.isPending || start.isPending}
          >
            {resolve.isPending ? 'Looking…' : 'Find failures'}
          </button>
        </div>
      </form>

      {repository && link === repository.htmlUrl && savedRuns.isLoading && !resolve.isSuccess ? (
        <Spinner label="Loading recent runs" inline />
      ) : null}

      {repository && link === repository.htmlUrl && savedRuns.isError && !resolve.isSuccess ? (
        <p className="field__error" role="alert">{errorMessage(savedRuns.error)}</p>
      ) : null}

      {repository && imports.length > 0 ? (
        <div>
          <h3>{repository.fullName} import history</h3>
          <ul className="list">
            {imports.filter((entry) => entry.runId).map((entry) => (
              <li key={entry.id}>
                <Link to={`/runs/${entry.runId}`}>Workflow run {entry.workflowRunId}</Link>
                {' · '}{formatDateTime(entry.importedAt)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {resolve.isError ? (
        <p className="field__error" role="alert">
          {errorMessage(resolve.error, 'Could not read that link.')}
        </p>
      ) : null}

      {start.isError ? (
        <p className="field__error" role="alert">
          {errorMessage(start.error, 'Could not start the investigation.')}
        </p>
      ) : null}

      {resolution ? (
        <div className="stack">
          <div className="banner banner--info" role="status">
            <div className="banner__body">
              <strong>{resolution.repository?.fullName ?? 'Repository'}</strong>
              {resolution.resolved?.ref ? (
                <span className="mono"> · {resolution.resolved.ref}</span>
              ) : null}
              {resolution.resolved?.path ? (
                <span className="mono"> · {resolution.resolved.path}</span>
              ) : null}
              <div>{resolution.message}</div>
            </div>
          </div>

          {resolution.ambiguity ? (
            <div className="banner banner--warning" role="status">
              <div className="banner__body">
                {resolution.ambiguity.reason}
                {Array.isArray(resolution.ambiguity.candidates) &&
                resolution.ambiguity.candidates.length > 0 ? (
                  <ul className="list">
                    {resolution.ambiguity.candidates.map((entry) => (
                      <li key={`${entry.ref}:${entry.path}`} className="mono">
                        {entry.ref} → {entry.path}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </div>
          ) : null}

          {candidates.some((candidate) => candidate.relevant) ? (
            <label className="checkbox">
              <input
                type="checkbox"
                checked={allowExecution}
                disabled={start.isPending}
                onChange={(event) => setAllowExecution(event.target.checked)}
              />
              <span>Allow sandboxed tests for the selected run.</span>
            </label>
          ) : null}

          {candidates.length > 0 ? (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Workflow</th>
                    <th scope="col">Result</th>
                    <th scope="col">Branch</th>
                    <th scope="col">Event</th>
                    <th scope="col">When</th>
                    <th scope="col">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {candidates.map((candidate) => (
                    <CandidateRow
                      key={`${candidate.runId}-${candidate.jobId ?? 'run'}`}
                      candidate={candidate}
                      onSelect={(chosen) => start.mutate({ url: link.trim(), runId: chosen.runId, page })}
                      busy={start.isPending}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {(page > 1 || resolution.nextPage) && (
            <div className="row">
              {[page > 1 && page - 1, resolution.nextPage].filter(Boolean).map((target) => (
                <button
                  type="button"
                  className="btn btn--ghost"
                  key={target}
                  disabled={start.isPending || resolve.isPending}
                  onClick={() => {
                    setAllowExecution(false);
                    resolve.mutate(
                      { url: link.trim(), page: target },
                      { onSuccess: () => setPage(target) },
                    );
                  }}
                >
                  {target < page ? 'Previous runs' : 'Older runs'}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
