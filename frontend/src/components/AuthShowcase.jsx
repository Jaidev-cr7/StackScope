// Shared left-half showcase panel for the 50/50 split authentication screens.
export default function AuthShowcase({ eyebrow = 'CI Failure Investigation Platform' }) {
  return (
    <section className="auth-hero" aria-label="About StackScope">
      <div className="auth-hero__glow auth-hero__glow--top" aria-hidden="true" />
      <div className="auth-hero__glow auth-hero__glow--bottom" aria-hidden="true" />

      <div className="auth-hero__inner">
        <div className="auth-hero__brand">
          <span className="topbar__mark" aria-hidden="true">SS</span>
          <span className="auth-hero__brand-name">StackScope</span>
          <span className="auth-hero__badge">Verified CI Diagnostics</span>
        </div>

        <div className="auth-hero__copy">
          <p className="auth-hero__eyebrow">{eyebrow}</p>
          <h2 className="auth-hero__headline">
            Diagnose failed CI runs with machine-verified proof.
          </h2>
          <p className="auth-hero__description">
            StackScope ingests failing GitHub Actions logs and checkouts, localizes the root cause
            through a bounded tool loop, and independently proves every citation and patch before
            claiming anything is fixed.
          </p>
        </div>

        <div className="auth-hero__features">
          <div className="auth-feature">
            <span className="auth-feature__index" aria-hidden="true">01</span>
            <div>
              <h3 className="auth-feature__title">Citation-backed root cause</h3>
              <p className="auth-feature__body">
                Every cited file and line is re-read directly from the checkout so hallucinated
                claims are flagged immediately.
              </p>
            </div>
          </div>

          <div className="auth-feature">
            <span className="auth-feature__index" aria-hidden="true">02</span>
            <div>
              <h3 className="auth-feature__title">Two-run sandbox verification</h3>
              <p className="auth-feature__body">
                Patches earn VERIFIED only after the failing command reproduces on baseline and
                passes after patching inside an isolated container.
              </p>
            </div>
          </div>

          <div className="auth-feature">
            <span className="auth-feature__index" aria-hidden="true">03</span>
            <div>
              <h3 className="auth-feature__title">Tenant-isolated &amp; read-only</h3>
              <p className="auth-feature__body">
                Per-user SQL scoping, async scrypt sessions, and read-only GitHub access with zero
                unrequested write-back.
              </p>
            </div>
          </div>
        </div>

        <div className="auth-hero__meta">
          <span className="pill">GitHub Actions</span>
          <span className="pill">Enterprise Server</span>
          <span className="pill">Docker / gVisor Sandbox</span>
          <span className="pill">Live SSE Stream</span>
        </div>
      </div>
    </section>
  );
}
