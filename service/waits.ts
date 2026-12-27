import type { GuestWaitArgs, JsonValue } from '@openchamber/sdk';
import {
  BitbucketHttpError,
  ciState,
  readLatestComments,
  readPullRequest,
  readStatuses,
  parseTarget,
  targetLabel,
  type CiState,
  type CommitStatus,
  type Get,
  type PullRequest,
  type Target,
} from './bitbucket.ts';

// What the two waits watch and when they fire. The host keeps `state` between
// checks, so nothing here is stored by the service itself.

export const WAIT_TYPES = ['pipeline', 'pull-request'] as const;
export type WaitType = (typeof WAIT_TYPES)[number];
export const isWaitType = (type: string): type is WaitType => (WAIT_TYPES as readonly string[]).includes(type);

/** How long a pipeline wait sits on a commit with no build status, or on a PR whose head never reaches `commit`. */
export const QUIET_LIMIT_MS = 30 * 60_000;

const SUMMARY_MAX = 2_000;
const LABEL_MAX = 80;
const EXCERPT_MAX = 300;
const REVIEWERS_KEPT = 60;

export type StartAnswer = { ok: true; state: JsonValue; label: string } | { ok: false; error: string };
/** `transient`: skip this wait this time; `rate-limited`: Bitbucket asked to slow down, fail the whole check. */
export type CheckAnswer = { fired: false; state: JsonValue } | { fired: true; summary: string } | 'transient' | 'rate-limited';

type Deps = { get: Get; now: () => number };

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const shortHash = (hash: string) => hash.slice(0, 12);
const sameCommit = (a: string, b: string) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x.startsWith(y) || y.startsWith(x);
};
const minutes = (ms: number) => Math.round(ms / 60_000);

const readTarget = (args: GuestWaitArgs): Target | string => {
  const url = typeof args.url === 'string' ? args.url : '';
  return parseTarget(url) ?? `Not a Bitbucket Cloud pull request or commit address: ${cut(url, 200)}`;
};

const readCommitArg = (args: GuestWaitArgs): string | null | Error => {
  if (args.commit === undefined || args.commit === '') return null;
  const commit = String(args.commit).trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(commit) ? commit : new Error(`commit must be a 7 to 40 character hex hash, got ${cut(commit, 60)}`);
};

const describeFailure = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A start that Bitbucket refused tells the agent why; the wait is not taken. */
const startFailure = (target: Target, error: unknown): StartAnswer => {
  if (error instanceof BitbucketHttpError && error.status === 404) {
    return { ok: false, error: `${targetLabel(target)} was not found, or the token in Settings → Extensions → Bitbucket cannot read it` };
  }
  return { ok: false, error: `Could not read ${targetLabel(target)}: ${describeFailure(error)}` };
};

/** A check that fails: keep waiting on what may pass, end the wait on what will not. */
const checkFailure = (target: Target, error: unknown): CheckAnswer => {
  if (!(error instanceof BitbucketHttpError)) return 'transient';
  if (error.status === 429) return 'rate-limited';
  if (error.status >= 500) return 'transient';
  if (error.status === 401 || error.status === 403) {
    return { fired: true, summary: `Stopped watching ${targetLabel(target)}: Bitbucket refused the email and token set in Settings → Extensions → Bitbucket (${error.message}).` };
  }
  if (error.status === 404) return { fired: true, summary: `Stopped watching ${targetLabel(target)}: Bitbucket no longer finds it (404).` };
  return { fired: true, summary: `Stopped watching ${targetLabel(target)}: ${error.message}.` };
};

const statusLines = (statuses: CommitStatus[]) =>
  statuses.map((status) => `- ${cut(oneLine(status.name || status.key), 120)}: ${status.state}${status.url ? ` ${status.url}` : ''}`);

// ---------------------------------------------------------------- pipeline

type PipelineState = { h: string | null; since: number };

const readPipelineState = (state: JsonValue, now: number): PipelineState => {
  const value = state as Partial<PipelineState> | null;
  return {
    h: typeof value?.h === 'string' ? value.h : null,
    since: typeof value?.since === 'number' ? value.since : now,
  };
};

const startPipeline = async ({ get, now }: Deps, args: GuestWaitArgs): Promise<StartAnswer> => {
  const target = readTarget(args);
  if (typeof target === 'string') return { ok: false, error: target };
  const commit = readCommitArg(args);
  if (commit instanceof Error) return { ok: false, error: commit.message };
  try {
    if ('pr' in target) await readPullRequest(get, target);
    else await readStatuses(get, target, target.commit);
  } catch (error) {
    return startFailure(target, error);
  }
  const label = commit && 'pr' in target ? `${targetLabel(target)} @${shortHash(commit)}` : targetLabel(target);
  return { ok: true, state: { h: null, since: now() }, label: cut(label, LABEL_MAX) };
};

