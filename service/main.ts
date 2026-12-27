import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  createServiceHost,
  readWaitCheckRequest,
  readWaitStartRequest,
  readWaitStopRequest,
  WAITS_CHECK_PATH,
  WAITS_START_PATH,
  WAITS_STOP_PATH,
  type GuestWaitCheckOutcome,
} from '@openchamber/sdk';
import { createGet, type Credentials } from './bitbucket.ts';
import { checkWait, isWaitType, startWait } from './waits.ts';

// The local service behind `contributes.waits`. OpenChamber starts it on the
// first wait request, posts /waits/start and /waits/check, and stops it ten
// minutes after the last one.

const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
const serviceToken = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
const host = createServiceHost({ env: process.env });
const BODY_MAX = 1_000_000;

const MISSING_CREDENTIALS =
  'Bitbucket waits need your Atlassian email and an API token in Settings → Extensions → Bitbucket → Agent waits';

const readCredentials = async (): Promise<Credentials | null> => {
  const settings = (await host.readSettings()) ?? {};
  const email = settings.email?.trim() ?? '';
  const token = settings.token?.trim() ?? '';
  return email && token ? { email, token } : null;
};

const readBody = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > BODY_MAX) reject(new Error('body too large'));
    });
    request.on('end', () => resolve(body));
    request.on('error', reject);
  });

const send = (response: ServerResponse, status: number, body?: unknown) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(body === undefined ? '' : JSON.stringify(body));
};

const handleStart = async (body: string, response: ServerResponse) => {
  const request = readWaitStartRequest(body);
  if (!request) return send(response, 400);
  const { type, args } = request.wait;
  if (!isWaitType(type)) return send(response, 200, { ok: false, error: `Unknown wait type ${type}` });
  const credentials = await readCredentials();
  if (!credentials) return send(response, 200, { ok: false, error: MISSING_CREDENTIALS });
  send(response, 200, await startWait(type, { get: createGet(credentials), now: Date.now }, args));
};

const handleCheck = async (body: string, response: ServerResponse) => {
  const request = readWaitCheckRequest(body);
  if (!request) return send(response, 400);
  const credentials = await readCredentials();
  if (!credentials) {
    const summary = `Stopped watching: ${MISSING_CREDENTIALS}.`;
    return send(response, 200, { results: request.waits.map((wait) => ({ id: wait.id, fired: true, summary })) });
  }
  const deps = { get: createGet(credentials), now: Date.now };
  const answers = await Promise.all(
    request.waits.map(async (wait) => ({
      id: wait.id,
      answer: isWaitType(wait.type)
        ? await checkWait(wait.type, deps, wait.args, wait.state)
        : ({ fired: true, summary: `Unknown wait type ${wait.type}.` } as const),
    })),
  );
  // A non-200 answer is a failed check: the host waits twice as long before the next one.
  if (answers.some(({ answer }) => answer === 'rate-limited')) return send(response, 503);
  const results: GuestWaitCheckOutcome[] = [];
  for (const { id, answer } of answers) {
    if (answer === 'transient' || answer === 'rate-limited') continue;
    results.push(answer.fired ? { id, fired: true, summary: answer.summary } : { id, fired: false, state: answer.state });
  }
  send(response, 200, { results });
};

const server = createServer(async (request, response) => {
  try {
    if (request.headers.authorization !== `Bearer ${serviceToken}`) return send(response, 401);
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && path === '/health') return send(response, 200, { ok: true });
    if (request.method !== 'POST') return send(response, 404);
    const body = await readBody(request);
    if (path === WAITS_START_PATH) return await handleStart(body, response);
    if (path === WAITS_CHECK_PATH) return await handleCheck(body, response);
    if (path === WAITS_STOP_PATH) return send(response, readWaitStopRequest(body) ? 200 : 400, {});
    return send(response, 404);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    if (!response.headersSent) send(response, 500);
  }
});

server.listen(port, '127.0.0.1');
