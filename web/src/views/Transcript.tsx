import { type ReactNode, useState } from 'react';
import type { Block } from '../../../src/interaction/blocks';
import { Markdown } from '../markdown';

type ToolBlock = Extract<Block, { kind: 'tool' }>;
type ApprovalBlock = Extract<Block, { kind: 'approval' }>;

/** An approval answer as the protocol takes it: a verb, or a note for the model instead. */
export type Answer = 'yes' | 'always' | 'project' | 'no' | { feedback: string };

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
            <BlockView block={g} onAnswer={onAnswer} />
          </li>
        ),
      )}
    </ol>
  );
}

function BlockView({ block, onAnswer }: { block: Block; onAnswer: (id: string, a: Answer) => void }): ReactNode {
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
      return <Approval block={block} onAnswer={onAnswer} />;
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

const CHOICE_TEXT: Record<string, string> = {
  yes: 'Allow once',
  always: 'Always allow',
  project: 'Allow in this project',
  no: 'Deny',
};

const ANSWER_TEXT: Record<string, string> = {
  yes: 'Allowed',
  always: 'Always allowed',
  project: 'Allowed in this project',
  no: 'Denied',
};

/**
 * An approval the agent is waiting on. Only the answers the engine offered are shown; once answered (here, in another
 * tab or on the Mac) the buttons give way to the answer.
 */
function Approval({ block, onAnswer }: { block: ApprovalBlock; onAnswer: (id: string, a: Answer) => void }) {
  const [note, setNote] = useState('');
  const answered = block.answer !== undefined;
  return (
    <section className={`approval risk-${block.risk}`} aria-label={`Approve ${block.tool}`}>
      <p className="approval-what">
        <span className="tool-name">{block.tool}</span> {block.label}
      </p>
      {block.preview && <pre className="code approval-preview">{block.preview}</pre>}
      {answered ? (
        <p className="approval-answer">{ANSWER_TEXT[block.answer ?? ''] ?? 'Answered'}</p>
      ) : (
        <div className="approval-choices">
          {block.choices
            .filter((c) => c in CHOICE_TEXT)
            .map((c) => (
              <button
                key={c}
                type="button"
                className={c === 'no' ? 'deny' : c === 'yes' ? 'primary' : undefined}
                onClick={() => onAnswer(block.decisionId, c as Answer)}
              >
                {CHOICE_TEXT[c]}
              </button>
            ))}
          {block.choices.includes('feedback') && (
            <form
              className="approval-note"
              onSubmit={(e) => {
                e.preventDefault();
                if (note.trim()) onAnswer(block.decisionId, { feedback: note.trim() });
              }}
            >
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Or tell it what to do instead"
                aria-label="Tell it what to do instead"
              />
            </form>
          )}
        </div>
      )}
    </section>
  );
}
