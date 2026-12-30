import { join, type Label, savable, UNLABELLED } from '../autonomy/label';
import { momentSaid } from '../keeper/earlier';
import { getDb } from '../store/db';
import type { ToolContext, ToolDef, ToolResult } from '../tools/registry';
import { traitsOf } from '../tools/traits';
import { headText } from '../util/text';

/**
 * What a job's run looked up, kept for the next try when this one is cut off (docs/superpowers/specs/
 * 2026-12-27-assistant/01-core.md, 9.6). beforeOf (src/keeper/earlier.ts) reads it, and the keeper deletes it when the
 * job ends.
 */

const LONGEST_FIND = 8000;
const MOST_FINDS = 20;

const ADD = `INSERT INTO finds (job, heading, text, label, made)
SELECT :job, :heading, :text, :label, :now WHERE (SELECT count(*) FROM finds WHERE job = :job) < ${MOST_FINDS}`;

/**
 * Keeps one. The arguments are the model's words, and it may have read a stranger's: they stand in the text and never
 * in the heading, which the next try takes for quail's own, and what the session had read by then is in the label.
 */
function keep(job: number, tool: ToolDef, args: object, found: { output: string; label: Label }, now = Date.now()) {
  getDb()
    .prepare(ADD)
    .run({
      ...{ job, now },
      heading: `What ${tool.name} found for an earlier try, ${momentSaid(now)}`,
      text: headText(`${JSON.stringify(args)}\n${found.output}`, LONGEST_FIND),
      label: JSON.stringify(savable(found.label)),
    });
}

/** `tool`, whose look-ups are kept for `job` as they come. What acts is in `effects`, and a failed one found nothing. */
export function keepingFinds(tool: ToolDef, job: number): ToolDef {
  const run = async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult | string> => {
    const answer = await tool.run(args as never, ctx);
    const result = typeof answer === 'string' ? { output: answer } : answer;
    if (traitsOf(tool).readsOnly?.(args) !== true || ('isError' in result && result.isError)) return answer;
    const brought = ('brings' in result ? result.brings : undefined) ?? tool.brings?.(args as never) ?? UNLABELLED;
    keep(job, tool, args, { output: result.output, label: join(ctx.hasRead ?? UNLABELLED, brought) });
    return answer;
  };
  return { ...tool, run: run as ToolDef['run'] };
}
