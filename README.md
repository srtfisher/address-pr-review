# address-pr-review

An agent skill for working through the review feedback on a GitHub pull request or GitLab merge request, where you stay in charge of every word that reaches your colleagues.

The agent reads every unresolved review thread and PR comment, makes the fixes it judges right as local commits, and drafts a reply to each. Then it opens a local app that looks like the PR's "Files changed" tab: each comment on its diff, the fix the agent applied, why it did it, and its draft reply. For each item you send the reply (edited however you like), skip it, or ask the agent to change something, and you can mark an inline thread to resolve once it's answered. Items you send back get reworked and the app reopens with your other choices kept. When you approve, the agent pushes the fixes and then posts exactly the replies you approved.

![A review comment with the agent's take, the fix it committed, and its draft reply](docs/screenshots/review-dark.png)

- Keyboard-first for big PRs: `j`/`k` to move, `s` send, `x` skip, `r` resolve the thread, `a` ask the agent, `e` edit, `f` review and finish (then `↵` to approve), `⌘↵` send and move on, `?` for the full list.
- Marking a reply to send (or deciding the general comment) shows a button to the next item, or to finishing the review on the last one.
- A general comment on the PR, alongside the thread replies.
- `@` autocomplete from the PR's participants, then the repo's mentionable users.
- `:` emoji autocomplete, like GitHub's: type `:tada` and pick 🎉.
- Preview rendered by GitHub's (or GitLab's) own markdown API.
- GitHub's light and dark themes, following your OS unless you pick one in the header.
- Edits autosave, and a failed post can be retried without double posting.
- On very wide screens (1760px and up), your reply sits in a column beside the diff, and stays in view while you scroll the code.

![On a wide screen, a reworked item with the diff and applied fix on the left and the reply beside it](docs/screenshots/wide-dark.png)

## Install

```sh
npx skills add srtfisher/address-pr-review
```

That installs the skill into `~/.agents/skills/` and links it for the agents you pick (Claude Code, Codex, Cursor, and others). The app ships prebuilt inside the skill, so there's nothing to compile. You need Node 20+ and the [GitHub CLI](https://cli.github.com/) logged in, or for GitLab merge requests the [GitLab CLI](https://gitlab.com/gitlab-org/cli) (`glab`).

Then, on a branch with an open PR, ask your agent to use `/address-pr-review`, or just ask in plain words:

```text
> Work through the review feedback on this PR.
> Address the comments on #482.
> /address-pr-review https://github.com/acme/storefront/pull/482
> /address-pr-review https://gitlab.com/acme/storefront/-/merge_requests/12
```

## A review round

1. The agent reads the open feedback, commits the fixes it agrees with, and opens the app. Each item shows the comment in its diff, the agent's take (implemented, declined, acknowledged, or needs clarification), the fix it committed, and the draft reply.
2. You go through the list. Send the reply as written or after editing it, skip it, or tell the agent what to change instead. Only the agent sees that note.

   ![Sending an item back to the agent with a note on what to change](docs/screenshots/send-back-light.png)

3. Finish the round. If anything is going back to the agent, it reworks just those items and reopens the app with your other choices kept. Nothing is posted until a round ends with no items sent back.

   ![The finish dialog, summarizing what gets sent, skipped, and reworked](docs/screenshots/finish-dialog.png)

   A reworked item shows what you asked for next to the agent's new take and draft, ready for you to decide again.

   ![A reworked item after the app reopens, showing the note you sent the agent](docs/screenshots/reworked-light.png)

4. Once you approve, the agent pushes the fixes and posts your replies.

## How it works

The skill drives a small CLI at `skills/address-pr-review/app/cli.mjs`. It's also published to npm, so you can run it without the skill, e.g. `npx @srtfisher/address-pr-review feedback --pr 482`:

- `feedback` prints the PR's open feedback as JSON for the agent.
- `open <drafts.json>` starts the local app on `127.0.0.1` with a random port and session token, and opens your browser (`--no-browser` to skip that). `--session <dir>` reopens an earlier session for the next round, keeping your choices.
- `wait <session>` blocks until you finish a round (exit 3 means still waiting, so agents with tool timeouts can poll). The round ends `approved`, `revise`, or `canceled`.
- `post <session>` posts the replies you approved, byte for byte from the app's saved state. The agent runs it only after pushing the fixes.

Inline threads get in-thread replies. Top-level comments, review bodies, and the general comment post as new PR comments, since GitHub can't thread those.

### GitLab

The same flow works for GitLab merge requests through `glab`. `feedback` picks GitLab when `--pr` is a merge request URL (`https://gitlab.com/group/sub/project/-/merge_requests/12`), when `--pr` is `!12`, or when `--pr` is a plain number or left out and the `origin` remote is on GitLab (its host has `gitlab` in the name, or `glab` is logged in to it). The PR in the output carries `"provider": "gitlab"` and the `"host"` of the merge request URL; keep both in the drafts file so `open` and `post` use GitLab, on that instance, too. Inline threads show the code of the diff version the discussion was made on, a comment on a deleted line shows that line, and a discussion on code a later push changed is marked outdated. Resolvable discussions are threads (replies go in the discussion, and "Resolve thread" resolves it), other notes are comments, and there are no review bodies.

## Development

```sh
npm install
npm test
npm run dev    # build, then open the app on the synthetic fixture (posts nothing)
```

`npm run build` writes the UI and the bundled CLI into `skills/address-pr-review/app/`, which is committed so installs work without a build. CI fails if it's out of date. The fixture is generated by `node test/fixtures/generate.ts`, and the screenshots above are taken from it.

To release, rename the `## Unreleased` heading in `CHANGELOG.md` to the new version and commit it (`npm version` refuses a dirty tree), then run `npm version <patch|minor|major> -m "Release %s"` to bump `package.json` and create the matching tag, then `git push origin main --follow-tags`. The release workflow runs the checks, publishes to npm through trusted publishing, and creates the GitHub release.
