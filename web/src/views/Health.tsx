import type { ReactNode } from 'react';
import { Markdown } from '../markdown';
import { LoadError, Loading, Page, type Request, useLoad } from './page';

interface ModelRow {
  model: string;
  backend: string;
  requests: number;
  reuse: number;
  decodeTps: number;
}

/** quail doctor and quail stats, for the engine this page talks to, with its version. */
export function HealthPage({ request, version }: { request: Request; version?: string }): ReactNode {
  const doctor = useLoad(async () => String((await request('doctor.run', {})).markdown ?? ''), []);
  const stats = useLoad(async () => (await request('stats.get', { days: 7 })).models as ModelRow[], []);
  return (
    <Page
      title="Health"
      actions={
        <button type="button" onClick={doctor.reload}>
          Check again
        </button>
      }
    >
      {version && <p className="muted">quail {version}</p>}
      <section className="settings-section">
        <h2>Checks</h2>
        <LoadError what="the checks" error={doctor.error} onRetry={doctor.reload} />
        {doctor.data ? <Markdown text={doctor.data} /> : !doctor.error && <Loading text="Running checks…" />}
      </section>
      <section className="settings-section">
        <h2>The last 7 days</h2>
        <LoadError what="the usage numbers" error={stats.error} onRetry={stats.reload} />
        {!stats.data && !stats.error && <Loading text="Loading usage…" />}
        {stats.data?.length ? (
          <div className="table-scroll">
            <table className="stats">
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Requests</th>
                  <th>Cache reuse</th>
                  <th>Tokens a second</th>
                </tr>
              </thead>
              <tbody>
                {stats.data.map((m) => (
                  <tr key={`${m.backend}/${m.model}`}>
                    <td>{m.model}</td>
                    <td>{m.requests}</td>
                    <td>{Math.round(m.reuse * 100)}%</td>
                    <td>{m.decodeTps.toFixed(1)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          stats.data && <p className="empty">No requests in the last 7 days.</p>
        )}
      </section>
    </Page>
  );
}
