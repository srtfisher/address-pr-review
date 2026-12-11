import { spawn } from 'node:child_process';
import type { Comment, FilePatch, PrRef, PullRequest, Thread, User } from '../shared/schema';
import type { GitHub } from './github';

/**
 * GitLab merge requests through the `glab` CLI, behind the same interface as GitHub.
 * PrRef mapping: `owner` is the namespace (e.g. "energyzero/backend"), `repo` the project, `number` the MR iid.
 * Threads are resolvable discussions; their `id` is the GitLab discussion id. Comments are individual notes.
 * GitLab has no review bodies, so `reviews` is always empty.
 */

export class GlabError extends Error {}

export type GlabRunner = (args: string[]) => Promise<string>;

export function runGlab(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('glab', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      reject(new GlabError(error.code === 'ENOENT' ? 'The GitLab CLI (glab) is not installed or not on PATH.' : error.message));
    });
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'));
      else {
        const message = Buffer.concat(stderr).toString('utf8').trim() || Buffer.concat(stdout).toString('utf8').trim();
        reject(new GlabError(`glab ${args[0] ?? ''} failed: ${message || `exit code ${code}`}`));
      }
    });
  });
}

export function parseMrUrl(input: string): PrRef | null {
  const match = /^https?:\/\/([^/]+)\/(.+)\/([^/]+)\/-\/merge_requests\/(\d+)/.exec(input);
  if (!match) return null;
  return { owner: match[2]!, repo: match[3]!, number: Number(match[4]), provider: 'gitlab', host: match[1]! };
}

interface GlUser {
  username: string;
  name?: string | null;
  avatar_url?: string | null;
}

interface GlNote {
  id: number;
  author: GlUser | null;
  body: string;
  created_at: string;
  system: boolean;
  resolvable: boolean;
  resolved?: boolean;
  position?: GlPosition | null;
}

interface GlPosition {
  new_path?: string | null;
  old_path?: string | null;
  new_line?: number | null;
  old_line?: number | null;
  base_sha?: string | null;
  start_sha?: string | null;
  head_sha?: string | null;
}

interface GlVersion {
  id: number;
  head_commit_sha: string;
  base_commit_sha: string;
  start_commit_sha: string;
}

interface GlDiscussion {
  id: string;
  individual_note: boolean;
  notes: GlNote[];
}

interface GlDiff {
  new_path: string;
  old_path: string;
  new_file: boolean;
  deleted_file: boolean;
  renamed_file: boolean;
  diff: string;
}

const toUser = (user: GlUser | null | undefined): User | null =>
  user ? { login: user.username, name: user.name ?? null, avatarUrl: user.avatar_url ?? '' } : null;

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Like GitHub's diffHunk: the hunk around a line, cut off at that line. The `new` side counts the lines after the
 * change (added and context lines), the `old` side the lines before it (deleted and context lines), so a comment on a
 * deleted line finds it. Empty when the line isn't in the diff.
 */
export function hunkUpTo(patch: string | null, lineNumber: number | null, side: 'new' | 'old' = 'new'): string {
  if (!patch || !lineNumber) return '';
  const skipped = side === 'new' ? '-' : '+';
  const header = side === 'new' ? /^@@ -\d+(?:,\d+)? \+(\d+)/ : /^@@ -(\d+)/;
  for (const hunk of patch.split(/^(?=@@ )/m)) {
    const start = Number(header.exec(hunk)?.[1]);
    if (!start) continue;
    const lines = hunk.replace(/\n$/, '').split('\n');
    let line = start - 1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]!.startsWith('\\')) continue;
      if (!lines[i]!.startsWith(skipped)) line++;
      if (line === lineNumber && !lines[i]!.startsWith(skipped)) return lines.slice(0, i + 1).join('\n');
    }
  }
  return '';
}

const project = (ref: PrRef): string => encodeURIComponent(`${ref.owner}/${ref.repo}`);
const mrPath = (ref: PrRef): string => `projects/${project(ref)}/merge_requests/${ref.number}`;

/** Per diff version, the patch of each file by its old and new path. */
type VersionPatches = Map<number, Map<string, string | null>>;

const versionOf = (versions: GlVersion[], position: GlPosition): GlVersion | undefined =>
  versions.find(
    (v) => v.head_commit_sha === position.head_sha && v.start_commit_sha === position.start_sha && v.base_commit_sha === position.base_sha,
  );

/**
 * The diff context of a discussion: the code of the diff version the comment was made on (a later push shifts lines),
 * on the side it was made on. A comment on a deleted line has only an old line. The latest diff is the fallback.
 */
function contextHunk(position: GlPosition, versions: { list: GlVersion[]; patches: VersionPatches }, latest: Map<string, string | null>): string {
  const version = versionOf(versions.list, position);
  const path = position.new_path ?? position.old_path ?? '';
  const patch = version ? versions.patches.get(version.id)?.get(path) : latest.get(path);
  if (version && patch === undefined) return '';
  const [line, side] = position.new_line ? [position.new_line, 'new' as const] : [position.old_line ?? null, 'old' as const];
  return hunkUpTo(patch ?? null, line, side);
}

