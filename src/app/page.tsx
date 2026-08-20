export default function HomePage() {
  return (
    <main className="health-page">
      <p className="eyebrow">Sprint 0 · Local Platform</p>
      <h1>Inventory platform is ready to build.</h1>
      <p className="lede">
        This intentionally minimal screen proves the Next.js presentation adapter boots. Product
        modules are scaffolded but not implemented in Sprint 0.
      </p>
      <a className="health-link" href="/api/health">
        Check application health <span aria-hidden="true">→</span>
      </a>
    </main>
  );
}
