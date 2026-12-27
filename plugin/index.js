// opencode/client.ts
var API_ORIGIN = "https://api.bitbucket.org";
var REQUEST_TIMEOUT_MS = 30000;

class BitbucketApiError extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
var readError = (status, body) => {
  try {
    const message = JSON.parse(body).error;
    if (message?.message)
      return `Bitbucket answered ${status}: ${message.message}${message.detail ? ` (${message.detail})` : ""}`;
  } catch {}
  return `Bitbucket answered ${status}`;
};
var createApi = (credentials, fetcher = fetch) => {
  const authorization = `Basic ${btoa(`${credentials.email}:${credentials.token}`)}`;
  const send = async (method, path, accept, options) => {
    const url = new URL(`/2.0${path}`, API_ORIGIN);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined)
        url.searchParams.set(key, String(value));
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetcher(url, {
      method,
      headers: {
        authorization,
        accept,
        ...options.body === undefined ? {} : { "content-type": "application/json" }
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: "follow",
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    });
    const body = await response.text();
    if (response.status < 200 || response.status >= 300)
      throw new BitbucketApiError(response.status, readError(response.status, body));
    return body;
  };
  return {
    json: async (method, path, options = {}) => JSON.parse(await send(method, path, "application/json", options)),
    text: (path, options = {}) => send("GET", path, "text/plain", options)
  };
};

// opencode/tools.ts
var NAMESPACE = "bitbucket";
var TEXT_LIMIT = 50000;

