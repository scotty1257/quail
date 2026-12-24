import { connectAdvice } from '../advice';
import { isLocalHost } from '../util/http';
import { keyVariable, providerNamed } from './providers';

/**
 * How to set a provider's API key on this server, for quail web's `/connect`: a page never takes the key itself, or a
 * stolen session cookie would be enough to swap it. On Fly.io, which sets FLY_APP_NAME, a key is a secret of the app;
 * the app's name stays out of the answer. Any other server is a computer of the owner's, where `quail setup` saves the
 * key and the next request reads it (remoteModel).
 */
export function keyAdvice(provider: string): string {
  const p = providerNamed(provider);
  if (!p) return `No provider is called ${provider}.`;
  if (!p.apiKeyEnv && (p.kind === 'llama-server' || isLocalHost(p.baseUrl)))
    return `${provider} needs no key: it is a model server of your own.`;
  if (!process.env.FLY_APP_NAME)
    return `Set the ${provider} key on the computer that runs quail web: quail setup ${provider}. Your next message uses it.`;
  if (keyVariable(p)) return `${connectAdvice(provider, 'web')}, which restarts Quail.`;
  return p.apiKeyEnv
    ? `In the server's config.toml, apiKeyEnv under [providers.${provider}] doesn't look like a variable's name (such as MY_API_KEY), so it isn't shown here. If it is the key itself, put the name of a variable there. Then set that variable with fly secrets set.`
    : `The ${provider} key has no variable yet. In the server's config.toml, add apiKeyEnv under [providers.${provider}], then set that variable with fly secrets set.`;
}
