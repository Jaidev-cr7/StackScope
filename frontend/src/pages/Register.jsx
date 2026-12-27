// Create an account.
//
// The password rules are the backend's rules. The UI repeats them so a user
// is not told "invalid input" after the fact, but the backend is what
// decides - a client-side rule is a convenience, never a control.
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { useAuth } from '../auth/AuthContext.jsx';
import AuthShowcase from '../components/AuthShowcase.jsx';
import { errorMessage } from '../utils/format.js';

const MIN_PASSWORD_LENGTH = 10;

export default function Register() {
  const { register } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [inviteCode, setInviteCode] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const tooShort = password.length > 0 && password.length < MIN_PASSWORD_LENGTH;

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const trimmedInvite = inviteCode.trim();
      await register({ email, password, ...(trimmedInvite ? { inviteCode: trimmedInvite } : {}) });
      navigate('/', { replace: true });
    } catch (caught) {
      setError(errorMessage(caught, 'Could not create the account.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main id="main-content" className="auth-shell">
      <AuthShowcase eyebrow="Get started" />

      <section className="auth-form-pane" aria-label="Create account form">
        <div className="auth-card">
          <div className="auth-card__brand" aria-hidden="true">
            <span className="topbar__mark">SS</span>
            <span>StackScope</span>
          </div>

          <h1 className="auth-card__title">Create an account</h1>
          <p className="auth-card__subtitle">
            Accounts are local to this installation. Nothing is shared with anyone else.
          </p>

          {error ? (
            <div className="banner banner--danger" role="alert" style={{ marginBottom: 'var(--space-4)' }}>
              <div className="banner__body">{error}</div>
            </div>
          ) : null}

          <form className="stack" onSubmit={submit}>
            <div className="field">
              <label className="field__label" htmlFor="register-email">
                Email
              </label>
              <input
                id="register-email"
                className="input"
                type="email"
                autoComplete="email"
                placeholder="you@company.dev"
                required
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </div>

            <div className="field">
              <label className="field__label" htmlFor="register-password">
                Password
              </label>
              <div className="input-group">
                <input
                  id="register-password"
                  className="input"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="new-password"
                  placeholder="At least 10 characters"
                  required
                  minLength={MIN_PASSWORD_LENGTH}
                  aria-invalid={tooShort ? 'true' : undefined}
                  aria-describedby="register-password-help"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                />
                <button
                  type="button"
                  className="input-group__toggle"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  aria-pressed={showPassword}
                  onClick={() => setShowPassword((prev) => !prev)}
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>
              </div>
              {tooShort ? (
                <p id="register-password-help" className="field__error">
                  Use at least {MIN_PASSWORD_LENGTH} characters.
                </p>
              ) : (
                <p id="register-password-help" className="field__hint">
                  At least {MIN_PASSWORD_LENGTH} characters.
                </p>
              )}
            </div>

            <div className="field">
              <label className="field__label" htmlFor="register-invite">
                Invite code
              </label>
              <input
                id="register-invite"
                className="input input--mono"
                type="text"
                autoComplete="off"
                placeholder="Optional"
                aria-describedby="register-invite-hint"
                value={inviteCode}
                onChange={(event) => setInviteCode(event.target.value)}
              />
              <p id="register-invite-hint" className="field__hint">
                Leave blank unless this installation requires an invite code.
              </p>
            </div>

            <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
              {busy ? 'Creating…' : 'Create account'}
            </button>
          </form>

          <p className="auth-card__footer">
            Already have an account? <Link to="/login">Sign in</Link>
          </p>
        </div>
      </section>
    </main>
  );
}
