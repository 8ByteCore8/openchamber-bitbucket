// service/main.ts
import { createServer } from "node:http";
// node_modules/@openchamber/sdk/dist/scrollbar-style.js
var GUEST_SCROLLING_ATTRIBUTE = "data-oc-scrolling";
var GUEST_SCROLLBAR_CSS = `
:root {
  /* Quiet at rest like the app's own thumbs; hover gives a clear grab target. */
  --oc-scrollbar-thumb: color-mix(in srgb, var(--oc-muted, currentColor) 18%, transparent);
  --oc-scrollbar-thumb-hover: color-mix(in srgb, var(--oc-muted, currentColor) 36%, transparent);
  scrollbar-gutter: stable;
}
* {
  scrollbar-width: thin;
  scrollbar-color: transparent transparent;
}
:hover, [${GUEST_SCROLLING_ATTRIBUTE}] {
  scrollbar-color: var(--oc-scrollbar-thumb) transparent;
}
/* Chromium's standard scrollbar properties otherwise override its pseudo-elements. */
@supports selector(::-webkit-scrollbar) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-width: auto; scrollbar-color: auto; }
  ::-webkit-scrollbar { width: 6px; height: 6px; background: transparent; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: transparent;
    border-radius: 999px;
    min-width: 24px;
    min-height: 24px;
  }
  :hover::-webkit-scrollbar-thumb, [${GUEST_SCROLLING_ATTRIBUTE}]::-webkit-scrollbar-thumb { background: var(--oc-scrollbar-thumb); }
  ::-webkit-scrollbar-thumb:hover { background: var(--oc-scrollbar-thumb-hover); }
  ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; width: 0; height: 0; }
}
@media (forced-colors: active) {
  *, :hover, [${GUEST_SCROLLING_ATTRIBUTE}] { scrollbar-color: auto; }
  ::-webkit-scrollbar-thumb, ::-webkit-scrollbar-thumb:hover { background: CanvasText; }
}
`;
function installGuestScrollbarActivity(doc) {
  const root = doc.documentElement;
  if (root.hasAttribute("data-oc-scrollbar-activity"))
    return;
  root.setAttribute("data-oc-scrollbar-activity", "");
  const timers = new WeakMap;
  doc.addEventListener("scroll", (event) => {
    const target = event.target === doc ? root : event.target;
    if (!(target instanceof Element))
      return;
    if (!target.hasAttribute("data-oc-scrolling"))
      target.setAttribute("data-oc-scrolling", "");
    const pending = timers.get(target);
    if (pending !== undefined)
      clearTimeout(pending);
    timers.set(target, setTimeout(() => {
      timers.delete(target);
      target.removeAttribute("data-oc-scrolling");
    }, 1000));
  }, { capture: true, passive: true });
}
var GUEST_SCROLLBAR_SCRIPT = `(${installGuestScrollbarActivity.toString()})(document);`;
// node_modules/@openchamber/sdk/dist/manifest.js
var GUEST_PROVIDER_LOGO_BYTES_MAX = 1024 * 1024;
var TRACKER_URL_TOKENS = ["{id}", "{segment}", "{segments+}"];
var TRACKER_URL_TOKEN_SET = new Set(TRACKER_URL_TOKENS);
// node_modules/@openchamber/sdk/dist/session-events.js
var GUEST_SESSION_EVENT_TYPES = [
  "turn-finished",
  "turn-failed",
  "permission-asked",
  "question-asked",
  "turn-started",
  "session-created",
  "session-archived",
  "session-deleted"
];
var SESSION_EVENTS_IDLE_MS = 10 * 60000;
var EVENT_TYPES = new Set(GUEST_SESSION_EVENT_TYPES);
// node_modules/@openchamber/sdk/dist/service-host.js
var SERVICE_HOST_PATH = "/service/call";
var OPENCHAMBER_HOST_CALLBACK_URL_ENV = "OPENCHAMBER_HOST_CALLBACK_URL";
var SERVICE_HOST_TIMEOUT_MS = 30000;
var SERVICE_SCHEDULE_IDLE_MS = 10 * 60000;
var MENTIONS_IDLE_MS = 10 * 60000;
class ServiceHostError extends Error {
  code;
  status;
  constructor(message, code, status) {
    super(message);
    this.name = "ServiceHostError";
    this.code = code;
    this.status = status;
  }
}
var createServiceHost = ({ env }) => {
  const call = async (method, input) => {
    const base = env[OPENCHAMBER_HOST_CALLBACK_URL_ENV];
    const token = env.OPENCHAMBER_SERVICE_TOKEN;
    if (!base || !token)
      throw new ServiceHostError("This service was not started by OpenChamber.", "HOST_UNAVAILABLE", 0);
    let response;
    try {
      response = await fetch(`${base.replace(/\/+$/, "")}${SERVICE_HOST_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ method, input }),
        signal: AbortSignal.timeout(SERVICE_HOST_TIMEOUT_MS)
      });
    } catch {
      throw new ServiceHostError("OpenChamber did not answer.", "HOST_UNAVAILABLE", 0);
    }
    const body = await response.json().catch(() => null);
    if (response.ok && body?.result !== undefined)
      return body.result;
    throw new ServiceHostError(body?.error?.message ?? `OpenChamber answered HTTP ${response.status}.`, body?.error?.code ?? "HOST_UNAVAILABLE", response.status);
  };
  return {
    sessions: {
      start: (input) => call("sessions.start", input),
      send: (sessionId, prompt) => call("sessions.send", { sessionId, prompt }),
      retry: (sessionId) => call("sessions.retry", { sessionId }),
      status: (sessionId) => call("sessions.status", { sessionId }),
      lastReply: (sessionId) => call("sessions.lastReply", { sessionId }),
      stop: (sessionId) => call("sessions.stop", { sessionId }),
      answerPermission: (sessionId, requestId, answer) => call("sessions.answerPermission", { sessionId, requestId, ...answer }),
      answerForm: (sessionId, formId, values, message) => call("sessions.answerForm", { sessionId, formId, values, ...message === undefined ? {} : { message } })
    },
    setInstructions: (directory, text) => call("instructions.set", { directory, text }),
    emit: (topic, data) => call("panels.emit", { topic, data }),
    readSettings: () => call("settings.read", {}).then(({ settings }) => settings),
    readLocale: () => call("locale.read", {}).then(({ locale }) => locale),
    opencodePlugin: {
      getOptions: () => call("opencodePlugin.getOptions", {}),
      setOptions: (options, update) => {
        const input = { options };
        if (update?.unset !== undefined)
          input.unset = update.unset;
        if (update?.replace !== undefined)
          input.replace = update.replace;
        return call("opencodePlugin.setOptions", input);
      }
    },
    needsConfiguration: (message) => call("status.set", { needsConfiguration: message }),
    setMark: (target, mark) => call("marks.set", { target, mark }),
    notify: (input) => call("notifications.send", input),
    providerAccounts: {
      list: () => call("providerAccounts.list", {}).then(({ providers }) => providers),
      activate: (input) => call("providerAccounts.activate", input)
    }
  };
};
// node_modules/@openchamber/sdk/dist/waits.js
var WAITS_START_PATH = "/waits/start";
var WAITS_CHECK_PATH = "/waits/check";
var WAITS_STOP_PATH = "/waits/stop";
var WAITS_WIRE_VERSION = 1;
var parseBody = (body) => {
  try {
    const parsed = JSON.parse(body);
    return Object(parsed) === parsed && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};
var argsOf = (wire) => {
  if (Object(wire) !== wire || wire === undefined || Array.isArray(wire))
    return null;
  const args = {};
  for (const [name, entry] of Object.entries(wire)) {
    if (String(entry) !== entry && !Number.isFinite(entry) && entry !== true && entry !== false)
      return null;
    args[name] = entry;
  }
  return args;
};
var readWaitStartRequest = (body) => {
  const wire = parseBody(body);
  if (!wire || wire.v !== WAITS_WIRE_VERSION)
    return null;
  const { requestId, wait } = wire;
  if (String(requestId) !== requestId || requestId.length === 0)
    return null;
  if (Object(wait) !== wait || wait === undefined)
    return null;
  const { id, type, session } = wait;
  if (String(id) !== id || id.length === 0 || String(type) !== type || type.length === 0)
    return null;
  const args = argsOf(wait.args);
  if (!args)
    return null;
  if (Object(session) !== session || session === undefined)
    return null;
  const sessionId = session.id;
  if (String(sessionId) !== sessionId || sessionId.length === 0)
    return null;
  const directory = session.directory;
  if (directory !== null && (String(directory) !== directory || directory.length === 0))
    return null;
  return { v: WAITS_WIRE_VERSION, requestId, wait: { id, type, args, session: { id: sessionId, directory } } };
};
var readWaitStopRequest = (body) => {
  const wire = parseBody(body);
  if (!wire || wire.v !== WAITS_WIRE_VERSION)
    return null;
  const { requestId, wait } = wire;
  if (String(requestId) !== requestId || requestId.length === 0)
    return null;
  if (Object(wait) !== wait || wait === undefined || wait.state === undefined)
    return null;
  const { id, type, state } = wait;
  if (String(id) !== id || id.length === 0 || String(type) !== type || type.length === 0)
    return null;
  const args = argsOf(wait.args);
  if (!args)
    return null;
  return { v: WAITS_WIRE_VERSION, requestId, wait: { id, type, args, state } };
};
var readWaitCheckRequest = (body) => {
  const wire = parseBody(body);
  if (!wire || wire.v !== WAITS_WIRE_VERSION)
    return null;
  const { requestId } = wire;
  if (String(requestId) !== requestId || requestId.length === 0 || !Array.isArray(wire.waits))
    return null;
  const waits = [];
  for (const entry of wire.waits) {
    if (Object(entry) !== entry || entry.state === undefined)
      return null;
    const { id, type, state } = entry;
    if (String(id) !== id || id.length === 0 || String(type) !== type || type.length === 0)
      return null;
    const args = argsOf(entry.args);
    if (!args)
      return null;
    waits.push({ id, type, args, state });
  }
  return { v: WAITS_WIRE_VERSION, requestId, waits };
};
// node_modules/@openchamber/sdk/dist/file-editor.js
var patternExpressions = new Map;
// node_modules/@openchamber/sdk/dist/opencode-plugin.js
var RESERVED_OPTION_KEYS = new Set(["prototype", "constructor"]);
// node_modules/@openchamber/sdk/dist/contract.js
var GUEST_FILE_STAT_KINDS = ["file", "directory", "other", "missing"];
var GUEST_GENERATE_LATE_KEEP_MS = 60 * 60000;
var HOST_REQUEST_ERROR_CODES = [
  "HOST_UNAVAILABLE",
  "HOST_TIMEOUT",
  "HOST_REJECTED",
  "DISCONNECTED",
  "DISABLED",
  "BAD_PATH",
  "NO_INTEGRATION",
  "NO_SERVICE",
  "SERVICE_FAILED",
  "REQUEST_FAILED",
  "RESPONSE_TOO_LARGE",
  "NO_SESSION",
  "SESSION_BUSY",
  "NOT_GRANTED",
  "NO_DIRECTORY",
  "NOT_FOUND",
  "FILE_TOO_LARGE",
  "DENIED",
  "NO_MODEL",
  "MODEL_FAILED",
  "TOO_MANY_NOTIFICATIONS",
  "UNSUPPORTED"
];
var SERVICE_STATUS_VALUES = ["stopped", "starting", "ready", "failed"];
var hostRequestErrorCodeSet = new Set(HOST_REQUEST_ERROR_CODES);
var serviceStatusSet = new Set(SERVICE_STATUS_VALUES);
var fileStatKindSet = new Set(GUEST_FILE_STAT_KINDS);
var HOST_PUSH_TYPES = new Set([
  "workspace",
  "shells",
  "knowledge",
  "workflow-runs",
  "ready",
  "directory",
  "session",
  "connection",
  "settings",
  "opencode-plugin-options",
  "session-lifecycle",
  "item",
  "resolve",
  "action",
  "service-event",
  "status-control-event",
  "popover-closed",
  "file-open",
  "file-snapshot",
  "file-saved",
  "generate-late",
  "microphone-audio",
  "microphone-ended"
]);
// node_modules/@openchamber/sdk/dist/service-providers.js
var BROWSER_CONTROL_ACTIONS = [
  "browser.open",
  "browser.snapshot",
  "browser.click",
  "browser.type",
  "browser.select",
  "browser.scroll",
  "browser.back",
  "browser.forward",
  "browser.inspect",
  "browser.capture",
  "browser.resize",
  "browser.close"
];
var BROWSER_PROVIDER_IDLE_MS = 10 * 60000;
var CONTROL_ACTIONS = new Set(BROWSER_CONTROL_ACTIONS);
var SOURCE_CONTROL_PROVIDER_IDLE_MS = 10 * 60000;
var NOTIFICATIONS_PROVIDER_IDLE_MS = 10 * 60000;
var TRACKER_PROVIDER_IDLE_MS = 10 * 60000;
var QUOTA_PROVIDER_IDLE_MS = 10 * 60000;
// node_modules/@openchamber/sdk/dist/service-surface.js
var SURFACE_CONTROLLERS = ["none", "agent", "user"];
var CONTROLLERS = new Set(SURFACE_CONTROLLERS);
// service/bitbucket.ts
var API_ORIGIN = "https://api.bitbucket.org";
var REQUEST_TIMEOUT_MS = 4000;

class BitbucketHttpError extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
var readError = (status, body) => {
  try {
    const message = JSON.parse(body).error?.message;
    if (message)
      return `Bitbucket answered ${status}: ${message}`;
  } catch {}
  return `Bitbucket answered ${status}`;
};
var createGet = (credentials, fetcher = fetch) => {
  const authorization = `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString("base64")}`;
  return async (path, query = {}) => {
    const url = new URL(`/2.0${path}`, API_ORIGIN);
    for (const [key, value] of Object.entries(query))
      url.searchParams.set(key, value);
    const response = await fetcher(url, {
      headers: { authorization, accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
    const body = await response.text();
    if (response.status < 200 || response.status >= 300)
      throw new BitbucketHttpError(response.status, readError(response.status, body));
    return JSON.parse(body);
  };
};
var parseTarget = (url) => {
  const match = /^https:\/\/(?:www\.)?bitbucket\.org\/([^/\s?#]+)\/([^/\s?#]+)\/(pull-requests|commits)\/([^/\s?#]+)(?:[/?#]\S*)?$/i.exec(url.trim());
  if (!match?.[1] || !match[2] || !match[4])
    return null;
  const repo = { workspace: match[1].toLowerCase(), slug: match[2].toLowerCase() };
  if (match[3]?.toLowerCase() === "pull-requests") {
    return /^\d{1,9}$/.test(match[4]) ? { ...repo, pr: Number(match[4]) } : null;
  }
  return /^[0-9a-f]{7,40}$/i.test(match[4]) ? { ...repo, commit: match[4].toLowerCase() } : null;
};
var repoPath = (target) => `/repositories/${encodeURIComponent(target.workspace)}/${encodeURIComponent(target.slug)}`;
var targetLabel = (target) => ("pr" in target) ? `${target.workspace}/${target.slug}#${target.pr}` : `${target.workspace}/${target.slug}@${target.commit.slice(0, 12)}`;
var PR_FIELDS = [
  "state",
  "draft",
  "title",
  "comment_count",
  "source.commit.hash",
  "merge_commit.hash",
  "closed_by.display_name",
  "links.html.href",
  "participants.user.uuid",
  "participants.user.display_name",
  "participants.approved",
  "participants.state"
].join(",");
var readPullRequest = (get, target) => get(`${repoPath(target)}/pullrequests/${target.pr}`, { fields: PR_FIELDS });
var readStatuses = async (get, target, commit) => {
  const page = await get(`${repoPath(target)}/commit/${encodeURIComponent(commit)}/statuses`, {
    pagelen: "50",
    fields: "values.key,values.name,values.state,values.url"
  });
  return page.values;
};
var readLatestComments = async (get, target, count) => {
  const page = await get(`${repoPath(target)}/pullrequests/${target.pr}/comments`, {
    sort: "-created_on",
    pagelen: String(Math.min(Math.max(count, 1), 10)),
    fields: "values.user.display_name,values.content.raw,values.deleted,values.inline.path"
  });
  return page.values.filter((comment) => !comment.deleted);
};
var ciState = (statuses) => {
  if (statuses.length === 0)
    return null;
  if (statuses.some((status) => status.state === "FAILED"))
    return "failed";
  if (statuses.some((status) => status.state === "INPROGRESS"))
    return "running";
  if (statuses.some((status) => status.state === "STOPPED"))
    return "stopped";
  return "passed";
};

// service/waits.ts
var WAIT_TYPES = ["pipeline", "pull-request"];
var isWaitType = (type) => WAIT_TYPES.includes(type);
var QUIET_LIMIT_MS = 30 * 60000;
var SUMMARY_MAX = 2000;
var LABEL_MAX = 80;
var EXCERPT_MAX = 300;
var REVIEWERS_KEPT = 60;
var cut = (text, max) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
var oneLine = (text) => text.replace(/\s+/g, " ").trim();
var shortHash = (hash) => hash.slice(0, 12);
var sameCommit = (a, b) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x.startsWith(y) || y.startsWith(x);
};
var minutes = (ms) => Math.round(ms / 60000);
var readTarget = (args) => {
  const url = typeof args.url === "string" ? args.url : "";
  return parseTarget(url) ?? `Not a Bitbucket Cloud pull request or commit address: ${cut(url, 200)}`;
};
var readCommitArg = (args) => {
  if (args.commit === undefined || args.commit === "")
    return null;
  const commit = String(args.commit).trim().toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(commit) ? commit : new Error(`commit must be a 7 to 40 character hex hash, got ${cut(commit, 60)}`);
};
var describeFailure = (error) => error instanceof Error ? error.message : String(error);
var startFailure = (target, error) => {
  if (error instanceof BitbucketHttpError && error.status === 404) {
    return { ok: false, error: `${targetLabel(target)} was not found, or the token in Settings → Extensions → Bitbucket cannot read it` };
  }
  return { ok: false, error: `Could not read ${targetLabel(target)}: ${describeFailure(error)}` };
};
var checkFailure = (target, error) => {
  if (!(error instanceof BitbucketHttpError))
    return "transient";
  if (error.status === 429)
    return "rate-limited";
  if (error.status >= 500)
    return "transient";
  if (error.status === 401 || error.status === 403) {
    return { fired: true, summary: `Stopped watching ${targetLabel(target)}: Bitbucket refused the email and token set in Settings → Extensions → Bitbucket (${error.message}).` };
  }
  if (error.status === 404)
    return { fired: true, summary: `Stopped watching ${targetLabel(target)}: Bitbucket no longer finds it (404).` };
  return { fired: true, summary: `Stopped watching ${targetLabel(target)}: ${error.message}.` };
};
var statusLines = (statuses) => statuses.map((status) => `- ${cut(oneLine(status.name || status.key), 120)}: ${status.state}${status.url ? ` ${status.url}` : ""}`);
var readPipelineState = (state, now) => {
  const value = state;
  return {
    h: typeof value?.h === "string" ? value.h : null,
    since: typeof value?.since === "number" ? value.since : now
  };
};
var startPipeline = async ({ get, now }, args) => {
  const target = readTarget(args);
  if (typeof target === "string")
    return { ok: false, error: target };
  const commit = readCommitArg(args);
  if (commit instanceof Error)
    return { ok: false, error: commit.message };
  try {
    if ("pr" in target)
      await readPullRequest(get, target);
    else
      await readStatuses(get, target, target.commit);
  } catch (error) {
    return startFailure(target, error);
  }
  const label = commit && "pr" in target ? `${targetLabel(target)} @${shortHash(commit)}` : targetLabel(target);
  return { ok: true, state: { h: null, since: now() }, label: cut(label, LABEL_MAX) };
};
var checkPipeline = async ({ get, now }, args, raw) => {
  const target = readTarget(args);
  if (typeof target === "string")
    return { fired: true, summary: target };
  const expected = readCommitArg(args);
  const state = readPipelineState(raw, now());
  try {
    let head;
    let pr = null;
    if ("pr" in target) {
      pr = await readPullRequest(get, target);
      const hash = pr.source?.commit?.hash;
      if (!hash)
        return { fired: true, summary: `${targetLabel(target)} has no source commit to watch.` };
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
    if (ci === "running")
      return { fired: false, state: { h: head, since } };
    const lines = [
      `CI finished on ${targetLabel(target)}${pr ? ` "${cut(oneLine(pr.title), 120)}"` : ""}, commit ${shortHash(head)}: ${ci.toUpperCase()}.`,
      ...statusLines(statuses)
    ];
    if (pr && pr.state !== "OPEN")
      lines.push(`The pull request is ${pr.state}.`);
    if (pr?.links?.html?.href)
      lines.push(`Pull request: ${pr.links.html.href}`);
    return { fired: true, summary: cut(lines.join(`
`), SUMMARY_MAX) };
  } catch (error) {
    return checkFailure(target, error);
  }
};
var reviewsOf = (pr) => {
  const reviews = {};
  for (const participant of pr.participants ?? []) {
    const uuid = participant.user?.uuid;
    if (!uuid || Object.keys(reviews).length >= REVIEWERS_KEPT)
      continue;
    if (participant.approved)
      reviews[uuid] = "a";
    else if (participant.state === "changes_requested")
      reviews[uuid] = "c";
  }
  return reviews;
};
var snapshot = (pr, ci) => ({
  s: pr.state,
  d: Boolean(pr.draft),
  h: pr.source?.commit?.hash ?? null,
  c: pr.comment_count ?? 0,
  r: reviewsOf(pr),
  ci
});
var readPullRequestState = (state) => {
  const value = state;
  if (!value || typeof value.s !== "string" || typeof value.c !== "number" || typeof value.r !== "object" || value.r === null)
    return null;
  return { s: value.s, d: Boolean(value.d), h: typeof value.h === "string" ? value.h : null, c: value.c, r: value.r, ci: value.ci ?? null };
};
var headStatuses = async (get, target, pr) => {
  const head = pr.source?.commit?.hash;
  return head ? readStatuses(get, target, head) : [];
};
var startPullRequest = async ({ get }, args) => {
  const target = readTarget(args);
  if (typeof target === "string")
    return { ok: false, error: target };
  if (!("pr" in target))
    return { ok: false, error: "pull-request needs a pull request address; use pipeline to wait on a commit" };
  try {
    const pr = await readPullRequest(get, target);
    if (pr.state !== "OPEN")
      return { ok: false, error: `${targetLabel(target)} is already ${pr.state}; there is nothing to wait for` };
    const statuses = await headStatuses(get, target, pr);
    return { ok: true, state: snapshot(pr, ciState(statuses)), label: targetLabel(target) };
  } catch (error) {
    return startFailure(target, error);
  }
};
var nameOf = (pr, uuid) => oneLine(pr.participants?.find((participant) => participant.user?.uuid === uuid)?.user?.display_name ?? "a reviewer");
var checkPullRequest = async ({ get }, args, raw) => {
  const target = readTarget(args);
  if (typeof target === "string")
    return { fired: true, summary: target };
  if (!("pr" in target))
    return { fired: true, summary: "pull-request needs a pull request address." };
  try {
    const pr = await readPullRequest(get, target);
    const statuses = await headStatuses(get, target, pr);
    const next = snapshot(pr, ciState(statuses));
    const previous = readPullRequestState(raw);
    if (!previous)
      return { fired: false, state: next };
    const lines = [];
    if (next.s !== previous.s) {
      if (next.s === "MERGED") {
        const by = pr.closed_by?.display_name ? ` by ${oneLine(pr.closed_by.display_name)}` : "";
        const commit = pr.merge_commit?.hash ? `, merge commit ${shortHash(pr.merge_commit.hash)}` : "";
        lines.push(`Merged${by}${commit}.`);
      } else if (next.s === "DECLINED") {
        lines.push(`Declined${pr.closed_by?.display_name ? ` by ${oneLine(pr.closed_by.display_name)}` : ""}.`);
      } else {
        lines.push(`State changed from ${previous.s} to ${next.s}.`);
      }
    }
    if (next.d !== previous.d)
      lines.push(next.d ? "Turned back into a draft." : "Marked ready for review.");
    for (const uuid of new Set([...Object.keys(previous.r), ...Object.keys(next.r)])) {
      const [was, now] = [previous.r[uuid], next.r[uuid]];
      if (was === now)
        continue;
      const name = nameOf(pr, uuid);
      if (now === "a")
        lines.push(`Approved by ${name}.`);
      else if (now === "c")
        lines.push(`Changes requested by ${name}.`);
      else
        lines.push(was === "a" ? `${name} withdrew their approval.` : `${name} withdrew their request for changes.`);
    }
    if (next.c > previous.c) {
      const added = next.c - previous.c;
      lines.push(`${added} new comment${added === 1 ? "" : "s"}:`);
      const comments = await readLatestComments(get, target, Math.min(added, 5)).catch(() => []);
      for (const comment of comments) {
        const where = comment.inline?.path ? ` (on ${cut(comment.inline.path, 100)})` : "";
        lines.push(`- ${oneLine(comment.user?.display_name ?? "someone")}${where}: ${cut(oneLine(comment.content?.raw ?? ""), EXCERPT_MAX)}`);
      }
    }
    const ciSettled = next.ci === "passed" || next.ci === "failed" || next.ci === "stopped";
    if (ciSettled && (next.ci !== previous.ci || next.h !== previous.h)) {
      lines.push(`CI on commit ${next.h ? shortHash(next.h) : "?"}${next.h !== previous.h ? " (new head)" : ""}: ${next.ci.toUpperCase()}.`);
      lines.push(...statusLines(statuses.filter((status) => status.state !== "SUCCESSFUL")));
    }
    if (lines.length === 0)
      return { fired: false, state: next };
    const header = `${targetLabel(target)} "${cut(oneLine(pr.title), 120)}"${pr.links?.html?.href ? ` ${pr.links.html.href}` : ""}:`;
    return { fired: true, summary: cut([header, ...lines].join(`
`), SUMMARY_MAX) };
  } catch (error) {
    return checkFailure(target, error);
  }
};
var startWait = (type, deps, args) => type === "pipeline" ? startPipeline(deps, args) : startPullRequest(deps, args);
var checkWait = (type, deps, args, state) => type === "pipeline" ? checkPipeline(deps, args, state) : checkPullRequest(deps, args, state);

// service/main.ts
var port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
var serviceToken = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
var host = createServiceHost({ env: process.env });
var BODY_MAX = 1e6;
var MISSING_CREDENTIALS = "Bitbucket waits need your Atlassian email and an API token in Settings → Extensions → Bitbucket → Agent waits";
var readCredentials = async () => {
  const settings = await host.readSettings() ?? {};
  const email = settings.email?.trim() ?? "";
  const token = settings.token?.trim() ?? "";
  return email && token ? { email, token } : null;
};
var readBody = (request) => new Promise((resolve, reject) => {
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => {
    body += chunk;
    if (body.length > BODY_MAX)
      reject(new Error("body too large"));
  });
  request.on("end", () => resolve(body));
  request.on("error", reject);
});
var send = (response, status, body) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(body === undefined ? "" : JSON.stringify(body));
};
var handleStart = async (body, response) => {
  const request = readWaitStartRequest(body);
  if (!request)
    return send(response, 400);
  const { type, args } = request.wait;
  if (!isWaitType(type))
    return send(response, 200, { ok: false, error: `Unknown wait type ${type}` });
  const credentials = await readCredentials();
  if (!credentials)
    return send(response, 200, { ok: false, error: MISSING_CREDENTIALS });
  send(response, 200, await startWait(type, { get: createGet(credentials), now: Date.now }, args));
};
var handleCheck = async (body, response) => {
  const request = readWaitCheckRequest(body);
  if (!request)
    return send(response, 400);
  const credentials = await readCredentials();
  if (!credentials) {
    const summary = `Stopped watching: ${MISSING_CREDENTIALS}.`;
    return send(response, 200, { results: request.waits.map((wait) => ({ id: wait.id, fired: true, summary })) });
  }
  const deps = { get: createGet(credentials), now: Date.now };
  const answers = await Promise.all(request.waits.map(async (wait) => ({
    id: wait.id,
    answer: isWaitType(wait.type) ? await checkWait(wait.type, deps, wait.args, wait.state) : { fired: true, summary: `Unknown wait type ${wait.type}.` }
  })));
  if (answers.some(({ answer }) => answer === "rate-limited"))
    return send(response, 503);
  const results = [];
  for (const { id, answer } of answers) {
    if (answer === "transient" || answer === "rate-limited")
      continue;
    results.push(answer.fired ? { id, fired: true, summary: answer.summary } : { id, fired: false, state: answer.state });
  }
  send(response, 200, { results });
};
var server = createServer(async (request, response) => {
  try {
    if (request.headers.authorization !== `Bearer ${serviceToken}`)
      return send(response, 401);
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (request.method === "GET" && path === "/health")
      return send(response, 200, { ok: true });
    if (request.method !== "POST")
      return send(response, 404);
    const body = await readBody(request);
    if (path === WAITS_START_PATH)
      return await handleStart(body, response);
    if (path === WAITS_CHECK_PATH)
      return await handleCheck(body, response);
    if (path === WAITS_STOP_PATH)
      return send(response, readWaitStopRequest(body) ? 200 : 400, {});
    return send(response, 404);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    if (!response.headersSent)
      send(response, 500);
  }
});
server.listen(port, "127.0.0.1");
