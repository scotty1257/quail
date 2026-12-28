import type { Config } from '../config';
import { listedAsSeeing } from '../llm/openrouter';
import { remoteModel } from '../llm/providers';
import { realTarget, resolvePath } from '../pathutil';
import { sandboxRootProblem } from '../sandbox';
import { TOOL_IMAGE_DIR } from '../tools/toolimages';
import { traitsByName, traitsOf } from '../tools/traits';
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

/** Whether `path` is one of the pictures that MCP servers and other tools left in a project (saveToolImage). */
function leftByATool(path: string): boolean {
  const real = realTarget(path);
  return real === undefined || real.toLowerCase().includes(`/${TOOL_IMAGE_DIR}/`);
}

/**
 * Whether the picture this call takes may ever go to a hosted model, by the tool that runs (`c.tool`) and what it looks
 * at. The tool's traits say so, which an MCP tool with the name of a built-in one doesn't have. Whatever the egress guard
 * would hold against the conversation stays here: a secret file, one outside the project, a 3D part from there. So does
 * every file in a chat without a project: it runs in the home folder, where being inside the folder says nothing.
 *
 * A web page where the owner may be signed in stays here too, but only the call's result tells of it
 * (ToolResult.signedInSites), so ToolRunner sees to that.
 */
export function isShareable(name: string, args: Record<string, unknown>, c: TaintContext): boolean {
  const { sharesPictures, underReadRules: readsFile } = traitsOf(c.tool);
  if (!sharesPictures || callTaint(name, args, c) !== undefined) return false;
  if (readsFile && sandboxRootProblem(c.cwd)) return false;
  return typeof args.path !== 'string' || !leftByATool(resolvePath(c.cwd, args.path));
}

/** Whether a stored message's pictures were noted as shareable. A saved one is read strictly: any doubt keeps them here. */
export const wasShareable = (m: StoredMessage): boolean =>
  m.role === 'tool' &&
  m.shareable === true &&
  typeof m.takenBy === 'string' &&
  traitsByName(m.takenBy).sharesPictures === true;
