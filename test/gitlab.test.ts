import { describe, expect, it } from 'vitest';
import { GlabGitLab, hunkUpTo, parseMrUrl } from '../src/server/gitlab';

const ref = { owner: 'acme/platform', repo: 'storefront', number: 482, provider: 'gitlab' as const };
const mrPath = 'projects/acme%2Fplatform%2Fstorefront/merge_requests/482';

/** Answers glab calls by the first matching path fragment, and records every call. */
function fakeGlab(routes: Array<[string, unknown]>) {
  const calls: string[][] = [];
  const glab = async (args: string[]) => {
    calls.push(args);
    const path = args.find((arg) => arg.startsWith('projects/') || arg === 'markdown') ?? '';
    const route = routes.find(([fragment]) => path.includes(fragment));
    if (!route) throw new Error(`unexpected glab call: ${args.join(' ')}`);
    return JSON.stringify(route[1]);
  };
  return { calls, glab };
}

const note = (id: number, body: string, extra: object = {}) => ({
  id,
  body,
  author: { username: 'vijay', name: 'Vijay', avatar_url: 'https://a/v.png' },
  created_at: '2026-11-26T10:00:00Z',
  system: false,
  resolvable: true,
  resolved: false,
  ...extra,
});

describe('parseMrUrl', () => {
  it('reads nested groups and the iid', () => {
    expect(parseMrUrl('https://gitlab.com/energyzero/backend/backend/-/merge_requests/10208#note_1')).toEqual({
      owner: 'energyzero/backend',
      repo: 'backend',
      number: 10208,
      provider: 'gitlab',
      host: 'gitlab.com',
    });
  });

  it('keeps the host of the merge request URL', () => {
    expect(parseMrUrl('https://git.example.com:8443/acme/storefront/-/merge_requests/7')).toEqual({
      owner: 'acme',
      repo: 'storefront',
      number: 7,
      provider: 'gitlab',
      host: 'git.example.com:8443',
    });
  });

  it('ignores GitHub URLs', () => {
    expect(parseMrUrl('https://github.com/acme/storefront/pull/482')).toBeNull();
  });
});

describe('hunkUpTo', () => {
  const patch = '@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e\n@@ -20,2 +21,2 @@\n x\n+y';

  it('cuts the hunk at the commented new-side line', () => {
    expect(hunkUpTo(patch, 3)).toBe('@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d');
    expect(hunkUpTo(patch, 22)).toBe('@@ -20,2 +21,2 @@\n x\n+y');
  });

  it('cuts the hunk at a deleted line when asked for the old side', () => {
    expect(hunkUpTo(patch, 2, 'old')).toBe('@@ -1,3 +1,4 @@\n a\n-b');
    expect(hunkUpTo(patch, 3, 'old')).toBe('@@ -1,3 +1,4 @@\n a\n-b\n+c\n+d\n e');
  });

  it('is empty for lines outside the diff', () => {
    expect(hunkUpTo(patch, 10)).toBe('');
    expect(hunkUpTo(null, 3)).toBe('');
  });
});