export class GlabGitLab implements GitHub {
  constructor(private readonly glab: GlabRunner = runGlab) {}

  async checkAuth(ref?: PrRef): Promise<void> {
    // A bare `glab auth status` fails when any configured instance has a stale login, so only check the MR's own host.
    if (ref?.host) await this.glab(['auth', 'status', '--hostname', ref.host]);
  }

  async resolvePr(input?: string): Promise<PrRef> {
    if (input) {
      const fromUrl = parseMrUrl(input);
      if (fromUrl) return fromUrl;
      const iid = /^!?(\d+)$/.exec(input)?.[1];
      if (!iid) throw new GlabError(`Could not read "${input}" as a merge request number or URL.`);
      // Only a number: the checkout decides the host, so read it from the project and keep it from here on.
      const repo = JSON.parse(await this.glab(['api', 'projects/:id'])) as { path_with_namespace: string; web_url: string };
      const host = /^https?:\/\/([^/]+)/.exec(repo.web_url)?.[1] ?? 'gitlab.com';
      return parseMrUrl(`https://${host}/${repo.path_with_namespace}/-/merge_requests/${iid}`)!;
    }
    const mr = JSON.parse(await this.glab(['mr', 'view', '-F', 'json'])) as { web_url: string };
    const ref = parseMrUrl(mr.web_url);
    if (!ref) throw new GlabError(`Unexpected merge request URL from glab: ${mr.web_url}`);
    return ref;
  }

  /** Runs `glab api`, always against the host from the merge request URL: the checkout's own host may be another instance. */
  private call(ref: PrRef, args: string[]): Promise<string> {
    return this.glab(['api', ...(ref.host ? ['--hostname', ref.host] : []), ...args]);
  }

  private async api<T>(ref: PrRef, path: string): Promise<T> {
    return JSON.parse(await this.call(ref, [path])) as T;
  }

