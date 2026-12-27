import { describe, expect, test } from 'bun:test';
import type { JsonValue } from '@openchamber/sdk';
import { BitbucketHttpError, createGet, parseTarget, type Get } from './bitbucket.ts';
import { checkWait, QUIET_LIMIT_MS, startWait } from './waits.ts';

// A fake Bitbucket: answers by path, so each test sets only what it reads.
type Routes = Record<string, unknown | (() => unknown)>;
const fakeGet = (routes: Routes): Get => async <T>(path: string) => {
  const key = Object.keys(routes).find((route) => path.endsWith(route));
  if (!key) throw new BitbucketHttpError(404, `no route ${path}`);
  const value = routes[key];
  const answer = typeof value === 'function' ? (value as () => unknown)() : value;
  if (answer instanceof Error) throw answer;
  return answer as T;
};

const PR_URL = 'https://bitbucket.org/acme/app/pull-requests/7';
const HEAD = 'a'.repeat(40);
const pr = (over: Record<string, unknown> = {}) => ({
  state: 'OPEN',
  draft: false,
  title: 'Add login',
  comment_count: 0,
  source: { commit: { hash: HEAD } },
  participants: [],
  links: { html: { href: PR_URL } },
  ...over,
});
const statuses = (...states: string[]) => ({
  values: states.map((state, index) => ({ key: `k${index}`, name: `Build ${index}`, state, url: `https://ci/${index}` })),
});
const deps = (routes: Routes, now = 1_000) => ({ get: fakeGet(routes), now: () => now });

describe('parseTarget', () => {
  test('reads pull request and commit addresses', () => {
    expect(parseTarget(`${PR_URL}/diff`)).toEqual({ workspace: 'acme', slug: 'app', pr: 7 });
    expect(parseTarget('https://bitbucket.org/Acme/App/commits/ABCDEF1')).toEqual({ workspace: 'acme', slug: 'app', commit: 'abcdef1' });
    expect(parseTarget('https://github.com/acme/app/pull/7')).toBeNull();
    expect(parseTarget('https://bitbucket.org/acme/app/pull-requests/x')).toBeNull();
  });
});

describe('createGet', () => {
  test('signs in with basic auth on api.bitbucket.org and throws on non-2xx', async () => {
    let seen: { url: string; auth: string | null } | null = null;
    const fetcher = (async (url: URL, init: RequestInit) => {
      seen = { url: String(url), auth: new Headers(init.headers).get('authorization') };
      return new Response('{"error":{"message":"nope"}}', { status: 403 });
    }) as unknown as typeof fetch;
    const get = createGet({ email: 'me@x.io', token: 't0k' }, fetcher);
    await expect(get('/user', { fields: 'uuid' })).rejects.toMatchObject({ status: 403, message: 'Bitbucket answered 403: nope' });
    expect(seen!.url).toBe('https://api.bitbucket.org/2.0/user?fields=uuid');
    expect(seen!.auth).toBe(`Basic ${Buffer.from('me@x.io:t0k').toString('base64')}`);
  });
});

describe('pipeline wait', () => {
  test('keeps waiting while CI runs, fires once it settles', async () => {
    let ci = statuses('INPROGRESS', 'SUCCESSFUL');
    const routes = { '/pullrequests/7': pr(), [`/commit/${HEAD}/statuses`]: () => ci };
    const start = await startWait('pipeline', deps(routes), { url: PR_URL });
    expect(start).toMatchObject({ ok: true, label: 'acme/app#7' });
    const state = (start as { state: JsonValue }).state;

    const running = await checkWait('pipeline', deps(routes), { url: PR_URL }, state);
    expect(running).toMatchObject({ fired: false });

    ci = statuses('FAILED', 'SUCCESSFUL');
    const done = await checkWait('pipeline', deps(routes), { url: PR_URL }, (running as { state: JsonValue }).state);
    expect(done).toMatchObject({ fired: true });
    const summary = (done as { summary: string }).summary;
    expect(summary).toContain('FAILED');
    expect(summary).toContain('Build 0: FAILED https://ci/0');
    expect(summary.length).toBeLessThanOrEqual(2000);
  });

  test('ignores an older head until the pushed commit arrives', async () => {
    const routes = { '/pullrequests/7': pr(), [`/commit/${HEAD}/statuses`]: statuses('SUCCESSFUL') };
    const args = { url: PR_URL, commit: 'b'.repeat(12) };
    const answer = await checkWait('pipeline', deps(routes), args, { h: null, since: 1_000 });
    expect(answer).toMatchObject({ fired: false });
    const late = await checkWait('pipeline', deps(routes, 1_000 + QUIET_LIMIT_MS + 1), args, { h: null, since: 1_000 });
    expect(late).toMatchObject({ fired: true });
    expect((late as { summary: string }).summary).toContain('did not reach the pull request');
  });

  test('gives up after the quiet limit when no status ever appears', async () => {
    const routes = { '/pullrequests/7': pr(), [`/commit/${HEAD}/statuses`]: statuses() };
    expect(await checkWait('pipeline', deps(routes, 2_000), { url: PR_URL }, { h: HEAD, since: 1_000 })).toMatchObject({ fired: false });
    const late = await checkWait('pipeline', deps(routes, 1_000 + QUIET_LIMIT_MS + 1), { url: PR_URL }, { h: HEAD, since: 1_000 });
    expect((late as { summary: string }).summary).toContain('No build status appeared');
  });

  test('refuses a bad address and an unreadable pull request at start', async () => {
    expect(await startWait('pipeline', deps({}), { url: 'https://example.com' })).toMatchObject({ ok: false });
    const missing = await startWait('pipeline', deps({}), { url: PR_URL });
    expect((missing as { error: string }).error).toContain('was not found');
  });

  test('keeps waiting on a server error, slows down on 429, ends on 401', async () => {
    const failing = (status: number) => deps({ '/pullrequests/7': new BitbucketHttpError(status, `Bitbucket answered ${status}`) });
    const state = { h: null, since: 1_000 };
    expect(await checkWait('pipeline', failing(502), { url: PR_URL }, state)).toBe('transient');
    expect(await checkWait('pipeline', failing(429), { url: PR_URL }, state)).toBe('rate-limited');
    const refused = await checkWait('pipeline', failing(401), { url: PR_URL }, state);
    expect((refused as { summary: string }).summary).toContain('refused the email and token');
    const network = deps({ '/pullrequests/7': new TypeError('fetch failed') });
    expect(await checkWait('pipeline', network, { url: PR_URL }, state)).toBe('transient');
  });
});

