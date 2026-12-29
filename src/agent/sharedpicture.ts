import { basename } from 'node:path';
import type { Config } from '../config';
import { listedAsSeeing } from '../llm/openrouter';
import { remoteModel } from '../llm/providers';
import { realRoot, realTarget, resolvePath, within } from '../pathutil';
import { sandboxRootProblem } from '../sandbox';
import { isEnvFile, secretsIn } from '../tools/sensitive';
import { TOOL_IMAGE_DIR } from '../tools/toolimages';
import { traitsByName, traitsOf } from '../tools/traits';
import type { FilePlace } from '../util/plainfile';
import { callTaint, type TaintContext } from './egress';
import type { StoredMessage } from './request';

/*
 * `[share] toolPictures`: which pictures a tool took may go to a hosted model. Two things have to hold. The picture was
 * taken by one of quail's own tools that may share, of nothing secret, while the setting was on: noted once, as it is
 * taken (StoredMessage.shareable). And the setting is on, for a model known to take pictures, when a request is built.
 */

/** Whether tools' pictures may go to one hosted model. */
export interface PictureSharing {
  /** The owner's setting. */
  on: boolean;
  /** Whether quail knows that the model takes pictures. */
  takes: boolean;
}

/** The owner's setting as it is now. Anything but a plain true is no. */
export const sharesToolPictures = (config: Config): boolean => (config.share?.toolPictures as unknown) === true;

export const pictureSharing = (config: Config, model: string): PictureSharing => ({
  on: sharesToolPictures(config),
  takes: listedAsSeeing(remoteModel(model)),
});

/** Whether pictures may go to that model at all. */
export const sharesWith = (sharing: PictureSharing | undefined): boolean => !!sharing?.on && sharing.takes;

/** What isShareable goes by besides the call, for the tools that take their picture of a file. */
export interface PictureSource {
  /** The file as it was opened, for the picture that was taken of it; undefined when quail can't tell which it was. */
  file?: FilePlace;
  /** Whether a command in the conversation took a picture of the screen (EgressPolicy.tookScreen). */
  tookScreen: boolean;
}

/** Whether a real path is that of a picture which an MCP server or another tool left in a project (saveToolImage). */
const leftByATool = (real: string | undefined): boolean =>
  real === undefined || real.toLowerCase().includes(`/${TOOL_IMAGE_DIR}/`);

/**
 * Whether an opened file is an ordinary one of the project at `cwd`, and in no other place too. It goes by the real path
 * the file had when it was opened, which isn't followed again, and makes no exceptions. The egress guard does: it holds
 * nothing against a call that reads what `node_modules` links to, which can be any file, or a file in a temp folder.
 */
function isProjectFile({ real, links }: FilePlace, cwd: string): boolean {
  if (links !== 1 || !within(realRoot(cwd), real)) return false;
  return !leftByATool(real) && !isEnvFile(basename(real)) && !secretsIn('/', cwd)(real);
}

/**
 * Whether the picture this call takes may ever go to a hosted model, by the tool that runs (`c.tool`) and what it looks
 * at. The tool's traits say so, which an MCP tool with the name of a built-in one doesn't have. A call that the egress
 * guard would hold against the conversation keeps its picture here.
 *
 * A picture of a file goes only when the file is the project's own (isProjectFile). In a chat without a project no file
 * goes: it runs in the home folder, where being inside the folder says nothing. Once a command took a picture of the
 * screen, which is an ordinary file from then on, no picture of a file goes for the rest of the conversation.
 *
 * What else the conversation did doesn't count, so a picture that is in the project is the project's own however it got
 * there: a copy that a command made of one from elsewhere, or of one from an MCP server (`cp .quail/images/a.png b.png`),
 * and one that an MCP server's tool saved elsewhere in the project itself. A hosted model can read any ordinary text
 * file outside the project anyway, and following every copy costs more than it keeps. The same goes for a picture of
 * the screen that quail doesn't see being taken: by another program (`ffmpeg`), by a script, or in an earlier
 * conversation.
 *
 * Not judged here: a web page where the owner may be signed in (ToolRunner, by ToolResult.signedInSites).
 */
export function isShareable(
  name: string,
  args: Record<string, unknown>,
  c: TaintContext,
  { file, tookScreen }: PictureSource,
): boolean {
  const { sharesPictures, underReadRules: readsFile } = traitsOf(c.tool);
  if (!sharesPictures || callTaint(name, args, c) !== undefined) return false;
  if (readsFile) return !tookScreen && !sandboxRootProblem(c.cwd) && !!file && isProjectFile(file, c.cwd);
  return typeof args.path !== 'string' || !leftByATool(realTarget(resolvePath(c.cwd, args.path)));
}

/** Whether a stored message's pictures were noted as shareable. A saved one is read strictly: any doubt keeps them here. */
export const wasShareable = (m: StoredMessage): boolean =>
  m.role === 'tool' &&
  m.shareable === true &&
  typeof m.takenBy === 'string' &&
  traitsByName(m.takenBy).sharesPictures === true;
