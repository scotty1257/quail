import { ModelError } from '../../model3d/mesh';
import { describePart } from '../../model3d/part';
import { resolvePath } from '../../pathutil';
import { displayPath } from '../../tools/sensitive';
import { describeView } from '../../tools/view3d';
import type { CommandContext } from './host';

/**
 * /view3d <path> opens a part in the conversation's viewer by hand, as the tool's open does; /view3d alone says what
 * is open. The part then shows in the model's <context>, and a later view3d call on it counts as reading the file for
 * the egress guard (view3dReadTaint).
 */
export async function cmdView3d(ctx: CommandContext) {
  const { host, arg } = ctx;
  const s = host.session();
  const viewer = s.viewer3d;
  if (!viewer) return host.notice('This conversation has no 3D viewer.', 'info');
  await viewer.settled();
  if (!arg) {
    const { part, scene } = viewer;
    if (!part || !scene)
      return host.say('No part is open. Type /view3d <path> to open one (STEP, IGES, STL, OBJ or PLY).');
    if (s.viewerDenied()) return host.say(deniedPart(displayPath(s.cwd, scene.file.path)));
    return host.say(
      paragraphs(`${displayPath(s.cwd, scene.file.path)} is open.`, describePart(part), describeView(scene, part)),
    );
  }
  const abs = resolvePath(s.cwd, arg);
  try {
    const part = await viewer.open(abs);
    // Opened, but the scene and the mesh go to no viewer and nothing about it to the model (Session.viewerDenied).
    if (s.viewerDenied()) return host.say(deniedPart(displayPath(s.cwd, abs)));
    host.say(paragraphs(`Opened ${displayPath(s.cwd, abs)}.`, describePart(part)));
  } catch (e) {
    if (!(e instanceof ModelError)) throw e;
    host.notice(e.message, 'error');
  }
}

/** Why an open part shows nowhere: worded like the deny refusals in src/agent/approval.ts. */
const deniedPart = (shown: string) =>
  `${shown} is open, but a deny rule in your permissions covers it, so quail keeps this part from the model and the viewer. Change the rule to work on it.`;

/** Lines as Markdown paragraphs, so each fact keeps its own line in the transcript. */
const paragraphs = (...texts: string[]) => texts.join('\n').split('\n').join('\n\n');
