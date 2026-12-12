import type { ReactNode } from 'react';
import type { Block } from '../../../src/interaction/blocks';
import { Markdown } from '../markdown';
import { type Answer, ApprovalCard } from './ApprovalCard';

type ToolBlock = Extract<Block, { kind: 'tool' }>;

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
}: {
  blocks: Block[];
  onAnswer: (decisionId: string, answer: Answer) => void;
}): ReactNode {
  const waiting = blocks.findLast((b) => b.kind === 'approval' && b.answer === undefined)?.id;
  return (
    <ol className="transcript">
      {groupBlocks(blocks).map((g) =>
        Array.isArray(g) ? (
          <li key={g[0].id} className="tools">
            {g.map((b) => (
              <ToolLine key={b.id} block={b} />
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
          <summary>{block.streaming ? 'Thinking' : 'Thought'}</summary>
          <p>{block.text}</p>
        </details>
      );
    case 'plan':
      return (
        <ul className="plan" aria-label="Plan">
          {block.steps.map((step, i) => (
            <li key={i} className={`step step-${step.status}`}>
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

function ToolLine({ block }: { block: ToolBlock }): ReactNode {
  const time = block.ms === undefined ? '' : block.ms < 1000 ? `${block.ms} ms` : `${(block.ms / 1000).toFixed(1)} s`;
  return (
    <div className={`tool tool-${block.state}`} data-kind="tool">
      <span className="tool-name">{block.name}</span>
      <span className="tool-label">{block.label}</span>
      <span className="tool-detail">{block.state === 'running' ? (block.progress ?? 'running') : block.summary}</span>
      {time && <span className="tool-time">{time}</span>}
    </div>
  );
}