const checkPipeline = async ({ get, now }: Deps, args: GuestWaitArgs, raw: JsonValue): Promise<CheckAnswer> => {
  const target = readTarget(args);
  if (typeof target === 'string') return { fired: true, summary: target };
  const expected = readCommitArg(args);
  const state = readPipelineState(raw, now());
  try {
    let head: string;
    let pr: PullRequest | null = null;
    if ('pr' in target) {
      pr = await readPullRequest(get, target);
      const hash = pr.source?.commit?.hash;
      if (!hash) return { fired: true, summary: `${targetLabel(target)} has no source commit to watch.` };
      head = hash;
      if (expected && !(expected instanceof Error) && !sameCommit(head, expected)) {
        if (now() - state.since > QUIET_LIMIT_MS) {
          return { fired: true, summary: `${targetLabel(target)} head is still ${shortHash(head)}: commit ${shortHash(expected)} did not reach the pull request within ${minutes(QUIET_LIMIT_MS)} minutes.` };
        }
        return { fired: false, state: { h: null, since: state.since } };
      }
    } else {
      head = target.commit;
    }

    const since = head === state.h ? state.since : now();
    const statuses = await readStatuses(get, target, head);
    const ci = ciState(statuses);
    if (ci === null) {
      if (now() - since > QUIET_LIMIT_MS) {
        return { fired: true, summary: `No build status appeared on ${targetLabel(target)} commit ${shortHash(head)} within ${minutes(QUIET_LIMIT_MS)} minutes: the repository may have no pipeline for this branch.` };
      }
      return { fired: false, state: { h: head, since } };
    }
    if (ci === 'running') return { fired: false, state: { h: head, since } };

    const lines = [
      `CI finished on ${targetLabel(target)}${pr ? ` "${cut(oneLine(pr.title), 120)}"` : ''}, commit ${shortHash(head)}: ${ci.toUpperCase()}.`,
      ...statusLines(statuses),
    ];
    if (pr && pr.state !== 'OPEN') lines.push(`The pull request is ${pr.state}.`);
    if (pr?.links?.html?.href) lines.push(`Pull request: ${pr.links.html.href}`);
    return { fired: true, summary: cut(lines.join('\n'), SUMMARY_MAX) };
  } catch (error) {
    return checkFailure(target, error);
  }
};

// ------------------------------------------------------------ pull request

type Review = 'a' | 'c';
type PullRequestState = { s: PullRequest['state']; d: boolean; h: string | null; c: number; r: Record<string, Review>; ci: CiState | null };

const reviewsOf = (pr: PullRequest) => {
  const reviews: Record<string, Review> = {};
  for (const participant of pr.participants ?? []) {
    const uuid = participant.user?.uuid;
    if (!uuid || Object.keys(reviews).length >= REVIEWERS_KEPT) continue;
    if (participant.approved) reviews[uuid] = 'a';
    else if (participant.state === 'changes_requested') reviews[uuid] = 'c';
  }
  return reviews;
};

const snapshot = (pr: PullRequest, ci: CiState | null): PullRequestState => ({
  s: pr.state,
  d: Boolean(pr.draft),
  h: pr.source?.commit?.hash ?? null,
  c: pr.comment_count ?? 0,
  r: reviewsOf(pr),
  ci,
});

const readPullRequestState = (state: JsonValue): PullRequestState | null => {
  const value = state as Partial<PullRequestState> | null;
  if (!value || typeof value.s !== 'string' || typeof value.c !== 'number' || typeof value.r !== 'object' || value.r === null) return null;
  return { s: value.s, d: Boolean(value.d), h: typeof value.h === 'string' ? value.h : null, c: value.c, r: value.r, ci: value.ci ?? null };
};

const headStatuses = async (get: Get, target: Target, pr: PullRequest) => {
  const head = pr.source?.commit?.hash;
  return head ? readStatuses(get, target, head) : [];
};

