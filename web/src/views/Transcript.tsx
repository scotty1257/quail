import type { ReactNode } from 'react';
import { FRAME_MS } from '../../../src/art/motion';
import type { Block } from '../../../src/interaction/blocks';
import { Markdown } from '../markdown';
import { useFrame } from '../pixel/frame';
import { PixelStatus } from '../pixel/PixelStatus';
import { Shimmer } from '../pixel/Shimmer';
import { Twinkle } from '../pixel/Twinkle';
import { type Answer, ApprovalCard } from './ApprovalCard';

type ToolBlock = Extract<Block, { kind: 'tool' }>;

/** The newest tool result in full, as the store keeps it. The last tool row it belongs to can expand to show it. */
export interface LastOutput {
  name: string;
  label: string;
  text: string;
}

export type { Answer } from './ApprovalCard';

/**
 * The transcript's rows with each run of tool calls folded into one group, as the Mac app draws them: a turn that
 * reads six files is one card of six lines, not six cards.
 */
export function groupBlocks(blocks: Block[]): (Block | ToolBlock[])[] {
  const out: (Block | ToolBlock[])[] = [];
  for (const block of blocks) {
    const last = out.at(-1);
    if (block.kind === 'tool' && Array.isArray(last)) last.push(block);
    else out.push(block.kind === 'tool' ? [block] : block);
  }
  return out;
}

export function Transcript({
  blocks,
  onAnswer,
  lastOutput,
}: {
  blocks: Block[];
  onAnswer: (decisionId: string, answer: Answer) => void;
  lastOutput?: LastOutput;
}): ReactNode {
  const lastToolId = blocks.findLast((b) => b.kind === 'tool')?.id;
  const waiting = blocks.findLast((b) => b.kind === 'approval' && b.answer === undefined)?.id;
  return (
    <ol className="transcript">
      {groupBlocks(blocks).map((g) =>
        Array.isArray(g) ? (
          <li key={g[0].id} className="tools">
            {g.map((b) => (
              <ToolLine key={b.id} block={b} output={b.id === lastToolId ? lastOutput : undefined} />
            ))}
          </li>
        ) : (
          <li key={g.id} className={`row row-${g.kind}`} data-kind={g.kind}>
            <BlockView block={g} onAnswer={onAnswer} focused={g.id === waiting} />
          </li>
        ),
      )}
    </ol>
  );
}

const STEP_WORDS = { done: 'Done', in_progress: 'In progress', pending: 'To do' } as const;

/** The thinking row's title: a twinkling star and a shimmering word while it streams, still words once it is done. */
function ThinkingSummary({ streaming }: { streaming: boolean }): ReactNode {
  return streaming ? (
    <LiveThinking />
  ) : (
    <>
      <span className="twinkle" aria-hidden="true">
        ✻
      </span>{' '}
      Thought
    </>
  );
}

/** Split out so a finished thought never subscribes to the page clock. */
function LiveThinking(): ReactNode {
  const frame = useFrame(FRAME_MS, true);
  return (
    <>
      <Twinkle frame={frame} /> <Shimmer text="Thinking" frame={frame} />
    </>
  );
}

function BlockView({
  block,
  onAnswer,
  focused,
}: {
  block: Block;
  onAnswer: (id: string, a: Answer) => void;
  focused: boolean;
}): ReactNode {
  switch (block.kind) {
    case 'user':
      return <p className="user-text">{block.text}</p>;
    case 'assistant':
      return (
        <div className={block.streaming ? 'assistant streaming' : 'assistant'}>
          <Markdown text={block.text} />
        </div>
      );
    case 'thinking':
      return (
        <details className="thinking" open={block.streaming}>
          <summary>
            <ThinkingSummary streaming={block.streaming} />
          </summary>
          <p>{block.text}</p>
        </details>
      );
    case 'plan':
      return (
        <ul className="plan" aria-label="Plan">
          {block.steps.map((step, i) => (
            <li key={i} className={`step step-${step.status}`}>
              <span className="sr-only">{STEP_WORDS[step.status]}: </span>
              {step.text}
            </li>
          ))}
        </ul>
      );
    case 'notice':
      return <p className="notice">{block.text}</p>;
    case 'compaction':
      return (
        <p className="notice">
          {block.state === 'running'
            ? 'Making room: summarising the earlier conversation…'
            : `Summarised the earlier conversation${block.before ? ` (${block.before.toLocaleString('en')} tokens)` : ''}.`}
        </p>
      );
    case 'escalation':
      return (
        <p className="notice">
          Switched from {block.from} to {block.to}: {block.reason}.
        </p>
      );
    case 'approval':
      return <ApprovalCard block={block} onAnswer={onAnswer} autoFocus={focused} />;
    case 'tool':
      return <ToolLine block={block} />;
  }
}

/** Longest label and detail a row shows whole on a desktop; past these the line is cut and the panel has the rest. */
export const LABEL_FITS = 48;
export const DETAIL_FITS = 40;

const isMine = (block: { name: string; label: string }, output: LastOutput | undefined): output is LastOutput =>
  output !== undefined && output.name === block.name && output.label === block.label;

/**
 * Whether opening a tool row would show anything the row does not: its full output (the newest tool only), or a
 * label or detail too long for the line. A row with nothing more is drawn without a caret and does not open.
 */
export function toolHasMore(
  block: { name: string; label: string },
  detail: string | undefined,
  output: LastOutput | undefined,
): boolean {
  if (isMine(block, output) && output.text) return true;
  if (block.label.length > LABEL_FITS) return true;
  return detail !== undefined && (detail.length > DETAIL_FITS || detail.includes('\n'));
}

/** What a tool row shows when opened: the full call, what it reported, and the newest result when it is this one. */
function toolMore(block: ToolBlock, detail: string | undefined, output: LastOutput | undefined): string {
  const lines = [`${block.name} ${block.label}`];
  if (detail) lines.push(detail);
  return isMine(block, output) ? `${lines.join('\n')}\n\n${output.text}` : lines.join('\n');
}

function ToolLine({ block, output }: { block: ToolBlock; output?: LastOutput }): ReactNode {
  const running = block.state === 'running';
  const frame = useFrame(FRAME_MS, running);
  const time = block.ms === undefined ? '' : block.ms < 1000 ? `${block.ms} ms` : `${(block.ms / 1000).toFixed(1)} s`;
  const detail = running ? (block.progress ?? 'running') : block.summary;
  const more = toolHasMore(block, detail, output);
  const cells = (
    <>
      <span className="tool-caret" aria-hidden="true">
        {more ? '▸' : null}
      </span>
      <PixelStatus state={block.state} />
      <span className="tool-name">{running ? <Shimmer text={block.name} frame={frame} /> : block.name}</span>
      <span className="tool-label">{block.label}</span>
      <span className="tool-detail">{detail}</span>
      {time && <span className="tool-time">{time}</span>}
    </>
  );
  if (!more) {
    return (
      <div className={`tool tool-${block.state}`} data-kind="tool">
        <div className="tool-row">{cells}</div>
      </div>
    );
  }
  return (
    <details className={`tool tool-${block.state}`} data-kind="tool">
      <summary className="tool-row">{cells}</summary>
      <pre className="code tool-more">{toolMore(block, detail, output)}</pre>
    </details>
  );
}
