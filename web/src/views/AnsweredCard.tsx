import { Collapsible } from '@astryxdesign/core/Collapsible';
import type { ReactNode } from 'react';
import type { Block } from '../../../src/interaction/blocks';
import {
  answeredAsk,
  answeredMark,
  answeredText,
  approvalPreview,
  approvalQuestion,
  askedBy,
  reasonSentence,
} from '../approval';
import { InOrder, tooltipInOrder } from '../inorder';
import { Preview } from './ApprovalCard';
import { folderName } from './page';

/**
 * An approval or a question once it is answered: one line of what was asked and the answer ("✓ Edit src/store.js ·
 * Allowed"). The steps beside it already show the diff or the command, so the card opens to them rather than
 * repeating them. The owner's own words (a note on a decline, an answer to a question) stay in view under the line.
 */
export function AnsweredCard({
  block,
  folder,
}: {
  block: Extract<Block, { kind: 'approval' }>;
  /** The conversation's working folder, which the opened card names when a command ran there. */
  folder?: string;
}): ReactNode {
  const mark = answeredMark(block);
  const asked = answeredAsk(block);
  // The arguments are for the decision only, as in the terminal: they may hold what should not stay in a transcript.
  // So is what an act would have done: the row of what came of it says what was done.
  const preview = block.question ? undefined : approvalPreview({ ...block, args: undefined, shown: undefined });
  return (
    <div className="answered" data-answered={block.answer}>
      <Collapsible
        chevronPosition="end"
        defaultIsOpen={false}
        trigger={
          <span className="answered-line">
            <span className="sr-only">{block.question ? 'Question: ' : 'Approval: '}</span>
            {mark && <span aria-hidden="true">{mark}</span>}
            {asked && (
              <span className="answered-ask" title={block.question ? asked : tooltipInOrder(asked)}>
                {block.question ? asked : <InOrder text={asked} />}
              </span>
            )}
            <span className="answered-answer">{asked ? ` · ${answeredText(block)}` : answeredText(block)}</span>
          </span>
        }
      >
        <div className="answered-card">
          <p>
            {block.question ? (
              block.question.text
            ) : (
              <InOrder text={approvalQuestion(block, folder && folderName(folder))} />
            )}
          </p>
          {block.agent && <p>{askedBy(block)}</p>}
          {preview && <Preview {...preview} />}
          {block.reason && (
            <p>
              <InOrder text={reasonSentence(block.reason, false)} />
            </p>
          )}
        </div>
      </Collapsible>
      {block.note && <p className="answered-note">{block.note}</p>}
    </div>
  );
}
