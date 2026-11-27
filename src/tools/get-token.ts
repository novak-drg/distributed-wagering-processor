import { parseArgs } from 'node:util';
import { safeErrorFields } from '../shared/error-fields.ts';

// Requests an access token for a game provider from Keycloak (client credentials) and prints only
// the token, so a shell can capture it: TOKEN=$(bun run --silent auth:token -- --client provider-a)

export const USAGE = `bun run --silent auth:token -- --client <clientId> [--secret <secret>] [--url http://localhost:8080]`;

const REALM = 'wagering';
const REQUEST_TIMEOUT_MS = 10_000;

export interface TokenArguments {
  readonly clientId: string;
  /** `<clientId>-local-secret` when absent: the development secret of the imported realm. */
  readonly clientSecret: string;
  /** Base URL of Keycloak, without a trailing slash. */
  readonly baseUrl: string;
}

/** Arguments the tool cannot work with; the message names options, never values. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/** Keycloak answered the token request with a status other than 200; the body is never kept. */
export class TokenRequestError extends Error {
  override readonly name = 'TokenRequestError';
  constructor(readonly status: number) {
    super(`the token endpoint answered ${status}`);
  }
}

/** Reads the command line; an unknown option, a missing --client or a bad --url is a UsageError. */
export function parseTokenArguments(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): TokenArguments {
  let values: Record<string, string | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...args],
      strict: true,
      options: {
        client: { type: 'string' },
        secret: { type: 'string' },
        url: { type: 'string' },
      },
    }));
  } catch {
    // The parser quotes the offending argument, which could be a secret.
    throw new UsageError('unknown option, positional argument or option without a value');
  }
  const { client } = values;
  if (client === undefined || client === '') {
    throw new UsageError('--client is required');
  }
  if (values.secret === '') {
    throw new UsageError('--secret must not be empty');
  }
  const url = values.url ?? `http://localhost:${env.KEYCLOAK_HOST_PORT || '8080'}`;
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    throw new UsageError('--url must be an http or https URL');
  }
  return {
    clientId: client,
    clientSecret: values.secret ?? `${client}-local-secret`,
    baseUrl: url.replace(/\/+$/, ''),
  };
}

/** The token endpoint and the form body of a client credentials request. */
export function tokenRequest(args: TokenArguments): {
  readonly url: string;
  readonly body: string;
} {
  return {
    url: `${args.baseUrl}/realms/${REALM}/protocol/openid-connect/token`,
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: args.clientId,
      client_secret: args.clientSecret,
    }).toString(),
  };
}

/** The access token of the answer: a TokenRequestError for a status other than 200. */
export async function fetchAccessToken(
  args: TokenArguments,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const { url, body } = tokenRequest(args);
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status !== 200) {
    throw new TokenRequestError(response.status);
  }
  const payload: unknown = await response.json();
  const token =
    typeof payload === 'object' && payload !== null && 'access_token' in payload
      ? payload.access_token
      : undefined;
  if (typeof token !== 'string' || token === '') {
    throw new TokenRequestError(response.status);
  }
  return token;
}

/** What may be printed about a failure: our own messages (and the status), else name and code. */
function failureFields(error: unknown): Record<string, unknown> {
  if (error instanceof TokenRequestError) {
    return { reason: error.message, status: error.status };
  }
  if (error instanceof UsageError) {
    return { reason: error.message };
  }
  const { stack: _stack, ...fields } = safeErrorFields(error);
  return fields;
}

async function main(): Promise<void> {
  try {
    const args = parseTokenArguments(process.argv.slice(2), process.env);
    console.log(await fetchAccessToken(args));
  } catch (error) {
    console.error(JSON.stringify({ msg: 'token not obtained', ...failureFields(error) }));
    if (error instanceof UsageError) {
      console.error(`usage: ${USAGE}`);
    }
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
