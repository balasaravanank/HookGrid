export function PageHeader({ title, description, children }: { title: string; description: string; children?: React.ReactNode }) {
  return (
    <header className="page-header">
      <div><h1>{title}</h1><p>{description}</p></div>
      {children}
    </header>
  );
}

export function Badge({ tone = 'neutral', children }: { tone?: 'green' | 'amber' | 'blue' | 'red' | 'neutral'; children: React.ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function Empty({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="empty"><strong>{title}</strong><p>{children}</p></div>;
}