  private async paginate<T>(ref: PrRef, path: string): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; ; page++) {
      const items = await this.api<T[]>(ref, `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      all.push(...items);
      if (items.length < 100) return all;
    }
  }

  async loadPullRequest(ref: PrRef): Promise<PullRequest> {
    const [mr, discussions, files] = await Promise.all([
      this.api<{
        title: string;
        web_url: string;
        source_branch: string;
        target_branch: string;
        author: GlUser;
        assignees?: GlUser[];
        reviewers?: GlUser[];
        diff_refs?: { head_sha: string } | null;
      }>(
        ref,
        mrPath(ref),
      ),
      this.paginate<GlDiscussion>(ref, `${mrPath(ref)}/discussions`),
      this.listFiles(ref).catch((): FilePatch[] => []),
    ]);
    const patches = new Map(files.map((file) => [file.path, file.patch]));
    const versionPatches = await this.versionPatches(
      ref,
      discussions.flatMap((d) => (d.notes[0]?.position ? [d.notes[0].position] : [])),
    );

    const html = await this.renderAll(
      ref,
      discussions.flatMap((d) => d.notes.filter((n) => !n.system)),
    );
    const toComment = (note: GlNote): Comment => ({
      id: note.id,
      author: toUser(note.author),
      body: note.body,
      bodyHTML: html.get(note.id) ?? `<p>${escapeHtml(note.body)}</p>`,
      createdAt: note.created_at,
      url: `${mr.web_url}#note_${note.id}`,
    });

    const threads: Thread[] = [];
    const comments: Comment[] = [];
    for (const discussion of discussions) {
      const notes = discussion.notes.filter((note) => !note.system);
      const first = notes[0];
      if (!first) continue;
      if (discussion.individual_note || !first.resolvable) {
        comments.push(...notes.map(toComment));
        continue;
      }
      const position = first.position ?? {};
      // GitLab moves a note's position to each new push while its line is unchanged, so an older head means outdated.
      const isOutdated = Boolean(position.head_sha && mr.diff_refs?.head_sha && position.head_sha !== mr.diff_refs.head_sha);
      threads.push({
        id: discussion.id,
        path: position.new_path ?? position.old_path ?? '',
        line: isOutdated ? null : (position.new_line ?? null),
        startLine: null,
        originalLine: position.new_line ?? position.old_line ?? null,
        isOutdated,
        isResolved: notes.every((note) => !note.resolvable || note.resolved === true),
        diffHunk: contextHunk(position, versionPatches, patches),
        comments: notes.map(toComment),
      });
    }

    const people = new Map<string, User>();
    const add = (user: User | null): void => {
      if (user && !people.has(user.login)) people.set(user.login, user);
    };
    add(toUser(mr.author));
    [...(mr.assignees ?? []), ...(mr.reviewers ?? [])].forEach((user) => add(toUser(user)));
    [...threads.flatMap((t) => t.comments), ...comments].forEach((comment) => add(comment.author));

    return {
      ...ref,
      title: mr.title,
      url: mr.web_url,
      headRefName: mr.source_branch,
      baseRefName: mr.target_branch,
      author: toUser(mr.author),
      participants: [...people.values()],
      threads,
      comments,
      reviews: [],
    };
  }

  /** Diffs of the versions the discussions were made on. Empty when versions can't be read: the latest diff is used then. */
  private async versionPatches(ref: PrRef, positions: GlPosition[]): Promise<{ list: GlVersion[]; patches: VersionPatches }> {
    const wanted = positions.filter((p) => p.head_sha);
    if (wanted.length === 0) return { list: [], patches: new Map() };
    const list = await this.paginate<GlVersion>(ref, `${mrPath(ref)}/versions`).catch((): GlVersion[] => []);
    const ids = new Set(wanted.flatMap((p) => versionOf(list, p)?.id ?? []));
    const patches: VersionPatches = new Map();
    await Promise.all(
      [...ids].map(async (id) => {
        const version = await this.api<{ diffs: GlDiff[] }>(ref, `${mrPath(ref)}/versions/${id}`).catch(() => null);
        if (!version) return;
        const files = new Map<string, string | null>();
        for (const file of version.diffs) {
          const patch = file.diff ? file.diff.replace(/\n$/, '') : null;
          files.set(file.old_path, patch);
          files.set(file.new_path, patch);
        }
        patches.set(id, files);
      }),
    );
    return { list: list.filter((v) => patches.has(v.id)), patches };
  }

  private async renderAll(ref: PrRef, notes: GlNote[]): Promise<Map<number, string>> {
    const html = new Map<number, string>();
    const queue = [...notes];
    const worker = async (): Promise<void> => {
      for (let note = queue.shift(); note; note = queue.shift()) {
        html.set(note.id, await this.renderMarkdown(ref, note.body).catch(() => `<p>${escapeHtml(note.body)}</p>`));
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    return html;
  }

  async listFiles(ref: PrRef): Promise<FilePatch[]> {
    const diffs = await this.paginate<GlDiff>(ref, `${mrPath(ref)}/diffs`);
    return diffs.map((file) => {
      const patch = file.diff ? file.diff.replace(/\n$/, '') : null;
      const lines = patch?.split('\n') ?? [];
      return {
        path: file.new_path,
        status: file.new_file ? 'added' : file.deleted_file ? 'removed' : file.renamed_file ? 'renamed' : 'modified',
        additions: lines.filter((line) => line.startsWith('+')).length,
        deletions: lines.filter((line) => line.startsWith('-')).length,
        patch,
      };
    });
  }

  async searchMentionable(ref: PrRef, query: string): Promise<User[]> {
    const users = await this.api<GlUser[]>(ref, `projects/${project(ref)}/users?search=${encodeURIComponent(query)}&per_page=10`);
    return users.map((user) => toUser(user)!);
  }

  async renderMarkdown(ref: PrRef, text: string): Promise<string> {
    const out = await this.call(ref, ['-X', 'POST', 'markdown', '-f', `text=${text}`, '-F', 'gfm=true', '-f', `project=${ref.owner}/${ref.repo}`]);
    return (JSON.parse(out) as { html: string }).html;
  }

  async replyToThread(ref: PrRef, commentId: number, body: string): Promise<string> {
    const mrUrl = await this.mrUrl(ref);
    const discussions = await this.paginate<GlDiscussion>(ref, `${mrPath(ref)}/discussions`);
    const discussion = discussions.find((d) => d.notes.some((note) => note.id === commentId));
    if (!discussion) throw new GlabError(`No discussion on ${ref.owner}/${ref.repo}!${ref.number} contains note ${commentId}.`);
    return this.postNote(ref, mrUrl, `${mrPath(ref)}/discussions/${discussion.id}/notes`, body);
  }

  async createComment(ref: PrRef, body: string): Promise<string> {
    return this.postNote(ref, await this.mrUrl(ref), `${mrPath(ref)}/notes`, body);
  }

  async resolveThread(ref: PrRef, threadId: string): Promise<void> {
    await this.call(ref, ['-X', 'PUT', `${mrPath(ref)}/discussions/${threadId}`, '-F', 'resolved=true']);
  }

  private async mrUrl(ref: PrRef): Promise<string> {
    return (await this.api<{ web_url: string }>(ref, mrPath(ref))).web_url;
  }

  /** The URL is looked up by the caller before posting: a failure after the post would make a retry post the reply twice. */
  private async postNote(ref: PrRef, mrUrl: string, path: string, body: string): Promise<string> {
    const note = JSON.parse(await this.call(ref, ['-X', 'POST', path, '-f', `body=${body}`])) as { id: number };
    return `${mrUrl}#note_${note.id}`;
  }
}
