import { signedInAccounts } from '#lib/profile-links.js';
import { listPath } from '#lib/types/domain.js';

/**
 * The signed-in visitor's own list, where arriving at the site takes them: their main one, when
 * signed in to both, as the header's links have it. Null when signed out
 */
export function ownListPath({
  session,
  malSession,
  preferences,
}: Pick<App.Locals, 'session' | 'malSession' | 'preferences'>): string | null {
  const [main] = signedInAccounts(
    session?.user ?? null,
    malSession?.user ?? null,
    preferences.mainList
  );
  return main ? listPath(main.domain, main.user.name) : null;
}

/** Only allows paths on this site, so signing in or out can't redirect elsewhere. */
export function safeRedirectPath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/')) return '/home';

  // Resolve the path the way a browser would, which also drops tabs and newlines and treats \ as /
  // (so "/\t/evil.example" means "//evil.example"), and keep it only if it stays on this site
  const base = 'http://localhost';
  const url = new URL(path, base);
  return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : '/home';
}
