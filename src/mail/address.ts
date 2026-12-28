/** One name at one domain, in ASCII, with nothing in it that could end a header or a command or start another address. */
const ADDRESS = /^[\w.!#$%&'*+/=?^`{|}~-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i;

/**
 * Whether `text` is one plain mail address, `ana@example.com`: no name before it, no letters outside ASCII. In a file of
 * its own, so what the page bundles can ask it too: account.ts reads the password from the disk.
 */
export const isMailAddress = (text: string): boolean => text.length <= 254 && ADDRESS.test(text);
