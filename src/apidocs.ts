import { ApiIndex } from './apidocs/apiindex';
import type { ApiEntry } from './apidocs/parse';
import { docSources, parseFile } from './apidocs/sources';
import type { Config } from './config';

/**
 * Exact API retrieval for libraries a small model can't know by heart (the SolidWorks API's
 * thousands of members, an internal SDK…). Fine-tuning teaches style; facts like signatures are
 * retrieved and put in front of the model verbatim.
 *
 * Sources (files or folders):
 *  - .NET XML documentation files (`SolidWorks.Interop.sldworks.xml` next to the interop DLLs, any `<doc><members>` file)
 *  - .json / .jsonl: [{ "name": "IModelDoc2.SaveAs3", "signature": "...", "summary": "...", "params": {...}, "returns": "...", "remarks": "..." }]
 *  - .md: one entry per heading (## IModelDoc2.SaveAs3), for hand-written notes
 * Configured in `[apiDocs] paths`, plus `.quail/apidocs/` in the project and `~/.config/quail/apidocs/`.
 *
 * The parsers are in src/apidocs/parse.ts, finding and caching doc files in sources.ts, the index in apiindex.ts and
 * the automatic retrieval in lookup.ts. This module builds the project's index once per process.
 */

/** Re-exported for the agent loop's automatic checks. */
export { missingMemberHints } from './apidocs/lookup';

const indexes = new Map<string, ApiIndex>();

/** The merged index for this project (built once per process; parsed files are cached on disk). */
export function apiIndex(config: Config, cwd: string): ApiIndex | undefined {
  const files = docSources(config, cwd);
  if (!files.length) return undefined;
  const key = files.join('\n');
  let idx = indexes.get(key);
  if (!idx) {
    const entries: ApiEntry[] = [];
    for (const f of files) {
      try {
        entries.push(...parseFile(f));
      } catch {}
    }
    idx = new ApiIndex(entries);
    indexes.set(key, idx);
  }
  return idx.size ? idx : undefined;
}

/** Whether any doc file is configured or present, without parsing one. */
export const hasApiDocs = (config: Config, cwd: string) => docSources(config, cwd).length > 0;