const startPullRequest = async ({ get }: Deps, args: GuestWaitArgs): Promise<StartAnswer> => {
  const target = readTarget(args);
  if (typeof target === 'string') return { ok: false, error: target };
  if (!('pr' in target)) return { ok: false, error: 'pull-request needs a pull request address; use pipeline to wait on a commit' };
  try {
    const pr = await readPullRequest(get, target);
    if (pr.state !== 'OPEN') return { ok: false, error: `${targetLabel(target)} is already ${pr.state}; there is nothing to wait for` };
    const statuses = await headStatuses(get, target, pr);
    return { ok: true, state: snapshot(pr, ciState(statuses)), label: targetLabel(target) };
  } catch (error) {
    return startFailure(target, error);
  }
};

const nameOf = (pr: PullRequest, uuid: string) =>
  oneLine(pr.participants?.find((participant) => participant.user?.uuid === uuid)?.user?.display_name ?? 'a reviewer');

const checkPullRequest = async ({ get }: Deps, args: GuestWaitArgs, raw: JsonValue): Promise<CheckAnswer> => {
  const target = readTarget(args);
  if (typeof target === 'string') return { fired: true, summary: target };
  if (!('pr' in target)) return { fired: true, summary: 'pull-request needs a pull request address.' };
  try {
    const pr = await readPullRequest(get, target);
    const statuses = await headStatuses(get, target, pr);
    const next = snapshot(pr, ciState(statuses));
    const previous = readPullRequestState(raw);
    if (!previous) return { fired: false, state: next };

    const lines: string[] = [];
    if (next.s !== previous.s) {
      if (next.s === 'MERGED') {
        const by = pr.closed_by?.display_name ? ` by ${oneLine(pr.closed_by.display_name)}` : '';
        const commit = pr.merge_commit?.hash ? `, merge commit ${shortHash(pr.merge_commit.hash)}` : '';
        lines.push(`Merged${by}${commit}.`);
      } else if (next.s === 'DECLINED') {
        lines.push(`Declined${pr.closed_by?.display_name ? ` by ${oneLine(pr.closed_by.display_name)}` : ''}.`);
      } else {
        lines.push(`State changed from ${previous.s} to ${next.s}.`);
      }
    }
    if (next.d !== previous.d) lines.push(next.d ? 'Turned back into a draft.' : 'Marked ready for review.');

    for (const uuid of new Set([...Object.keys(previous.r), ...Object.keys(next.r)])) {
      const [was, now] = [previous.r[uuid], next.r[uuid]];
      if (was === now) continue;
      const name = nameOf(pr, uuid);
      if (now === 'a') lines.push(`Approved by ${name}.`);
      else if (now === 'c') lines.push(`Changes requested by ${name}.`);
      else lines.push(was === 'a' ? `${name} withdrew their approval.` : `${name} withdrew their request for changes.`);
    }

    if (next.c > previous.c) {
      const added = next.c - previous.c;
      lines.push(`${added} new comment${added === 1 ? '' : 's'}:`);
      const comments = await readLatestComments(get, target, Math.min(added, 5)).catch(() => []);
      for (const comment of comments) {
        const where = comment.inline?.path ? ` (on ${cut(comment.inline.path, 100)})` : '';
        lines.push(`- ${oneLine(comment.user?.display_name ?? 'someone')}${where}: ${cut(oneLine(comment.content?.raw ?? ''), EXCERPT_MAX)}`);
      }
    }

    const ciSettled = next.ci === 'passed' || next.ci === 'failed' || next.ci === 'stopped';
    if (ciSettled && (next.ci !== previous.ci || next.h !== previous.h)) {
      lines.push(`CI on commit ${next.h ? shortHash(next.h) : '?'}${next.h !== previous.h ? ' (new head)' : ''}: ${next.ci!.toUpperCase()}.`);
      lines.push(...statusLines(statuses.filter((status) => status.state !== 'SUCCESSFUL')));
    }

    if (lines.length === 0) return { fired: false, state: next };
    const header = `${targetLabel(target)} "${cut(oneLine(pr.title), 120)}"${pr.links?.html?.href ? ` ${pr.links.html.href}` : ''}:`;
    return { fired: true, summary: cut([header, ...lines].join('\n'), SUMMARY_MAX) };
  } catch (error) {
    return checkFailure(target, error);
  }
};

export const startWait = (type: WaitType, deps: Deps, args: GuestWaitArgs) =>
  type === 'pipeline' ? startPipeline(deps, args) : startPullRequest(deps, args);

export const checkWait = (type: WaitType, deps: Deps, args: GuestWaitArgs, state: JsonValue) =>
  type === 'pipeline' ? checkPipeline(deps, args, state) : checkPullRequest(deps, args, state);
