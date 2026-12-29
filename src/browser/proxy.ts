import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/** The switches of macOS's network settings that send web pages through a proxy, as `scutil --proxy` prints them. */
const ON = /\b(HTTPEnable|HTTPSEnable|SOCKSEnable|ProxyAutoConfigEnable|ProxyAutoDiscoveryEnable) : 1\b/;

/** Whether the settings `scutil --proxy` printed send web pages through a proxy, which Chrome then does too. */
export const usesProxy = (settings: string): boolean => ON.test(settings);

/** macOS's proxy settings; an object, so that a test can stand in for them. None that can be read count as no proxy. */
export const systemProxy = {
  settings: async (): Promise<string> => {
    try {
      return (await promisify(execFile)('/usr/sbin/scutil', ['--proxy'], { timeout: 2000 })).stdout;
    } catch {
      return '';
    }
  },
};
