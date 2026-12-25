import { timingSafeEqual } from 'node:crypto';

// API_TOKENS lists "userId:token" pairs separated by commas. Replace this lookup with your own:
// API keys in a database, a session store or an OAuth introspection call.
export function getUserIdByToken(token: string): string | null {
  const given = Buffer.from(token);
  for (const entry of (process.env.API_TOKENS ?? '').split(',')) {
    const [userId, entryToken] = entry.trim().split(':');
    if (!userId || !entryToken) continue;
    const expected = Buffer.from(entryToken);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return userId;
  }
  return null;
}

export function getBearerToken(authorization: string | null): string | null {
  const [scheme, token] = authorization?.split(' ') ?? [];
  return scheme?.toLowerCase() === 'bearer' && token ? token : null;
}