class ToolInputError extends Error {
}
var describeError = (error) => {
  if (error instanceof ToolInputError)
    return error.message;
  if (error instanceof BitbucketApiError) {
    if (error.status === 401)
      return `${error.message}. Check the Atlassian email and API token in Settings → Extensions → Bitbucket.`;
    if (error.status === 403)
      return `${error.message}. The API token lacks a scope this call needs.`;
    if (error.status === 429)
      return `${error.message}. Bitbucket's hourly request limit is reached; try again later.`;
    return error.message;
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
    return "Bitbucket did not answer in time";
  return error instanceof Error ? error.message : String(error);
};
var string = (args, key) => {
  const value = args[key];
  if (typeof value === "string" && value.trim())
    return value.trim();
  if (typeof value === "number")
    return String(value);
  throw new ToolInputError(`${key} is required`);
};
var optionalString = (args, key) => {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
};
var integer = (args, key) => {
  const value = typeof args[key] === "string" ? Number(args[key]) : args[key];
  if (typeof value === "number" && Number.isInteger(value) && value > 0)
    return value;
  throw new ToolInputError(`${key} must be a positive whole number`);
};
var limit = (args, fallback, max = 100) => {
  const value = typeof args.limit === "string" ? Number(args.limit) : args.limit;
  if (typeof value !== "number" || !Number.isFinite(value))
    return fallback;
  return Math.min(Math.max(Math.trunc(value), 1), max);
};
var optionalBoolean = (args, key) => {
  const value = args[key];
  if (typeof value === "boolean")
    return value;
  if (value === "true")
    return true;
  if (value === "false")
    return false;
  return;
};
var repository = (args, defaultWorkspace) => {
  const slug = string(args, "repo_slug");
  const [first, second, ...rest] = slug.split("/");
  if (first && second && rest.length === 0)
    return `/repositories/${encodeURIComponent(first)}/${encodeURIComponent(second)}`;
  const workspace = optionalString(args, "workspace") ?? defaultWorkspace;
  if (!workspace)
    throw new ToolInputError("workspace is required: pass workspace, write repo_slug as workspace/repo, or set a default workspace in Settings → Extensions → Bitbucket");
  return `/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(slug)}`;
};
var braces = (uuid) => uuid.startsWith("{") ? uuid : `{${uuid}}`;
var branchPath = (name) => name.split("/").map(encodeURIComponent).join("/");
var quote = (value) => `"${value.replace(/["\\]/g, "")}"`;
var head = (text) => ({ text: text.slice(0, TEXT_LIMIT), truncated: text.length > TEXT_LIMIT, total_length: text.length });
var tail = (text) => ({ text: text.slice(-TEXT_LIMIT), truncated: text.length > TEXT_LIMIT, total_length: text.length });
var repoArgs = {
  repo_slug: { type: "string", description: "Repository slug, or workspace/slug" },
  workspace: { type: "string", description: "Workspace; defaults to the one set in the extension settings" }
};
var prArgs = { ...repoArgs, pr_id: { type: "integer", description: "Pull request ID" } };
var schema = (properties, required) => ({ type: "object", properties, required });
var pullRequestSummary = (pr) => ({
  id: pr.id,
  title: pr.title,
  state: pr.state,
  draft: pr.draft,
  author: pr.author?.display_name,
  source_branch: pr.source?.branch?.name,
  destination_branch: pr.destination?.branch?.name,
  url: pr.links?.html?.href,
  updated: pr.updated_on
});
var pipelineSummary = (pipeline) => ({
  uuid: pipeline.uuid,
  build_number: pipeline.build_number,
  state: pipeline.state?.name,
  result: pipeline.state?.result?.name,
  branch: pipeline.target?.ref_name,
  commit: pipeline.target?.commit?.hash,
  trigger: pipeline.trigger?.name,
  created: pipeline.created_on,
  completed: pipeline.completed_on,
  duration: pipeline.duration_in_seconds
});
var TOOLS = [
  {
    name: "get_repository",
    description: "Get a Bitbucket repository: main branch, project, visibility, address.",
    input: schema(repoArgs, ["repo_slug"]),
    run: async (args, { api, workspace, signal }) => {
      const repo = await api.json("GET", repository(args, workspace), { signal });
      return {
        name: repo.name,
        full_name: repo.full_name,
        private: repo.is_private,
        project: repo.project?.key,
        description: repo.description ?? "",
        main_branch: repo.mainbranch?.name,
        url: repo.links?.html?.href,
        updated: repo.updated_on
      };
    }
  },
  {
    name: "list_pull_requests",
    description: "List pull requests in a repository, newest first; optionally only those from one source branch.",
    input: schema({
      ...repoArgs,
      state: { type: "string", enum: ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"], description: "Default OPEN" },
      source_branch: { type: "string", description: "Only pull requests from this branch" },
      limit: { type: "integer", description: "Maximum results (default 20, max 50)" }
    }, ["repo_slug"]),
    run: async (args, { api, workspace, signal }) => {
      const requested = optionalString(args, "state")?.toUpperCase() ?? "OPEN";
      const state = ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"].includes(requested) ? requested : "OPEN";
      const source = optionalString(args, "source_branch");
      const page = await api.json("GET", `${repository(args, workspace)}/pullrequests`, {
        query: { state, pagelen: limit(args, 20, 50), sort: "-updated_on", q: source ? `source.branch.name=${quote(source)}` : undefined },
        signal
      });
      return { pull_requests: page.values.map(pullRequestSummary) };
    }
  },
  {
    name: "get_pull_request",
    description: "Get a pull request: state, branches, head commit, merge commit, reviewers and their approvals.",
    input: schema(prArgs, ["repo_slug", "pr_id"]),
    run: async (args, { api, workspace, signal }) => {
      const pr = await api.json("GET", `${repository(args, workspace)}/pullrequests/${integer(args, "pr_id")}`, { signal });
      return {
        ...pullRequestSummary(pr),
        description: pr.description ?? "",
        source_commit: pr.source?.commit?.hash,
        merge_commit: pr.merge_commit?.hash ?? null,
        close_source_branch: pr.close_source_branch,
        comment_count: pr.comment_count,
        task_count: pr.task_count,
        participants: (pr.participants ?? []).map((participant) => ({
          name: participant.user?.display_name,
          role: participant.role,
          approved: participant.approved,
          state: participant.state ?? null
        })),
        created: pr.created_on
      };
    }
  },
  {
    name: "get_pr_diff",
    description: `Get the diff of a pull request; cut at ${TEXT_LIMIT} characters.`,
    input: schema(prArgs, ["repo_slug", "pr_id"]),
    run: async (args, { api, workspace, signal }) => {
      const id = integer(args, "pr_id");
      const diff = head(await api.text(`${repository(args, workspace)}/pullrequests/${id}/diff`, { signal }));
      return { pr_id: id, diff: diff.text, truncated: diff.truncated, total_length: diff.total_length };
    }
  },
  {
    name: "list_pr_comments",
    description: "List comments on a pull request, oldest first, with the file and line of inline ones.",
    input: schema({ ...prArgs, limit: { type: "integer", description: "Maximum results (default 50, max 100)" } }, ["repo_slug", "pr_id"]),
    run: async (args, { api, workspace, signal }) => {
      const id = integer(args, "pr_id");
      const page = await api.json("GET", `${repository(args, workspace)}/pullrequests/${id}/comments`, { query: { pagelen: limit(args, 50) }, signal });
      return {
        pr_id: id,
        comments: page.values.filter((comment) => !comment.deleted).map((comment) => ({
          id: comment.id,
          author: comment.user?.display_name,
          content: comment.content?.raw ?? "",
          created: comment.created_on,
          reply_to: comment.parent?.id,
          inline: comment.inline ? { path: comment.inline.path, line: comment.inline.to ?? comment.inline.from } : undefined
        }))
      };
    }
  },
  {
    name: "add_pr_comment",
    description: "Add a comment to a pull request: a general one, or an inline one with file_path and line.",
    input: schema({
      ...prArgs,
      content: { type: "string", description: "Comment text, Markdown" },
      file_path: { type: "string", description: "File for an inline comment" },
      line: { type: "integer", description: "Line in the new version of file_path" }
    }, ["repo_slug", "pr_id", "content"]),
    run: async (args, { api, workspace, signal }) => {
      const id = integer(args, "pr_id");
      const path = optionalString(args, "file_path");
      const inline = path ? { path, ...args.line === undefined ? {} : { to: integer(args, "line") } } : undefined;
      const comment = await api.json("POST", `${repository(args, workspace)}/pullrequests/${id}/comments`, {
        body: { content: { raw: string(args, "content") }, ...inline ? { inline } : {} },
        signal
      });
      return { pr_id: id, id: comment.id, url: comment.links?.html?.href, inline };
    }
  },
  {
    name: "create_pull_request",
    description: "Create a pull request. Without destination_branch it targets the repository's main branch.",
    input: schema({
      ...repoArgs,
      title: { type: "string", description: "Title" },
      source_branch: { type: "string", description: "Branch to merge" },
      destination_branch: { type: "string", description: "Target branch; default the repository's main branch" },
      description: { type: "string", description: "Description, Markdown" },
      close_source_branch: { type: "boolean", description: "Delete the source branch after merge (default true)" }
    }, ["repo_slug", "title", "source_branch"]),
    run: async (args, { api, workspace, signal }) => {
      const destination = optionalString(args, "destination_branch");
      const pr = await api.json("POST", `${repository(args, workspace)}/pullrequests`, {
        body: {
          title: string(args, "title"),
          description: typeof args.description === "string" ? args.description : "",
          source: { branch: { name: string(args, "source_branch") } },
          ...destination ? { destination: { branch: { name: destination } } } : {},
          close_source_branch: optionalBoolean(args, "close_source_branch") ?? true
        },
        signal
      });
      return pullRequestSummary(pr);
    }
  },
  {
    name: "list_branches",
    description: "List branches in a repository, most recently changed first; optionally only names containing a text.",
    input: schema({
      ...repoArgs,
      name_contains: { type: "string", description: "Only branches whose name contains this" },
      limit: { type: "integer", description: "Maximum results (default 50, max 100)" }
    }, ["repo_slug"]),
    run: async (args, { api, workspace, signal }) => {
      const contains = optionalString(args, "name_contains");
      const page = await api.json("GET", `${repository(args, workspace)}/refs/branches`, {
        query: { pagelen: limit(args, 50), sort: "-target.date", q: contains ? `name~${quote(contains)}` : undefined },
        signal
      });
      return {
        branches: page.values.map((branch) => ({
          name: branch.name,
          commit: branch.target?.hash,
          message: branch.target?.message?.split(`
`)[0],
          date: branch.target?.date
        }))
      };
    }
  },
  {
    name: "get_branch",
    description: "Get a branch and its latest commit.",
    input: schema({ ...repoArgs, branch_name: { type: "string", description: "Branch name" } }, ["repo_slug", "branch_name"]),
    run: async (args, { api, workspace, signal }) => {
      const branch = await api.json("GET", `${repository(args, workspace)}/refs/branches/${branchPath(string(args, "branch_name"))}`, { signal });
      return {
        name: branch.name,
        latest_commit: {
          hash: branch.target?.hash,
          message: branch.target?.message ?? "",
          author: branch.target?.author?.raw,
          date: branch.target?.date
        }
      };
    }
  },
  {
    name: "list_pipelines",
    description: "List recent pipeline runs of a repository, newest first.",
    input: schema({ ...repoArgs, limit: { type: "integer", description: "Maximum results (default 10, max 100)" } }, ["repo_slug"]),
    run: async (args, { api, workspace, signal }) => {
      const page = await api.json("GET", `${repository(args, workspace)}/pipelines/`, {
        query: { pagelen: limit(args, 10), sort: "-created_on" },
        signal
      });
      return { pipelines: page.values.map(pipelineSummary) };
    }
  },
  {
    name: "get_pipeline",
    description: "Get one pipeline run: state, result, branch, commit, duration.",
    input: schema({ ...repoArgs, pipeline_uuid: { type: "string", description: "Pipeline UUID" } }, ["repo_slug", "pipeline_uuid"]),
    run: async (args, { api, workspace, signal }) => pipelineSummary(await api.json("GET", `${repository(args, workspace)}/pipelines/${encodeURIComponent(braces(string(args, "pipeline_uuid")))}`, { signal }))
  },
  {
    name: "get_pipeline_logs",
    description: `Without step_uuid, list a pipeline's steps with their state; with step_uuid, get that step's log (its last ${TEXT_LIMIT} characters).`,
    input: schema({
      ...repoArgs,
      pipeline_uuid: { type: "string", description: "Pipeline UUID" },
      step_uuid: { type: "string", description: "Step UUID from the steps list" }
    }, ["repo_slug", "pipeline_uuid"]),
    run: async (args, { api, workspace, signal }) => {
      const pipeline = `${repository(args, workspace)}/pipelines/${encodeURIComponent(braces(string(args, "pipeline_uuid")))}`;
      const step = optionalString(args, "step_uuid");
      if (!step) {
        const page = await api.json("GET", `${pipeline}/steps/`, { query: { pagelen: 100 }, signal });
        return {
          message: "Pass step_uuid to read that step’s log",
          steps: page.values.map((item) => ({
            uuid: item.uuid,
            name: item.name,
            state: item.state?.name,
            result: item.state?.result?.name,
            duration: item.duration_in_seconds
          }))
        };
      }
      const log = tail(await api.text(`${pipeline}/steps/${encodeURIComponent(braces(step))}/log`, { signal }));
      return { step_uuid: step, log: log.text || "(no log)", truncated: log.truncated, total_length: log.total_length };
    }
  },
  {
    name: "get_commit_statuses",
    description: "Get the build statuses (CI results) reported for a commit.",
    input: schema({
      ...repoArgs,
      commit: { type: "string", description: "Commit hash" },
      limit: { type: "integer", description: "Maximum results (default 20, max 100)" }
    }, ["repo_slug", "commit"]),
    run: async (args, { api, workspace, signal }) => {
      const commit = string(args, "commit");
      const page = await api.json("GET", `${repository(args, workspace)}/commit/${encodeURIComponent(commit)}/statuses`, { query: { pagelen: limit(args, 20) }, signal });
      return {
        commit,
        statuses: page.values.map((status) => ({
          key: status.key,
          name: status.name,
          state: status.state,
          description: status.description,
          url: status.url,
          updated: status.updated_on
        }))
      };
    }
  }
];

// opencode/main.ts
var text = (value) => typeof value === "string" ? value.trim() : "";
var failure = (message) => ({ content: JSON.stringify({ error: message }) });
var main_default = {
  id: "openchamber-bitbucket",
  setup: async (ctx) => {
    const options = ctx.options ?? {};
    const email = text(options.email);
    const token = text(options.token);
    const workspace = text(options.workspace);
    const api = email && token ? createApi({ email, token }) : null;
    await ctx.tool.transform((editor) => {
      editor.namespace({ name: NAMESPACE, description: "Bitbucket Cloud: pull requests, branches, pipelines and build statuses." });
      for (const tool of TOOLS) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.input,
          options: { namespace: NAMESPACE, codemode: true },
          async execute(input, context) {
            if (!api)
              return failure("Bitbucket is not set up: enter the Atlassian email and API token in the OpenCode plugin fields of Settings → Extensions → Bitbucket.");
            try {
              const args = input && typeof input === "object" ? input : {};
              const result = await tool.run(args, { api, workspace, signal: context?.signal });
              return { content: JSON.stringify(result) };
            } catch (error) {
              return failure(describeError(error));
            }
          }
        });
      }
    });
  }
};
export {
  main_default as default
};
