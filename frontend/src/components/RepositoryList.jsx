// The repositories this account has imported.
//
// Repository Mode is persistent: a repository that has been investigated
// once is here, and can be reopened to look for another failure in it.
//
// The list is the user's own. The server scopes it by the session, so a
// repository that belongs to somebody else is not in this list at all.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from '../api/client.js';
import Spinner from './Spinner.jsx';
import EmptyState from './EmptyState.jsx';
import { errorMessage, formatRelative } from '../utils/format.js';

export default function RepositoryList({ onReopen }) {
  const queryClient = useQueryClient();

  const repositories = useQuery({
    queryKey: ['repositories'],
    queryFn: () => api.get('/repositories'),
  });

  const trust = useMutation({
    mutationFn: ({ id, trusted }) =>
      api.post(`/repositories/${encodeURIComponent(id)}/trust`, { trusted, executionPolicy: trusted ? 'allow' : 'prompt' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['repositories'] }),
  });

  if (repositories.isLoading) {
    return (
      <div className="card__body">
        <Spinner label="Loading repositories" />
      </div>
    );
  }

  if (repositories.isError) {
    return (
      <div className="card__body">
        <p className="field__error" role="alert">
          {errorMessage(repositories.error, 'Could not load your repositories.')}
        </p>
      </div>
    );
  }

  const rows = repositories.data?.repositories ?? [];

  if (rows.length === 0) {
    return (
      <EmptyState
        icon="∅"
        title="No repositories yet"
        description="Paste a GitHub link above and the repository is remembered here."
      />
    );
  }

  return (
    <div className="table-wrap">
      {trust.isError ? (
        <div className="card__body">
          <p role="alert" className="field__error">{errorMessage(trust.error)}</p>
        </div>
      ) : null}
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Repository</th>
            <th scope="col">Visibility</th>
            <th scope="col">Default branch</th>
            <th scope="col">Last used</th>
            <th scope="col">Trusted</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((repository) => (
            <tr key={repository.id}>
              <td>
                <span className="table__primary">{repository.fullName}</span>
                <span className="table__secondary mono">{repository.instanceId}</span>
              </td>
              <td>
                <span className="table__secondary">{repository.visibility ?? 'unknown'}</span>
              </td>
              <td>
                <span className="table__secondary mono">{repository.defaultBranch ?? '—'}</span>
              </td>
              <td>
                <span className="table__secondary">
                  {formatRelative(repository.lastAccessedAt ?? repository.createdAt)}
                </span>
              </td>
              <td>
                <label className="checkbox checkbox--compact">
                  <input
                    type="checkbox"
                    aria-label={`Trust ${repository.fullName}`}
                    checked={Boolean(repository.trusted)}
                    disabled={trust.isPending}
                    onChange={(event) =>
                      trust.mutate({ id: repository.id, trusted: event.target.checked })
                    }
                  />
                  <span>{repository.trusted ? 'trusted' : 'not trusted'}</span>
                </label>
              </td>
              <td>
                <button
                  type="button"
                  className="btn btn--sm"
                  aria-label={`Open ${repository.fullName}`}
                  onClick={() => onReopen?.(repository)}
                >
                  Open
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
