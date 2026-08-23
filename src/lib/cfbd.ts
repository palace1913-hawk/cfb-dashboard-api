// Thin wrapper around the CollegeFootballData.com (CFBD) API v2. This is the
// ONLY place the Bearer key ever touches a network request — every route and
// cron handler calls through here, never fetch() directly against CFBD.

const CFBD_BASE = "https://api.collegefootballdata.com";

export class CfbdError extends Error {
  status: number;
  path: string;
  constructor(path: string, status: number, body: string) {
    super(`CFBD ${path} failed: ${status} ${body.slice(0, 300)}`);
    this.status = status;
    this.path = path;
  }
}

export async function cfbdFetch<T = any>(
  env: Env,
  path: string,
  params: Record<string, string | number | boolean | undefined | null> = {}
): Promise<T> {
  const url = new URL(CFBD_BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }

  const res = await fetch(url.toString(), {
    headers: {
      Authorization: `Bearer ${env.CFBD_API_KEY}`,
      Accept: "application/json",
    },
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new CfbdError(path, res.status, body);
  }

  return res.json();
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
