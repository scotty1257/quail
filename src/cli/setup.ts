import chalk from 'chalk';
import type { Config } from '../config';
import { configPath } from '../paths';
import { theme } from '../style';
import { searchProvider } from '../tools/web';
import { renderMarkdown } from '../ui/markdown';
import type { CliArgs } from './args';
import { fail } from './fail';
import { say } from './print';

/**
 * `quail setup search` explains and tests web search; `quail setup tinyfish [--remove]` saves a TinyFish search key;
 * `quail setup openrouter|nvidia [--remove]` connects a model provider.
 */
export async function setupCommand(config: Config, { rest, values }: CliArgs) {
  const what = rest[0];
  // Before the model providers: setupProvider rejects any name that isn't one.
  if (what === 'tinyfish') {
    const { setupTinyfish } = await import('./setuptinyfish');
    process.exitCode = await setupTinyfish(config, !!values.remove);
    return;
  }
  if (what && what !== 'search') {
    const { setupProvider } = await import('./setupprovider');
    process.exitCode = await setupProvider(what, !!values.remove);
    return;
  }
  if (what !== 'search')
    fail('Usage: quail setup search | quail setup tinyfish [--remove] | quail setup openrouter|nvidia [--remove]');
  const current = searchProvider(config);
  const md = `**Web search for quail** — used by \`web_search\` and answer grounding (\`/web\`).

Current provider: ${current ? `**${current}** ✓` : '_none_'}

With no setup, quail searches **DuckDuckGo** (no key needed). For better or more reliable results, pick one:

1. **TinyFish** (free plan) — create a key on the API keys page at https://agent.tinyfish.ai, then:
   \`quail setup tinyfish\` (or \`export TINYFISH_API_KEY=...\`)
2. **Ollama web search** — create a key at https://ollama.com/settings/keys, then add to your shell rc:
   \`export OLLAMA_API_KEY=...\`
3. **Brave Search API** (free tier) — https://api-dashboard.search.brave.com, then:
   \`export BRAVE_API_KEY=...\`
4. **Firecrawl** — create a key at https://www.firecrawl.dev/app/api-keys, then:
   \`export FIRECRAWL_API_KEY=...\` (and \`provider = "firecrawl"\` under \`[web]\` to prefer it)
5. **SearXNG** (self-hosted, fully private, no key) — needs Docker:
   \`docker run -d --name searxng -p 8080:8080 -e SEARXNG_SETTINGS_PATH=/etc/searxng/settings.yml searxng/searxng\`
   enable the JSON format (\`search.formats: [html, json]\` in settings.yml), then in \`${configPath()}\`:
   \`[web]\` \`searxngUrl = "http://localhost:8080"\`

Then run \`quail setup search\` again to test it.`;
  say('\n' + renderMarkdown(md) + '\n');
  if (current) {
    const { search } = await import('../tools/web');
    try {
      const hits = await search(config, 'ollama local llm', 3, AbortSignal.timeout(20000));
      say(chalk.hex(theme.ok)(`  ✓ ${current} works — ${hits.length} results (“${hits[0]?.title ?? ''}”)\n`));
    } catch (e) {
      say(chalk.hex(theme.err)(`  ✗ ${current} failed: ${(e as Error).message}\n`));
    }
  }
}
