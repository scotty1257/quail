import { readFile, stat } from 'node:fs/promises';
import { basename, relative } from 'node:path';
import { z } from 'zod';
import { advice, signInAddressAdvice } from '../advice';
import type { Config } from '../config';
import { type Pictures, picturesOf } from '../images/pictures';
import { drawsHere } from '../images/server';
import { mayHaveArrived } from '../llm/backend';
import { type ReportedCost, requestCost } from '../llm/openrouter';
import { missingKey, type RemoteModel, remoteModel } from '../llm/providers';
import { keptBack, whyKept } from '../llm/share';
import { MONEY_NOT_SENT } from '../llm/stayshere';
import { resolvePath } from '../pathutil';
import type { RequestCost } from '../util/cost';
import { holdsSignIn, withShownAddresses } from '../util/http';
import { drawnHere } from './imagegenlocal';
import { defineTool, type ToolContext, type ToolDef, type ToolResult } from './registry';
import { secretPathReason } from './sensitive';
import { imageMime, MAX_TOOL_IMAGE_BYTES, savedPictureNote, saveToolImage } from './toolimages';
import { traitsFor } from './traits';

/** How long OpenRouter gets to make a picture: image models are slower than text ones. */
const IMAGE_TIMEOUT_MS = 120_000;

/** Options for tests: what to use in place of the real `fetch`, the one line of drawings and this computer. */
export interface ImageGenOptions {
  fetchImpl?: typeof fetch;
  pictures?: Pictures;
  platform?: NodeJS.Platform;
}

const fail = (output: string, summary: string): ToolResult => ({ output, summary, isError: true });

/** The answer in a conversation with the owner's money records, which the image model is not to hear of. */
const staysHere = (ctx: ToolContext): ToolResult | undefined =>
  ctx.holdsMoney ? fail(MONEY_NOT_SENT, 'not sent') : undefined;

/** The bytes of a `data:image/…;base64,…` URL, or undefined for anything else (a link is never fetched). */
function dataUrlBytes(url: unknown): Buffer | undefined {
  if (typeof url !== 'string') return undefined;
  const m = /^data:[^;,]*;base64,(.*)$/s.exec(url);
  return m ? Buffer.from(m[1], 'base64') : undefined;
}

/** A picture to edit, as the data URL the request carries; an error result when it can't be used. */
async function readSourceImage(cwd: string, path: string): Promise<string | ToolResult> {
  const abs = resolvePath(cwd, path);
  const info = await stat(abs).catch(() => undefined);
  if (!info?.isFile()) return fail(`Image not found: ${path}.`, 'not found');
  if (info.size > MAX_TOOL_IMAGE_BYTES) return fail(`${path} is over 20 MB, too big to send.`, 'too large');
  const data = await readFile(abs);
  const mime = imageMime(data);
  if (!mime) return fail(`${path} is not a png, jpeg, webp or gif image.`, 'not an image');
  return `data:${mime};base64,${data.toString('base64')}`;
}

/** What OpenRouter said was wrong in an error reply: its own message when the body has one. */
async function errorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const message = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message;
    if (typeof message === 'string' && message) return message;
  } catch {}
  return text.slice(0, 300) || res.statusText;
}

type Reply = {
  choices?: { message?: { content?: unknown; images?: { image_url?: { url?: unknown } }[] } }[];
  usage?: ReportedCost | null;
  error?: unknown;
};

/**
 * What a reply says its picture cost: unknown when it doesn't, or when there is no `reply` that could be read. An error
 * in place of a reply is a refusal, which costs nothing.
 */
function replyCost(remote: RemoteModel, reply: Reply | undefined): RequestCost {
  const cost = requestCost(remote, reply?.usage ?? {});
  const refused = !!reply?.error && !reply.choices && cost.costUsd === undefined;
  return refused ? {} : cost;
}

/** The text a model reply carries, for the user to read next to the picture or to explain why there is none. */
function replyText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((p) =>
      p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string'
        ? (p as { text: string }).text
        : '',
    )
    .join('')
    .trim();
}

/**
 * `generate_image`: makes a picture, saves it under the session's `.quail/images/` and shows it to the user. The model
 * sees only the saved path. A factory like webTools: where it is drawn is decided here, once for all calls, since what
 * the tool is allowed to do goes by it. Nothing of that is in the tool's text, so the tool list stays byte-identical
 * whatever the config says.
 */