describe('GlabGitLab', () => {
  const discussions = [
    { id: 'd-open', individual_note: false, notes: [note(1, 'Rename this', { position: { new_path: 'a.go', new_line: 2 } }), note(2, 'Agreed')] },
    { id: 'd-done', individual_note: false, notes: [note(3, 'Fixed?', { resolved: true })] },
    { id: 'd-general', individual_note: true, notes: [note(4, 'LGTM overall', { resolvable: false })] },
    { id: 'd-system', individual_note: true, notes: [note(5, 'added 1 commit', { system: true, resolvable: false })] },
  ];
  const routes: Array<[string, unknown]> = [
    ['/discussions', discussions],
    ['/diffs', [{ new_path: 'a.go', old_path: 'a.go', new_file: false, deleted_file: false, renamed_file: false, diff: '@@ -1,2 +1,2 @@\n x\n+y\n' }]],
    ['markdown', { html: '<p>rendered</p>' }],
    [mrPath, { title: 'Add a thing', web_url: 'https://gitlab.com/acme/platform/storefront/-/merge_requests/482', source_branch: 'feat', target_branch: 'main', author: { username: 'casper' } }],
  ];

  it('maps resolvable discussions to threads and individual notes to comments', async () => {
    const { glab } = fakeGlab(routes);
    const pr = await new GlabGitLab(glab).loadPullRequest(ref);
    expect(pr.threads.map((t) => [t.id, t.path, t.line, t.isResolved])).toEqual([
      ['d-open', 'a.go', 2, false],
      ['d-done', '', null, true],
    ]);
    expect(pr.threads[0]!.diffHunk).toBe('@@ -1,2 +1,2 @@\n x\n+y');
    expect(pr.threads[0]!.comments[1]!.url).toBe('https://gitlab.com/acme/platform/storefront/-/merge_requests/482#note_2');
    expect(pr.comments.map((c) => c.body)).toEqual(['LGTM overall']);
    expect(pr.reviews).toEqual([]);
    expect(pr.participants.map((p) => p.login)).toEqual(['casper', 'vijay']);
  });

  it('replies in the discussion that holds the comment', async () => {
    const { calls, glab } = fakeGlab([['/discussions/d-open/notes', { id: 9 }], ...routes]);
    const url = await new GlabGitLab(glab).replyToThread(ref, 2, 'Done, `x` and "y".');
    expect(url).toBe('https://gitlab.com/acme/platform/storefront/-/merge_requests/482#note_9');
    const post = calls.find((args) => args.includes('POST'))!;
    expect(post).toEqual(['api', '-X', 'POST', `${mrPath}/discussions/d-open/notes`, '-f', 'body=Done, `x` and "y".']);
  });

  it('checks auth only on the host of the merge request', async () => {
    const calls: string[][] = [];
    const gitlab = new GlabGitLab(async (args) => (calls.push(args), ''));
    await gitlab.checkAuth();
    await gitlab.checkAuth({ ...ref, host: 'git.example.com' });
    expect(calls).toEqual([['auth', 'status', '--hostname', 'git.example.com']]);
  });

  it('resolves a discussion by id', async () => {
    const { calls, glab } = fakeGlab([['/discussions/d-open', {}]]);
    await new GlabGitLab(glab).resolveThread(ref, 'd-open');
    expect(calls[0]).toEqual(['api', '-X', 'PUT', `${mrPath}/discussions/d-open`, '-F', 'resolved=true']);
  });

  describe('self-hosted instance', () => {
    const hosted = { ...ref, host: 'git.example.com' };

    it('sends every glab api call to the host of the merge request URL', async () => {
      const { calls, glab } = fakeGlab([['/discussions/d-open/notes', { id: 9 }], ...routes]);
      const gitlab = new GlabGitLab(glab);
      await gitlab.loadPullRequest(hosted);
      await gitlab.replyToThread(hosted, 2, 'Done');
      await gitlab.createComment(hosted, 'Hi');
      await gitlab.resolveThread(hosted, 'd-open');
      await gitlab.searchMentionable(hosted, 'vi').catch(() => {});
      expect(calls.length).toBeGreaterThan(5);
      for (const args of calls) expect(args.slice(0, 3), args.join(' ')).toEqual(['api', '--hostname', 'git.example.com']);
    });

    it('keeps the host when resolving a merge request URL', async () => {
      const { glab } = fakeGlab([]);
      expect(await new GlabGitLab(glab).resolvePr('https://git.example.com/acme/platform/-/merge_requests/3')).toMatchObject({ host: 'git.example.com' });
    });

    it('reads the host from the project when only a number is given', async () => {
      const { glab } = fakeGlab([['projects/:id', { path_with_namespace: 'acme/storefront', web_url: 'https://git.example.com/acme/storefront' }]]);
      expect(await new GlabGitLab(glab).resolvePr('12')).toEqual({ owner: 'acme', repo: 'storefront', number: 12, provider: 'gitlab', host: 'git.example.com' });
    });
  });

  it('looks up the merge request URL before posting, so a failed lookup cannot cause a double post', async () => {
    const lookupFails = routes.map(([fragment, body]): [string, unknown] => [fragment, body]).filter(([fragment]) => fragment !== mrPath);
    const { calls, glab } = fakeGlab([['/discussions/d-open/notes', { id: 9 }], ...lookupFails]);
    const gitlab = new GlabGitLab(glab);
    await expect(gitlab.replyToThread(ref, 2, 'Done')).rejects.toThrow();
    await expect(gitlab.createComment(ref, 'Hi')).rejects.toThrow();
    expect(calls.filter((args) => args.includes('POST'))).toEqual([]);
  });

  describe('diff context of a discussion', () => {
    const base = { base_sha: 'b1', start_sha: 's1', head_sha: 'h1' };
    const version = (id: number, head: string) => ({ id, head_commit_sha: head, base_commit_sha: 'b1', start_commit_sha: 's1' });
    // The commented version has the line at 2; the latest push inserted a line above it.
    const oldDiff = '@@ -1,2 +1,2 @@\n keep\n+commented line\n';
    const newDiff = '@@ -1,3 +1,3 @@\n keep\n+unrelated new line\n+commented line\n';
    const fileDiff = (diff: string) => ({ new_path: 'a.go', old_path: 'a.go', new_file: false, deleted_file: false, renamed_file: false, diff });
    const withPosition = (position: object) => [
      { id: 'd1', individual_note: false, notes: [note(1, 'Why?', { position: { new_path: 'a.go', old_path: 'a.go', ...base, ...position } })] },
    ];
    const load = async (position: object, extra: Array<[string, unknown]> = []) => {
      const { glab } = fakeGlab([
        ['/discussions', withPosition(position)],
        ['/versions/1', { id: 1, diffs: [fileDiff(oldDiff)] }],
        ['/versions/2', { id: 2, diffs: [fileDiff(newDiff)] }],
        ['/versions', [version(2, 'h2'), version(1, 'h1')]],
        ['/diffs', [fileDiff(newDiff)]],
        ...extra,
        ['markdown', { html: '<p>x</p>' }],
        [mrPath, { title: 't', web_url: 'https://gitlab.com/acme/platform/storefront/-/merge_requests/482', source_branch: 'f', target_branch: 'main', author: { username: 'casper' } }],
      ]);
      return (await new GlabGitLab(glab).loadPullRequest(ref)).threads[0]!;
    };

    it('shows the code of the version the comment was made on, not the latest push', async () => {
      const thread = await load({ new_line: 2 });
      expect(thread.diffHunk).toBe('@@ -1,2 +1,2 @@\n keep\n+commented line');
    });

    it('shows the line a reviewer commented on when it was deleted', async () => {
      const removed = '@@ -1,3 +1,2 @@\n keep\n-gone line\n tail\n';
      const { glab } = fakeGlab([
        ['/discussions', withPosition({ old_line: 2, new_line: null })],
        ['/versions/1', { id: 1, diffs: [fileDiff(removed)] }],
        ['/versions', [version(1, 'h1')]],
        ['markdown', { html: '<p>x</p>' }],
        [mrPath, { title: 't', web_url: 'https://gitlab.com/acme/platform/storefront/-/merge_requests/482', source_branch: 'f', target_branch: 'main', author: { username: 'casper' } }],
      ]);
      const thread = (await new GlabGitLab(glab).loadPullRequest(ref)).threads[0]!;
      expect(thread.line).toBeNull();
      expect(thread.originalLine).toBe(2);
      expect(thread.diffHunk).toBe('@@ -1,3 +1,2 @@\n keep\n-gone line');
    });

    it('marks a discussion outdated when it was made on an older push', async () => {
      const latest: [string, unknown] = [
        mrPath,
        { title: 't', web_url: 'https://gitlab.com/x/-/merge_requests/482', source_branch: 'f', target_branch: 'main', author: null, diff_refs: { head_sha: 'h2' } },
      ];
      const outdated = await load({ new_line: 2 }, [latest]);
      expect([outdated.line, outdated.originalLine, outdated.isOutdated]).toEqual([null, 2, true]);
      const current = await load({ new_line: 3, head_sha: 'h2' }, [latest]);
      expect([current.line, current.isOutdated]).toEqual([3, false]);
    });

    it('falls back to the current diff when the version is unknown', async () => {
      const thread = await load({ new_line: 3, head_sha: 'unknown' });
      expect(thread.diffHunk).toBe('@@ -1,3 +1,3 @@\n keep\n+unrelated new line\n+commented line');
    });
  });
});
