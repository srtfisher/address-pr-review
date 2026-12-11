import { describe, expect, it } from 'vitest';
import { detectProvider, remoteHost, type ProviderProbe } from '../src/server/provider';

const probe = (remote: string | null, logins: Partial<Record<'gh' | 'glab', string[]>> = {}): ProviderProbe => ({
  originRemote: () => remote,
  knowsHost: (cli, host) => (logins[cli] ?? []).includes(host),
});

describe('remoteHost', () => {
  it('reads https, ssh and scp-style remotes', () => {
    expect(remoteHost('https://github.com/acme/app.git\n')).toBe('github.com');
    expect(remoteHost('ssh://git@git.corp.example:2222/team/app.git')).toBe('git.corp.example');
    expect(remoteHost('git@GitLab.com:acme/app.git')).toBe('gitlab.com');
  });
});

describe('detectProvider', () => {
  it('trusts a pull or merge request URL over the remote', () => {
    const gitlabRemote = probe('git@gitlab.com:acme/app.git');
    expect(detectProvider('https://github.com/acme/app/pull/3', gitlabRemote)).toBe('github');
    expect(detectProvider('https://git.corp.example/acme/app/-/merge_requests/3', probe('git@github.com:acme/app.git'))).toBe('gitlab');
  });

  it('sends a bare number to the provider of the origin remote', () => {
    expect(detectProvider('12', probe('git@gitlab.com:acme/app.git'))).toBe('gitlab');
    expect(detectProvider('12', probe('git@github.com:acme/app.git'))).toBe('github');
    expect(detectProvider('!12', probe(null))).toBe('gitlab');
  });

  it('matches only the host, not the repo path', () => {
    expect(detectProvider(undefined, probe('git@github.com:acme/gitlab-migrator.git'))).toBe('github');
    expect(detectProvider(undefined, probe('https://gitlab.corp.example/acme/app.git'))).toBe('gitlab');
  });

  it('asks the CLIs about an unfamiliar host', () => {
    const remote = 'git@git.corp.example:team/app.git';
    expect(detectProvider(undefined, probe(remote, { glab: ['git.corp.example'] }))).toBe('gitlab');
    expect(detectProvider(undefined, probe(remote, { gh: ['git.corp.example'] }))).toBe('github');
    expect(detectProvider(undefined, probe(remote))).toBe('github');
  });

  it('defaults to GitHub without a remote', () => {
    expect(detectProvider(undefined, probe(null))).toBe('github');
  });
});
