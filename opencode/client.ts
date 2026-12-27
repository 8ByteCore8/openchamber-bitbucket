// The OpenCode plugin's way to Bitbucket. OpenCode loads the plugin with a bare
// import() from a folder where nothing is installed, so this file (and every
// file bundled with it) must use only globals: fetch, URL, btoa, AbortSignal.

export const API_ORIGIN = 'https://api.bitbucket.org';
const REQUEST_TIMEOUT_MS = 30_000;

export type Credentials = { email: string; token: string };

export class BitbucketApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Query = Record<string, string | number | undefined>;

export type RequestOptions = { query?: Query; body?: unknown; signal?: AbortSignal };

export type Api = {
  json: <T>(method: 'GET' | 'POST', path: string, options?: RequestOptions) => Promise<T>;
  text: (path: string, options?: RequestOptions) => Promise<string>;
};

const readError = (status: number, body: string) => {
  try {
    const message = (JSON.parse(body) as { error?: { message?: string; detail?: string } }).error;
    if (message?.message) return `Bitbucket answered ${status}: ${message.message}${message.detail ? ` (${message.detail})` : ''}`;
  } catch {
    // not JSON
  }
  return `Bitbucket answered ${status}`;
};

/** Requests on api.bitbucket.org/2.0; a non-2xx answer throws BitbucketApiError. */
export const createApi = (credentials: Credentials, fetcher: typeof fetch = fetch): Api => {
  const authorization = `Basic ${btoa(`${credentials.email}:${credentials.token}`)}`;
  const send = async (method: 'GET' | 'POST', path: string, accept: string, options: RequestOptions) => {
    const url = new URL(`/2.0${path}`, API_ORIGIN);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetcher(url, {
      method,
      headers: {
        authorization,
        accept,
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      // Bitbucket answers a log or a diff with a redirect to its storage.
      redirect: 'follow',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
    const body = await response.text();
    if (response.status < 200 || response.status >= 300) throw new BitbucketApiError(response.status, readError(response.status, body));
    return body;
  };
  return {
    json: async <T>(method: 'GET' | 'POST', path: string, options: RequestOptions = {}) =>
      JSON.parse(await send(method, path, 'application/json', options)) as T,
    text: (path: string, options: RequestOptions = {}) => send('GET', path, 'text/plain', options),
  };
};
