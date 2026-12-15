/** The title block at the top of every page. Static: no data, so it's in the prerendered shell. */
export function PageHead({ title, summary, children }: { title: string; summary?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {summary && <p className="summary">{summary}</p>}
      </div>
      {children}
    </header>
  );
}

export function Section({ title, link, children }: { title: string; link?: { href: string; label: string }; children: React.ReactNode }) {
  return (
    <section className="section">
      <div className="section-title">
        <h2>{title}</h2>
        {link && <a href={link.href}>{link.label}</a>}
      </div>
      {children}
    </section>
  );
}
