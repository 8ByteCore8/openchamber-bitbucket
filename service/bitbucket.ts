// The service's own way to Bitbucket. The panel goes through host.request and
// the integration token, which the host never hands to a process, so the
// service signs in with the email and token from Settings → Extensions.

export const API_ORIGIN = 'https://api.bitbucket.org';
const REQUEST_TIMEOUT_MS = 4_000;

export class BitbucketHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export type Get = <T>(path: string, query?: Record<string, string>) => Promise<T>;

export type Credentials = { email: string; token: string };

const readError = (status: number, body: string) => {
  try {
    const message = (JSON.parse(body) as { error?: { message?: string } }).error?.message;
    if (message) return `Bitbucket answered ${status}: ${message}`;
  } catch {
    // not JSON
  }
  return `Bitbucket answered ${status}`;
};

/** GET on api.bitbucket.org/2.0; a non-2xx answer throws BitbucketHttpError, a dead network the fetch error. */
export const createGet = (credentials: Credentials, fetcher: typeof fetch = fetch): Get => {
  const authorization = `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString('base64')}`;
  return async <T>(path: string, query: Record<string, string> = {}) => {
    const url = new URL(`/2.0${path}`, API_ORIGIN);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const response = await fetcher(url, {
      headers: { authorization, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.text();
    if (response.status < 200 || response.status >= 300) throw new BitbucketHttpError(response.status, readError(response.status, body));
    return JSON.parse(body) as T;
  };
};

export type Target = { workspace: string; slug: string } & ({ pr: number } | { commit: string });

/** `https://bitbucket.org/ws/repo/pull-requests/42[/...]` or `https://bitbucket.org/ws/repo/commits/<hash>`. */
export const parseTarget = (url: string): Target | null => {
  const match = /^https:\/\/(?:www\.)?bitbucket\.org\/([^/\s?#]+)\/([^/\s?#]+)\/(pull-requests|commits)\/([^/\s?#]+)(?:[/?#]\S*)?$/i.exec(url.trim());
  if (!match?.[1] || !match[2] || !match[4]) return null;
  const repo = { workspace: match[1].toLowerCase(), slug: match[2].toLowerCase() };
  if (match[3]?.toLowerCase() === 'pull-requests') {
    return /^\d{1,9}$/.test(match[4]) ? { ...repo, pr: Number(match[4]) } : null;
  }
  return /^[0-9a-f]{7,40}$/i.test(match[4]) ? { ...repo, commit: match[4].toLowerCase() } : null;
};

export const repoPath = (target: Target) =>
  `/repositories/${encodeURIComponent(target.workspace)}/${encodeURIComponent(target.slug)}`;

export const targetLabel = (target: Target) =>
  'pr' in target ? `${target.workspace}/${target.slug}#${target.pr}` : `${target.workspace}/${target.slug}@${target.commit.slice(0, 12)}`;

export type CommitStatus = { key: string; name?: string; state: 'SUCCESSFUL' | 'FAILED' | 'INPROGRESS' | 'STOPPED'; url?: string };

export type PullRequest = {
  state: 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED';
  draft?: boolean;
  title: string;
  comment_count?: number;
  source?: { commit?: { hash: string } };
  participants?: Array<{ user?: { uuid?: string; display_name?: string }; approved?: boolean; state?: string | null }>;
  merge_commit?: { hash: string } | null;
  closed_by?: { display_name?: string } | null;
  links?: { html?: { href?: string } };
};

export type Comment = { user?: { display_name?: string }; content?: { raw?: string }; deleted?: boolean; inline?: { path?: string } };

const PR_FIELDS = [
  'state', 'draft', 'title', 'comment_count', 'source.commit.hash', 'merge_commit.hash', 'closed_by.display_name', 'links.html.href',
  'participants.user.uuid', 'participants.user.display_name', 'participants.approved', 'participants.state',
].join(',');

export const readPullRequest = (get: Get, target: Target & { pr: number }) =>
  get<PullRequest>(`${repoPath(target)}/pullrequests/${target.pr}`, { fields: PR_FIELDS });

export const readStatuses = async (get: Get, target: Target, commit: string) => {
  const page = await get<{ values: CommitStatus[] }>(`${repoPath(target)}/commit/${encodeURIComponent(commit)}/statuses`, {
    pagelen: '50',
    fields: 'values.key,values.name,values.state,values.url',
  });
  return page.values;
};

/** The newest `count` comments, newest first. */
export const readLatestComments = async (get: Get, target: Target & { pr: number }, count: number) => {
  const page = await get<{ values: Comment[] }>(`${repoPath(target)}/pullrequests/${target.pr}/comments`, {
    sort: '-created_on',
    pagelen: String(Math.min(Math.max(count, 1), 10)),
    fields: 'values.user.display_name,values.content.raw,values.deleted,values.inline.path',
  });
  return page.values.filter((comment) => !comment.deleted);
};

export type CiState = 'passed' | 'failed' | 'running' | 'stopped';

/** One state for a commit's statuses, worst first; null when it has none. */
export const ciState = (statuses: CommitStatus[]): CiState | null => {
  if (statuses.length === 0) return null;
  if (statuses.some((status) => status.state === 'FAILED')) return 'failed';
  if (statuses.some((status) => status.state === 'INPROGRESS')) return 'running';
  if (statuses.some((status) => status.state === 'STOPPED')) return 'stopped';
  return 'passed';
};
