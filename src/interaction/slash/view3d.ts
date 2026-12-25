import { ModelError } from '../../model3d/mesh';
import { describePart } from '../../model3d/part';
import { resolvePath } from '../../pathutil';
import { displayPath } from '../../tools/sensitive';
import { describeView } from '../../tools/view3d';
import { codeSpan } from '../../util/mdtext';
import { nameInOneLine } from '../../util/text';
import type { CommandContext, CommandHost, ViewerShown } from './host';

/**
 * /view3d <path> opens a part in the conversation's viewer by hand, as the tool's open does; /view3d alone says what
 * is open. The part then shows in the model's <context>, and a later view3d call on it counts as reading the file for
 * the egress guard (view3dReadTaint). In the interactive terminal, which has no page of its own, either also shows the
 * part in the terminal's viewer window in the browser (src/web/termviewer.ts); a part a deny rule covers never does.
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
      return host.say('No part is open. Type /view3d <path> to open one (STEP, IGES, STL, OBJ, PLY, 3MF or glTF).');
    if (s.viewerDenied()) return host.say(deniedPart(fileAsCode(s.cwd, scene.file.path)));
    const shown = await showWindow(host);
    return host.say(
      paragraphs(
        `${fileAsCode(s.cwd, scene.file.path)} is open.`,
        describePart(part),
        describeView(scene, part),
        ...shown,
      ),
    );
  }
  const abs = resolvePath(s.cwd, arg);
  try {
    const part = await viewer.open(abs);
    // Opened, but the scene and the mesh go to no viewer and nothing about it to the model (Session.viewerDenied).
    if (s.viewerDenied()) return host.say(deniedPart(fileAsCode(s.cwd, abs)));
    host.say(paragraphs(`Opened ${fileAsCode(s.cwd, abs)}.`, describePart(part), ...(await showWindow(host))));
  } catch (e) {
    if (!(e instanceof ModelError)) throw e;
    host.notice(nameInOneLine(e.message), 'error');
  }
}

/** A part's path as Markdown shows it, on one line and with what can't be seen in it written out. */
const fileAsCode = (cwd: string, path: string): string => codeSpan(nameInOneLine(displayPath(cwd, path)));

/** Shows the front end's own viewer window, if it has one: the line that says where, or none. */
async function showWindow(host: CommandHost): Promise<string[]> {
  if (!host.showViewer) return [];
  try {
    return [shownLine(await host.showViewer())];
  } catch (e) {
    return [`The 3D viewer couldn't start: ${(e as Error).message}`];
  }
}

/** One line for what showing the viewer did. The URL is printed only when the browser could not be opened. */
function shownLine(r: ViewerShown): string {
  if (r.kind === 'connected') return 'The 3D viewer is open in your browser.';
  if (r.kind === 'opened') return 'The 3D viewer opened in your browser.';
  return `Open the 3D viewer at ${r.url}`;
}

/** Why an open part shows nowhere: worded like the deny refusals in src/agent/approval.ts. */
const deniedPart = (shown: string) =>
  `${shown} is open, but a deny rule in your permissions covers it, so quail keeps this part from the model and the viewer. Change the rule to work on it.`;

/** Lines as Markdown paragraphs, so each fact keeps its own line in the transcript. */
const paragraphs = (...texts: string[]) => texts.join('\n').split('\n').join('\n\n');
