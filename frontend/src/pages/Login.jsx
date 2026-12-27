// Sign in.
//
// The form shows the server's message verbatim. The backend deliberately does
// not distinguish "no such account" from "wrong password", and the UI must not
// either - if it did, the form would become an account-enumeration oracle.
import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { useAuth } from '../auth/AuthContext.jsx';
import AuthShowcase from '../components/AuthShowcase.jsx';
import { errorMessage } from '../utils/format.js';

export default function Login() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login({ email, password });
      navigate(location.state?.from ?? '/', { replace: true });
    } catch (caught) {
      setError(errorMessage(caught, 'Could not sign in.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main id="main-content" className="auth-shell">
      <AuthShowcase eyebrow="Welcome back" />

      <section className="auth-form-pane" aria-label="Sign in form">
        <div className="auth-card">
          <div className="auth-card__brand" aria-hidden="true">
            <span className="topbar__mark">SS</span>
            <span>StackScope</span>
          </div>

          <h1 className="auth-card__title">Sign in</h1>
          <p className="auth-card__subtitle">
            Your investigations are private to your account.
          </p>

          {error ? (
            <div className="banner banner--danger" role="alert" style={{ marginBottom: 'var(--space-4)' }}>
              <div className="banner__body">{error}</div>
            </div>
          ) : null}

          <form className="stack" onSubmit={submit}>
            <div className="field">
              <label className="field__label" htmlFor="login-email">
                Email
              </label>
              <input
                id="login-email"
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
              <label className="field__label" htmlFor="login-password">
                Password
              </label>
              <div className="input-group">
                <input
                  id="login-password"
                  className="input"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete="current-password"
                  placeholder="••••••••••"
                  required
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
            </div>

            <button type="submit" className="btn btn--primary btn--block" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </form>

          <p className="auth-card__footer">
            No account yet? <Link to="/register">Create one</Link>
          </p>
        </div>
      </section>
    </main>
  );
}
