import { execFileSync } from 'node:child_process';
import type { PrRef } from '../shared/schema';
import { parseMrUrl } from './gitlab';

export type Provider = NonNullable<PrRef['provider']>;

/** The host of a git remote, in https, ssh:// or scp-style (`git@host:path`) form. */
export function remoteHost(remote: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)/i.exec(remote.trim()) ?? /^(?:[^@/]+@)?([^/:]+):/.exec(remote.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

export interface ProviderProbe {
  originRemote(): string | null;
  /** Whether the CLI has a login for the host. */
  knowsHost(cli: 'gh' | 'glab', host: string): boolean;
}

const succeeds = (command: string, args: string[]): boolean => {
  try {
    execFileSync(command, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

export const systemProbe: ProviderProbe = {
  originRemote() {
    try {
      return execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  },
  knowsHost: (cli, host) => succeeds(cli, ['auth', 'status', '--hostname', host]),
};

/**
 * A pull request URL names its provider, and `!N` is GitLab's own syntax. Otherwise the origin remote's host decides:
 * github.com and hosts named for GitLab are known, and any other host goes to whichever CLI is logged in to it.
 */
export function detectProvider(pr: string | undefined, probe: ProviderProbe = systemProbe): Provider {
  if (pr && /^https?:\/\//i.test(pr)) return parseMrUrl(pr) ? 'gitlab' : 'github';
  if (pr && /^!\d+$/.test(pr)) return 'gitlab';
  const remote = probe.originRemote();
  const host = remote ? remoteHost(remote) : null;
  if (!host || host === 'github.com') return 'github';
  if (/(^|[.-])gitlab([.-]|$)/.test(host)) return 'gitlab';
  if (probe.knowsHost('gh', host)) return 'github';
  return probe.knowsHost('glab', host) ? 'gitlab' : 'github';
}
