// HTTP client for the Concord server.
import type { Context } from "./config.ts";

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export async function request<T>(server: string, route: string, opts: { token?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${server}${route}`, {
      method: opts.body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 2000),
    });
  } catch (e) {
    throw new ApiError(0, `can't reach Concord at ${server} (${(e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message})`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, (json as any).error ?? `${res.status} ${res.statusText}`);
  return json as T;
}

export const call = <T>(ctx: Context, route: string, body?: unknown, timeoutMs?: number) =>
  request<T>(ctx.server, route, { token: ctx.token, body, timeoutMs });
