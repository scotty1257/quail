import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Table, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import type { ReactNode } from 'react';
import { Markdown } from '../markdown';
import { LoadError, Loading, Page, type Request, useLoad } from './page';

type ModelRow = {
  model: string;
  backend: string;
  requests: number;
  reuse: number;
  decodeTps: number;
};

const COLUMNS: TableColumn<ModelRow>[] = [
  { key: 'model', header: 'Model', renderCell: (m: ModelRow) => <span className="row-title">{m.model}</span> },
  { key: 'requests', header: 'Requests', renderCell: (m: ModelRow) => m.requests },
  { key: 'reuse', header: 'Cache reuse', renderCell: (m: ModelRow) => `${Math.round(m.reuse * 100)}%` },
  { key: 'decodeTps', header: 'Tokens a second', renderCell: (m: ModelRow) => m.decodeTps.toFixed(1) },
];

/** The last 7 days of requests, one row a model; says so plainly when there were none. */
export function HealthStats({ models }: { models: ModelRow[] }): ReactNode {
  if (!models.length) return <Text type="supporting">No requests in the last 7 days.</Text>;
  return <Table data={models} columns={COLUMNS} idKey={(m) => `${m.backend}/${m.model}`} />;
}

/** quail doctor and quail stats, for the engine this page talks to, with its version. */
export function HealthPage({ request, version }: { request: Request; version?: string }): ReactNode {
  const doctor = useLoad(async () => String((await request('doctor.run', {})).markdown ?? ''), []);
  const stats = useLoad(async () => (await request('stats.get', { days: 7 })).models as ModelRow[], []);
  return (
    <Page
      title="Health"
      width="wide"
      actions={<Button variant="secondary" label="Check again" onClick={doctor.reload} />}
    >
      {version && (
        <MetadataList>
          <MetadataListItem label="Engine">Quail {version}</MetadataListItem>
        </MetadataList>
      )}
      <div className="page-section">
        <Heading level={2}>Checks</Heading>
        <LoadError what="the checks" error={doctor.error} onRetry={doctor.reload} />
        {doctor.data ? <Markdown text={doctor.data} /> : !doctor.error && <Loading text="Running checks…" />}
      </div>
      <div className="page-section">
        <Heading level={2}>The last 7 days</Heading>
        <LoadError what="the usage numbers" error={stats.error} onRetry={stats.reload} />
        {!stats.data && !stats.error && <Loading text="Loading usage…" />}
        {stats.data && <HealthStats models={stats.data} />}
      </div>
    </Page>
  );
}
