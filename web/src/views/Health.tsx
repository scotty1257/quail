import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Table, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { type ReactNode, useRef } from 'react';
import type { ModelStatsRow as ModelRow } from '../../../src/engine/protocol/results';
import { costText } from '../../../src/interaction/turnstats';
import { Markdown } from '../markdown';
import { LoadError, Loading, Page, type Request, useLoad } from './page';

/** The share of a model's prompt tokens its cache held; many hosted providers don't say. */
const cacheReuse = (reuse: number | undefined) =>
  reuse === undefined ? 'Not reported' : `${Math.round(reuse * 100)}%`;

/** A figure of a model's replies, blank for a model that wrote none and has a cost alone, such as one that draws. */
const ofReplies = (figure: (m: ModelRow) => ReactNode) => (m: ModelRow) => (m.requests ? figure(m) : null);

const COLUMNS: TableColumn<ModelRow>[] = [
  { key: 'model', header: 'Model', renderCell: (m: ModelRow) => <span className="row-title">{m.model}</span> },
  { key: 'requests', header: 'Requests', renderCell: ofReplies((m) => m.requests) },
  { key: 'reuse', header: 'Cache reuse', renderCell: ofReplies((m) => cacheReuse(m.reuse)) },
  { key: 'decodeTps', header: 'Tokens a second', renderCell: ofReplies((m) => m.decodeTps.toFixed(1)) },
];

/** What a model cost: blank for one whose replies came without a cost, but said of one that has nothing else to show. */
const costCell = (m: ModelRow) => costText(m) || (m.requests ? '' : 'Not reported');

/** Only in the table when some model has something in it. */
const COST: TableColumn<ModelRow> = { key: 'cost', header: 'Cost', renderCell: costCell };

/** The last 7 days of requests, one row a model; says so plainly when there were none. */
export function HealthStats({ models }: { models: ModelRow[] }): ReactNode {
  if (!models.length) return <Text type="supporting">No requests in the last 7 days.</Text>;
  const columns = models.some(costCell) ? [...COLUMNS, COST] : COLUMNS;
  return <Table data={models} columns={columns} idKey={(m) => `${m.backend}/${m.model}`} />;
}

/**
 * When the checks on the page were run, on the reader's clock. With the seconds: a check often finds what the last one
 * did, so this line is the sign that Check again ran, and two presses can fall in one minute.
 */
export function lastCheckedText(at: number, locale?: string): string {
  return `Last checked at ${new Date(at).toLocaleTimeString(locale, { timeStyle: 'medium' })}.`;
}

/** quail doctor and quail stats, for the engine this page talks to, with its version. */
export function HealthPage({ request, version }: { request: Request; version?: string }): ReactNode {
  // Not the first control that loads: the checks may link to a file to download, where a second Enter must not land.
  const check = useRef<HTMLButtonElement>(null);
  const again = () => check.current;
  const doctor = useLoad(async () => {
    const { markdown } = await request('doctor.run', {});
    return { markdown, at: Date.now() };
  }, []);
  const stats = useLoad(async () => (await request('stats.get', { days: 7 })).models, []);
  return (
    <Page
      title="Health"
      width="wide"
      actions={
        <Button
          ref={check}
          variant="secondary"
          label={doctor.loading ? 'Checking…' : 'Check again'}
          isDisabled={doctor.loading}
          onClick={doctor.reload}
        />
      }
    >
      {version && (
        <MetadataList>
          <MetadataListItem label="Engine">Quail {version}</MetadataListItem>
        </MetadataList>
      )}
      <div className="page-section">
        <Heading level={2}>Checks</Heading>
        <LoadError what="the checks" error={doctor.error} onRetry={doctor.reload} next={again} />
        {!doctor.data && !doctor.error && <Loading text="Running checks…" />}
        {doctor.data && (
          <>
            <Text type="supporting" role="status">
              {lastCheckedText(doctor.data.at)}
            </Text>
            <Markdown text={doctor.data.markdown} />
          </>
        )}
      </div>
      <div className="page-section">
        <Heading level={2}>The last 7 days</Heading>
        <LoadError what="the usage numbers" error={stats.error} onRetry={stats.reload} next={again} />
        {!stats.data && !stats.error && <Loading text="Loading usage…" />}
        {stats.data && <HealthStats models={stats.data} />}
      </div>
    </Page>
  );
}
