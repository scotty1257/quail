import { ChatMessage, ChatMessageBubble, ChatSystemMessage } from '@astryxdesign/core/Chat';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import type { ReactNode } from 'react';
import { FRAME_MS } from '../../../src/art/motion';
import type { Block } from '../../../src/interaction/blocks';
import { Markdown } from '../markdown';
import { FlowSpinner } from '../pixel/FlowSpinner';
import { useFrame } from '../pixel/frame';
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
  answerActions,
}: {
  blocks: Block[];
  onAnswer: (decisionId: string, answer: Answer) => void;
  lastOutput?: LastOutput;
  /** What a finished answer offers under its text (the Share menu), given the answer's Markdown. */
  answerActions?: (markdown: string) => ReactNode;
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
            <BlockView block={g} onAnswer={onAnswer} focused={g.id === waiting} answerActions={answerActions} />
          </li>
        ),
      )}
    </ol>
  );
}

/**
 * Whether an answer has its actions yet: only once it has finished and has words, so a half-written one is never
 * shared.
 */
export function hasActions(block: { streaming: boolean; text: string }): boolean {
  return !block.streaming && block.text.trim() !== '';
}

const STEP_WORDS = { done: 'Done', in_progress: 'In progress', pending: 'To do' } as const;

/**
 * In progress is a pulsing neutral dot, not the accent: the plan stays grey beside the twilight of the live rows, and
 * the step's text colour marks it too.
 */
const STEP_DOT = { done: 'success', in_progress: 'neutral', pending: 'neutral' } as const;

/**
 * A streaming thought's title, as the terminal draws it: the twinkling star and "Thinking…" with a bright band
 * sweeping across it. Split out so only a live thought listens to the page clock; a finished one is plain "Thought".
 */
function LiveThinking(): ReactNode {
  const frame = useFrame(FRAME_MS);
  return (
    <>
      <Twinkle frame={frame} /> <Shimmer text="Thinking…" frame={frame} />
    </>
  );
}

function BlockView({
  block,
  onAnswer,
  focused,
  answerActions,
}: {
  block: Block;
  onAnswer: (id: string, a: Answer) => void;
  focused: boolean;
  answerActions?: (markdown: string) => ReactNode;
}): ReactNode {
  switch (block.kind) {
    case 'user':
      return (
        <ChatMessage sender="user">
          <ChatMessageBubble className="user-bubble">{block.text}</ChatMessageBubble>
        </ChatMessage>
      );
    case 'assistant':
      return (
        <ChatMessage sender="assistant">
          <div className={block.streaming ? 'assistant streaming' : 'assistant'}>
            <Markdown text={block.text} />
          </div>
          {answerActions && hasActions(block) && <div className="message-actions">{answerActions(block.text)}</div>}
        </ChatMessage>
      );
    case 'thinking':
      // Keyed on streaming so the row opens while it streams and folds once, when the thought is done.
      return (
        <Collapsible
          key={String(block.streaming)}
          className="thinking"
          chevronPosition="start"
          defaultIsOpen={block.streaming}
          trigger={<span className="thinking-title">{block.streaming ? <LiveThinking /> : 'Thought'}</span>}
        >
          <p className="thinking-text">{block.text}</p>
        </Collapsible>
      );
    case 'plan':
      return (
        <ul className="plan" aria-label="Plan">
          {block.steps.map((step, i) => (
            <li key={i} className={`step step-${step.status}`}>
              <span aria-hidden="true">
                <StatusDot
                  variant={STEP_DOT[step.status]}
                  label={STEP_WORDS[step.status]}
                  isPulsing={step.status === 'in_progress'}
                />
              </span>
              <span className="sr-only">{STEP_WORDS[step.status]}: </span>
              {step.text}
            </li>
          ))}
        </ul>
      );
    case 'notice':
      return <ChatSystemMessage>{block.text}</ChatSystemMessage>;
    case 'compaction':
      return (
        <ChatSystemMessage>
          {block.state === 'running'
            ? 'Making room: summarising the earlier conversation…'
            : `Summarised the earlier conversation${block.before ? ` (${block.before.toLocaleString('en')} tokens)` : ''}.`}
        </ChatSystemMessage>
      );
    case 'escalation':
      return (
        <ChatSystemMessage>
          Switched from {block.from} to {block.to}: {block.reason}.
        </ChatSystemMessage>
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

/**
 * The status mark of a tool row, each with its word: while it runs, the terminal's braille spinner flowing through
 * the twilight; after, a green or red dot.
 */
function ToolStatus({ state, frame }: { state: ToolBlock['state']; frame: number }): ReactNode {
  const mark =
    state === 'running' ? (
      <FlowSpinner frame={frame} label="Running" />
    ) : state === 'error' ? (
      <StatusDot variant="error" label="Failed" />
    ) : (
      <StatusDot variant="success" label="Done" />
    );
  return <span className="tool-status">{mark}</span>;
}

/**
 * One tool call. A row with something more to show is a Collapsible whose trigger holds the cells; one without is
 * a plain row with the same cells and an empty slot the width of the chevron, so both line up. While it runs, its
 * name shimmers as the terminal's does; only a running row listens to the page clock.
 */
function ToolLine({ block, output }: { block: ToolBlock; output?: LastOutput }): ReactNode {
  const running = block.state === 'running';
  const frame = useFrame(FRAME_MS, running);
  const time = block.ms === undefined ? '' : block.ms < 1000 ? `${block.ms} ms` : `${(block.ms / 1000).toFixed(1)} s`;
  const detail = running ? (block.progress ?? 'running') : block.summary;
  const more = toolHasMore(block, detail, output);
  const cells = (
    <>
      <ToolStatus state={block.state} frame={frame} />
      <span className="tool-cell tool-name">{running ? <Shimmer text={block.name} frame={frame} /> : block.name}</span>
      <span className="tool-cell tool-label">{block.label}</span>
      <span className="tool-cell tool-detail">{detail}</span>
      {time && <span className="tool-cell tool-time">{time}</span>}
    </>
  );
  if (!more) {
    return (
      <div className={`tool tool-${block.state}`} data-kind="tool">
        <div className="tool-row">
          <span className="tool-chevron-slot" aria-hidden="true" />
          {cells}
        </div>
      </div>
    );
  }
  return (
    <div className={`tool tool-${block.state}`} data-kind="tool">
      <Collapsible chevronPosition="start" defaultIsOpen={false} trigger={<span className="tool-row">{cells}</span>}>
        <pre className="tool-more">{toolMore(block, detail, output)}</pre>
      </Collapsible>
    </div>
  );
}