describe('pull-request wait', () => {
  const ALICE = { uuid: '{alice}', display_name: 'Alice' };
  const routesFor = (current: Record<string, unknown>, ci = statuses('SUCCESSFUL')) => ({
    '/pullrequests/7': pr(current),
    [`/commit/${HEAD}/statuses`]: ci,
    '/pullrequests/7/comments': { values: [{ user: { display_name: 'Bob' }, content: { raw: 'Please   rename\nthis' }, inline: { path: 'src/a.ts' } }] },
  });

  const started = async (current: Record<string, unknown> = {}, ci = statuses('SUCCESSFUL')) => {
    const start = await startWait('pull-request', deps(routesFor(current, ci)), { url: PR_URL });
    expect(start).toMatchObject({ ok: true });
    return (start as { state: JsonValue }).state;
  };

  test('stays quiet when nothing changed', async () => {
    const state = await started();
    expect(await checkWait('pull-request', deps(routesFor({})), { url: PR_URL }, state)).toMatchObject({ fired: false });
  });

  test('fires on merge', async () => {
    const state = await started();
    const answer = await checkWait('pull-request', deps(routesFor({ state: 'MERGED', closed_by: { display_name: 'Dana' }, merge_commit: { hash: 'c'.repeat(40) } })), { url: PR_URL }, state);
    expect((answer as { summary: string }).summary).toContain(`Merged by Dana, merge commit ${'c'.repeat(12)}.`);
  });

  test('fires on an approval and on a new comment with its excerpt', async () => {
    const state = await started();
    const answer = await checkWait(
      'pull-request',
      deps(routesFor({ participants: [{ user: ALICE, approved: true, state: 'approved' }], comment_count: 1 })),
      { url: PR_URL },
      state,
    );
    const summary = (answer as { summary: string }).summary;
    expect(summary).toContain('Approved by Alice.');
    expect(summary).toContain('1 new comment:');
    expect(summary).toContain('- Bob (on src/a.ts): Please rename this');
  });

  test('fires when CI settles, not while it runs', async () => {
    const state = await started({}, statuses('INPROGRESS'));
    expect(await checkWait('pull-request', deps(routesFor({}, statuses('INPROGRESS'))), { url: PR_URL }, state)).toMatchObject({ fired: false });
    const answer = await checkWait('pull-request', deps(routesFor({}, statuses('FAILED'))), { url: PR_URL }, state);
    expect((answer as { summary: string }).summary).toContain('FAILED');
  });

  test('refuses a closed pull request and a commit address at start', async () => {
    expect(await startWait('pull-request', deps(routesFor({ state: 'MERGED' })), { url: PR_URL })).toMatchObject({ ok: false });
    expect(await startWait('pull-request', deps({}), { url: `https://bitbucket.org/acme/app/commits/${HEAD}` })).toMatchObject({ ok: false });
  });

  test('keeps its state within the host limit', async () => {
    const participants = Array.from({ length: 200 }, (_, index) => ({ user: { uuid: `{${'u'.repeat(30)}${index}}`, display_name: `U${index}` }, approved: true }));
    const state = await started({ participants });
    expect(JSON.stringify(state).length).toBeLessThanOrEqual(4096);
  });
});