export function imageGenTool(config: Config, options: ImageGenOptions = {}): ToolDef {
  // Made in both cases: it is the one that the registry has under this name, whose traits are the strict ones.
  const hosted = hostedImageGenTool(config, options);
  return drawsHere(config, options.platform) ? drawnHere(hosted, () => options.pictures ?? picturesOf(config)) : hosted;
}

/**
 * The tool with an OpenRouter image model (config `imageModel`). Risk is 'write' because every call costs money: it asks
 * unless auto mode.
 */
function hostedImageGenTool(config: Config, options: ImageGenOptions): ToolDef {
  return defineTool({
    name: 'generate_image',
    description: 'Make a picture from a description and save it in the project. Only when the user asks for an image.',
    schema: z.object({
      prompt: z.string().describe('What to draw, in detail'),
      image: z.string().optional().describe('Optional path to an image to edit or build on'),
    }),
    risk: 'write',
    // The image leaves the machine, so it is read as read_file reads a path: under the same rules, and a secret asks.
    traits: traitsFor({ pathIs: 'file', underReadRules: true, sendsOut: true }),
    label: (a) => a.prompt,
    // Rules match a call's `path`, which this tool lacks: the image to edit is judged as if it were the path, so a deny
    // or ask rule on read_file covers the file it sends to OpenRouter (see approvalFor).
    ruleTarget: (a) => a.image,
    alwaysAsk: (a, ctx) => (a.image ? secretPathReason(resolvePath(ctx.cwd, a.image), ctx.cwd) : undefined),
    refusal: async (_, ctx) => staysHere(ctx),
    async run({ prompt, image }, ctx) {
      const refused = staysHere(ctx);
      if (refused) return refused;
      const model = config.imageModel;
      const remote = remoteModel('openrouter/x');
      if (!remote || missingKey(remote)) return fail(`No OpenRouter key. ${advice('imageKey')}`, 'no key');
      if (holdsSignIn(remote.baseUrl)) return fail(signInAddressAdvice(remote), 'unusable address');
      // This request goes round the door of src/llm/client.ts, so it asks for itself. The model wrote the prompt, which
      // can repeat whatever the conversation holds.
      const kinds = keptBack(false, ctx.carries());
      if (kinds.length)
        return fail(`No picture was made: this conversation ${whyKept(kinds, 'OpenRouter')}.`, 'kept on this Mac');
      const parts: unknown[] = [{ type: 'text', text: prompt }];
      if (image) {
        const url = await readSourceImage(ctx.cwd, image);
        if (typeof url !== 'string') return url;
        parts.push({ type: 'image_url', image_url: { url } });
      }
      const paid = (cost: RequestCost) => ctx.paidFor?.('pictures', cost, `${remote.provider}/${model}`);
      const sent = !ctx.signal.aborted;
      let res: Response;
      try {
        res = await (options.fetchImpl ?? fetch)(`${remote.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${remote.apiKey}`, ...remote.headers },
          body: JSON.stringify({ model, modalities: ['image', 'text'], messages: [{ role: 'user', content: parts }] }),
          signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]),
        });
      } catch (e) {
        if (sent && (ctx.signal.aborted || mayHaveArrived(e))) paid(replyCost(remote, undefined));
        if (ctx.signal.aborted) throw e;
        if (e instanceof Error && e.name === 'TimeoutError')
          return fail(
            'OpenRouter took over 2 minutes to make the picture. Try again, or set imageModel to another model.',
            'timed out',
          );
        return fail(
          `The image request failed: ${withShownAddresses(e instanceof Error ? e.message : String(e))}.`,
          'request failed',
        );
      }
      if (!res.ok) return fail(`OpenRouter answered ${res.status}: ${await errorMessage(res)}`, `error ${res.status}`);
      const reply = (await res.json().catch(() => undefined)) as Reply | undefined;
      paid(replyCost(remote, reply));
      const message = reply?.choices?.[0]?.message;
      const text = replyText(message?.content);
      const bytes = dataUrlBytes(message?.images?.[0]?.image_url?.url);
      if (!bytes) return fail(`${model} made no image.${text ? ` It said: "${text}"` : ''}`, 'no image');
      try {
        const saved = saveToolImage(ctx.cwd, bytes);
        const path = relative(ctx.cwd, saved.path);
        return {
          output: `${savedPictureNote(path)}${text ? `\n${text}` : ''}`,
          summary: basename(saved.path),
          shownImages: [saved],
        };
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), 'not saved');
      }
    },
  });
}
