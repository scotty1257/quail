import { SECRETISH } from '../config';
import { nameSecretReason } from '../tools/sensitive';

/** A credential named with its value: "password is …", "token: …". */
const NAMED_SECRET =
  /\b(password|passcode|passphrase|pin|api[ _-]?key|access[ _-]?key|secret|token|private key)\b\S*\s*(is|was|=|:)\s*\S/i;

/**
 * Whether a fact or summary holds a secret: a key-shaped string (the pattern that hides keys in config errors), a
 * credential named with its value, or a secret location (the paths the egress guard and the shell backstop watch).
 * The names of quail's own files don't count: a memory about quail may say where it keeps its conversations.
 * Such text is never stored, because memories ride along in later prompts and, in the cloud, leave the machine.
 */
export function looksSecret(text: string): boolean {
  if (new RegExp(SECRETISH.source).test(text)) return true;
  if (NAMED_SECRET.test(text)) return true;
  return !!nameSecretReason(text);
}
