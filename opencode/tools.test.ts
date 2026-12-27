import { describe, expect, test } from 'bun:test';
import { BitbucketApiError, createApi } from './client.ts';
import plugin from './main.ts';
import { describeError, repository, TEXT_LIMIT, ToolInputError, TOOLS } from './tools.ts';

type Call = { url: URL; method: string; headers: Record<string, string>; body?: unknown };

const fakeFetch = (answer: (call: Call) => { status?: number; body: unknown }) => {
  const calls: Call[] = [];
  const fetcher = (async (input: URL, init: RequestInit) => {
    const call: Call = {
      url: input,
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string>,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const { status = 200, body } = answer(call);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, api: createApi({ email: 'me@example.com', token: 'secret' }, fetcher) };
};

const tool = (name: string) => {
  const found = TOOLS.find((item) => item.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
};

describe('repository', () => {
  test('uses the default workspace, an explicit one, or workspace/slug', () => {
    expect(repository({ repo_slug: 'api' }, 'team')).toBe('/repositories/team/api');
    expect(repository({ repo_slug: 'api', workspace: 'other' }, 'team')).toBe('/repositories/other/api');
    expect(repository({ repo_slug: 'other/api' }, 'team')).toBe('/repositories/other/api');
  });

  test('asks for a workspace when none is known', () => {
    expect(() => repository({ repo_slug: 'api' }, '')).toThrow(ToolInputError);
  });
});

describe('tools', () => {
  test('keep the names of the MCP tools they replace', () => {
    expect(TOOLS.map((item) => item.name).sort()).toEqual([
      'add_pr_comment',
      'create_pull_request',
      'get_branch',
      'get_commit_statuses',
      'get_pipeline',
      'get_pipeline_logs',
      'get_pr_diff',
      'get_pull_request',
      'get_repository',
      'list_branches',
      'list_pipelines',
      'list_pr_comments',
      'list_pull_requests',
    ]);
    for (const item of TOOLS) {
      const input = item.input as { required: string[]; properties: Record<string, unknown> };
      for (const key of input.required) expect(input.properties[key]).toBeDefined();
    }
  });

  test('requests carry Basic auth for email and token', async () => {
    const { calls, api } = fakeFetch(() => ({ body: { name: 'api', mainbranch: { name: 'main' } } }));
    const result = await tool('get_repository').run({ repo_slug: 'api' }, { api, workspace: 'team' });
    expect(result).toMatchObject({ name: 'api', main_branch: 'main' });
    expect(calls[0]?.headers.authorization).toBe(`Basic ${btoa('me@example.com:secret')}`);
    expect(calls[0]?.url.toString()).toBe('https://api.bitbucket.org/2.0/repositories/team/api');
  });

  test('list_pull_requests filters by source branch', async () => {
    const { calls, api } = fakeFetch(() => ({ body: { values: [{ id: 7, title: 'Fix', source: { branch: { name: 'fix/a' } } }] } }));
    const result = await tool('list_pull_requests').run({ repo_slug: 'api', source_branch: 'fix/a', limit: 500 }, { api, workspace: 'team' });
    expect(result).toEqual({ pull_requests: [expect.objectContaining({ id: 7, source_branch: 'fix/a' })] });
    const url = calls[0]!.url;
    expect(url.pathname).toBe('/2.0/repositories/team/api/pullrequests');
    expect(url.searchParams.get('q')).toBe('source.branch.name="fix/a"');
    expect(url.searchParams.get('state')).toBe('OPEN');
    expect(url.searchParams.get('pagelen')).toBe('50');
  });

  test('create_pull_request closes the source branch by default and leaves the destination to Bitbucket', async () => {
    const { calls, api } = fakeFetch(() => ({ status: 201, body: { id: 3, title: 'T' } }));
    await tool('create_pull_request').run({ repo_slug: 'api', title: 'T', source_branch: 'feature/x', description: 'Body' }, { api, workspace: 'team' });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.body).toEqual({ title: 'T', description: 'Body', source: { branch: { name: 'feature/x' } }, close_source_branch: true });
  });

  test('add_pr_comment writes an inline comment', async () => {
    const { calls, api } = fakeFetch(() => ({ status: 201, body: { id: 11 } }));
    const result = await tool('add_pr_comment').run({ repo_slug: 'api', pr_id: '4', content: 'Look', file_path: 'a.ts', line: 9 }, { api, workspace: 'team' });
    expect(result).toMatchObject({ pr_id: 4, id: 11 });
    expect(calls[0]?.url.pathname).toBe('/2.0/repositories/team/api/pullrequests/4/comments');
    expect(calls[0]?.body).toEqual({ content: { raw: 'Look' }, inline: { path: 'a.ts', to: 9 } });
  });

  test('get_branch keeps the slashes of a branch name', async () => {
    const { calls, api } = fakeFetch(() => ({ body: { name: 'feature/x', target: { hash: 'abc' } } }));
    await tool('get_branch').run({ repo_slug: 'api', branch_name: 'feature/x' }, { api, workspace: 'team' });
    expect(calls[0]?.url.pathname).toBe('/2.0/repositories/team/api/refs/branches/feature/x');
  });

  test('get_pipeline_logs lists steps, then keeps the end of a long log', async () => {
    const { calls, api } = fakeFetch((call) =>
      call.url.pathname.endsWith('/log')
        ? { body: `${'x'.repeat(TEXT_LIMIT)}FAILED` }
        : { body: { values: [{ uuid: '{s1}', name: 'Test', state: { name: 'COMPLETED', result: { name: 'FAILED' } } }] } },
    );
    const steps = await tool('get_pipeline_logs').run({ repo_slug: 'api', pipeline_uuid: 'p1' }, { api, workspace: 'team' });
    expect(steps).toMatchObject({ steps: [{ uuid: '{s1}', result: 'FAILED' }] });
    expect(calls[0]?.url.pathname).toBe(`/2.0/repositories/team/api/pipelines/${encodeURIComponent('{p1}')}/steps/`);
    const log = (await tool('get_pipeline_logs').run({ repo_slug: 'api', pipeline_uuid: 'p1', step_uuid: '{s1}' }, { api, workspace: 'team' })) as {
      log: string;
      truncated: boolean;
    };
    expect(log.truncated).toBe(true);
    expect(log.log.endsWith('FAILED')).toBe(true);
    expect(log.log.length).toBe(TEXT_LIMIT);
  });

  test('a missing argument names itself', async () => {
    const { api } = fakeFetch(() => ({ body: {} }));
    await expect(tool('get_pull_request').run({ repo_slug: 'api' }, { api, workspace: 'team' })).rejects.toThrow('pr_id');
  });
});

describe('errors', () => {
  test('a Bitbucket error carries its message and a hint', async () => {
    const { api } = fakeFetch(() => ({ status: 401, body: { error: { message: 'Unauthorized' } } }));
    const error = await tool('get_repository')
      .run({ repo_slug: 'api' }, { api, workspace: 'team' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BitbucketApiError);
    expect(describeError(error)).toContain('Bitbucket answered 401: Unauthorized');
    expect(describeError(error)).toContain('Settings → Extensions → Bitbucket');
  });
});

describe('plugin', () => {
  const load = async (options: Record<string, unknown>) => {
    const added: Array<{ name: string; options: unknown; execute: (input: unknown, context: object) => Promise<{ content: string }> }> = [];
    const namespaces: string[] = [];
    await plugin.setup({
      options,
      tool: {
        transform: async (edit) =>
          edit({ namespace: ({ name }) => namespaces.push(name), add: (item) => added.push(item as (typeof added)[number]) }),
      },
    });
    return { added, namespaces };
  };

  test('registers every tool behind Code Mode in the bitbucket namespace', async () => {
    const { added, namespaces } = await load({ email: 'me@example.com', token: 'secret' });
    expect(namespaces).toEqual(['bitbucket']);
    expect(added).toHaveLength(TOOLS.length);
    for (const item of added) expect(item.options).toEqual({ namespace: 'bitbucket', codemode: true });
  });

  test('answers with setup instructions until credentials are set', async () => {
    const { added } = await load({});
    const answer = await added[0]!.execute({ repo_slug: 'api' }, {});
    expect(JSON.parse(answer.content).error).toContain('Settings → Extensions → Bitbucket');
  });
});
