import { DOMAIN_NAMES, type Domain, listPath } from '#lib/types/domain.js';
import type { SessionUser } from '#lib/types/session-user.js';
import { wrappedPath } from '#lib/wrapped.js';

export type SignedInAccount = { domain: Domain; user: SessionUser };
/** Whose list it is, on which service */
export type ListOwner = { domain: Domain; name: string };

/** Every account signed in, the main list's first */
export function signedInAccounts(
  user: SessionUser | null,
  malUser: SessionUser | null,
  mainList: Domain
): SignedInAccount[] {
  return [
    ...(user ? [{ domain: 'anilist' as const, user }] : []),
    ...(malUser ? [{ domain: 'myanimelist' as const, user: malUser }] : []),
  ].sort((a, b) => Number(b.domain === mainList) - Number(a.domain === mainList));
}

/** Service names match whatever their case, so a typed URL still finds the same list */
function sameList(a: ListOwner, b: ListOwner) {
  return a.domain === b.domain && a.name.toLowerCase() === b.name.toLowerCase();
}

/**
 * The signed-in account the header is about, for its tabs, avatar and the account menu's check:
 * the one whose list is being looked at, else the main one. Undefined when signed out
 */
export function headerAccount(
  accounts: SignedInAccount[],
  viewed: ListOwner | null
): SignedInAccount | undefined {
  return (
    (viewed &&
      accounts.find(({ domain, user }) => sameList({ domain, name: user.name }, viewed))) ||
    accounts[0]
  );
}

/**
 * The list the header's tabs lead to: the header account's, or signed out, the one being looked
 * at. On their other service's list, the tabs then show where they are
 */
export function headerList(
  accounts: SignedInAccount[],
  viewed: ListOwner | null
): ListOwner | null {
  const account = headerAccount(accounts, viewed);
  return account ? { domain: account.domain, name: account.user.name } : viewed;
}

/**
 * The list owner's accounts to link to: the list's own, and on their own list, the other service's
 * they're signed in with. AniList's comes first wherever both show
 */
export function ownerProfiles(
  owner: ListOwner,
  ownList: boolean,
  accounts: SignedInAccount[]
): ListOwner[] {
  const other = ownList ? accounts.find(({ domain }) => domain !== owner.domain) : undefined;
  const profiles = other ? [owner, { domain: other.domain, name: other.user.name }] : [owner];
  return profiles.sort((a, b) => Number(b.domain === 'anilist') - Number(a.domain === 'anilist'));
}

export type ProfileLink = { href: string; label: string };

/**
 * The account menu's choice of the viewer's lists, when signed in to both services: each list, the
 * main one first, with the one the header is about checked. With one account there's no choice to
 * make, and the header's tabs already lead to its list
 */
export function accountMenuLists(
  accounts: SignedInAccount[],
  header: SignedInAccount | undefined
): (ProfileLink & { current: boolean })[] {
  if (accounts.length < 2) return [];
  return accounts.map(({ domain, user }) => ({
    href: listPath(domain, user.name),
    label: `${DOMAIN_NAMES[domain]} list`,
    current: domain === header?.domain,
  }));
}

/**
 * The owner's other pages, for the menu beside the profile's actions. The header's tabs already lead
 * to the calendar, planning and friends of the list they're on, so those are only added here when
 * they lead to another list
 */
export function moreProfileLinks({
  owner,
  ownList,
  calendarView,
  header,
  year,
}: {
  owner: ListOwner;
  ownList: boolean;
  calendarView: boolean;
  header: ListOwner | null;
  /** The year the recap sums up */
  year: number;
}): ProfileLink[] {
  const path = listPath(owner.domain, owner.name);
  const onAniList = owner.domain === 'anilist';
  const links: ProfileLink[] = [];
  if (!header || !sameList(header, owner)) {
    links.push(
      calendarView
        ? { href: path, label: 'Anime list' }
        : { href: `${path}?view=calendar`, label: 'Calendar' },
      { href: `${path}/planning`, label: 'Planning' }
    );
    if (onAniList) links.push({ href: `${path}/friends`, label: 'Friends' });
  }
  if (onAniList) {
    links.push({ href: wrappedPath(owner.name, year), label: `${year} in anime` });
    if (ownList) links.push({ href: `${path}/badge`, label: 'Profile badge' });
  }
  if (ownList) links.push({ href: HISTORY_PATH, label: 'Recent changes' });
  return links;
}

/** The changes the signed-in user made to their lists in this tab, to revert one */
export const HISTORY_PATH = '/history';
