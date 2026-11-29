<script lang="ts">
  import { afterNavigate } from '$app/navigation';
  import { page } from '$app/state';

  import { startAniListSignIn } from '#lib/anilist-auth.js';
  import ActivityMenu from '#lib/components/ActivityMenu.svelte';
  import FriendAvatar from '#lib/components/FriendAvatar.svelte';
  import Menu from '#lib/components/Menu.svelte';
  import NotificationsMenu from '#lib/components/NotificationsMenu.svelte';
  import SettingsDrawer from '#lib/components/SettingsDrawer.svelte';
  import SignInButton from '#lib/components/SignInButton.svelte';
  import { malSignInPath } from '#lib/myanimelist-auth.js';
  import {
    notificationCount,
    refreshUnread,
    resetForUser,
  } from '#lib/notification-count.svelte.js';
  import { unreadBadgeText } from '#lib/notifications.js';
  import {
    accountMenuLists,
    headerAccount,
    headerList,
    HISTORY_PATH,
    signedInAccounts,
  } from '#lib/profile-links.js';
  import { SYNC_ENABLED } from '#lib/sync.js';
  import { isDomain, listPath as pathOfList } from '#lib/types/domain.js';
  import type { Preferences } from '#lib/types/preferences.js';
  import type { SessionUser } from '#lib/types/session-user.js';

  type Props = {
    /** The AniList account */
    user: SessionUser | null;
    /** The MyAnimeList account */
    malUser: SessionUser | null;
    /** Whether this site offers MyAnimeList sign-in */
    malEnabled: boolean;
    preferences: Preferences;
  };

  let { user, malUser, malEnabled, preferences }: Props = $props();

  const accounts = $derived(signedInAccounts(user, malUser, preferences.mainList));

  let settingsOpen = $state(false);
  const logoutFormId = $props.id();

  // The bell's count is the AniList account's, asked again after each page and on coming back to
  // the tab, no more than once a minute
  $effect.pre(() => resetForUser(user?.id ?? null));
  afterNavigate(() => {
    resetForUser(user?.id ?? null);
    void refreshUnread();
  });
  function onvisibilitychange() {
    if (document.visibilityState === 'visible') void refreshUnread();
  }
  const unread = $derived(user ? notificationCount.unread : 0);

  // The gear opens the settings drawer, except on the settings page, which already shows them. A
  // click meant for a new tab still opens the page there
  function openSettings(event: MouseEvent) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    if (page.url.pathname === '/settings') return;
    event.preventDefault();
    settingsOpen = true;
  }

  // Come back to the current page after signing in or out
  const redirectTo = $derived(page.url.pathname + page.url.search);
  // The header is about the signed-in user's own list: the one being looked at, or else their main
  // one. Its tabs lead there and its avatar is that account's. Signed out, the tabs lead to the list
  // being looked at
  const viewedList = $derived.by(() => {
    const { domain, username } = page.params;
    return domain && username && isDomain(domain) ? { domain, name: username } : null;
  });
  const account = $derived(headerAccount(accounts, viewedList));
  // Signed in to both, the other account's avatar sits behind the header's, showing the menu holds
  // both lists
  const otherAccount = $derived(accounts.find(({ domain }) => domain !== account?.domain));
  const navList = $derived(headerList(accounts, viewedList));
  const listPath = $derived(navList ? pathOfList(navList.domain, navList.name) : null);
  // Friends are the people someone follows on AniList
  const hasFriends = $derived(navList?.domain === 'anilist');
  const calendarView = $derived(page.url.searchParams.get('view') === 'calendar');
  // The tab of the page being looked at, in the order they're shown; -1 for none of them. Names
  // match whatever their case, as the services do, so a typed address still selects its tab
  const activeNav = $derived.by(() => {
    if (!listPath) return -1;
    const path = listPath.toLowerCase();
    switch (page.url.pathname.toLowerCase()) {
      case path:
        return calendarView ? 1 : 0;
      case `${path}/planning`:
        return 2;
      case `${path}/friends`:
        return 3;
      default:
        return -1;
    }
  });
</script>

<header>
  <nav aria-label="Main navigation" class:has-links={listPath !== null}>
    <div class="tw:navbar">
      <div class="tw:navbar-start">
        <div class="tw:dropdown">
          <a class="home-link" href="/home" aria-label="Yousoro home">
            <span class="brand-emblem">
              <!-- An anchor, You Watanabe's sailor emblem, drawn like the gear beside it -->
              <svg
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                width="22"
                height="22"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="5" r="3" />
                <path d="M12 22V8" />
                <path d="M8 11h8" />
                <path d="M5 12H2a10 10 0 0 0 20 0h-3" />
              </svg>
            </span>
            <span class="brand-type">Yousoro<span class="brand-dot">!</span></span>
          </a>
        </div>
      </div>

      {#if listPath}
        <div
          class="primary-links"
          class:has-selection={activeNav >= 0}
          style:--active-tab={Math.max(0, activeNav)}
          style:--tabs={hasFriends ? 4 : 3}
        >
          <a href={listPath} aria-current={activeNav === 0 ? 'page' : undefined}>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              aria-hidden="true"
              ><rect x="3" y="4" width="18" height="16" rx="3" /><path d="m10 9 5 3-5 3Z" /></svg
            >
            {accounts.length ? 'My anime' : 'Anime list'}
          </a>
          <a href={`${listPath}?view=calendar`} aria-current={activeNav === 1 ? 'page' : undefined}>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              aria-hidden="true"
              ><rect x="3" y="5" width="18" height="16" rx="3" /><path
                d="M7 3v4m10-4v4M3 11h18m-14 4h2m4 0h2"
              /></svg
            >
            Calendar
          </a>
          <a href={`${listPath}/planning`} aria-current={activeNav === 2 ? 'page' : undefined}>
            <!-- A bookmark: anime kept for later -->
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linejoin="round"
              aria-hidden="true"
              ><path d="M7 3h10a2 2 0 0 1 2 2v16l-7-4.5L5 21V5a2 2 0 0 1 2-2Z" /></svg
            >
            Planning
          </a>
          {#if hasFriends}<a
              href={`${listPath}/friends`}
              aria-current={activeNav === 3 ? 'page' : undefined}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                aria-hidden="true"
                ><circle cx="9" cy="8" r="3" /><path
                  d="M3 21v-2a6 6 0 0 1 12 0v2m1-16a3 3 0 0 1 0 6m3 10v-2a6 6 0 0 0-2-4"
                /></svg
              >
              Friends
            </a>{/if}
        </div>
      {/if}
      <div class="tw:navbar-end">
        <a
          class="utility-link"
          href="/settings"
          aria-label="Settings"
          title="Settings"
          aria-haspopup="dialog"
          onclick={openSettings}
        >
          <!-- A gear -->
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            width="22"
            height="22"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path
              d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
            />
          </svg>
        </a>
        <a
          class="utility-link github-link"
          href="https://github.com/Sylux6/yousoro"
          aria-label="GitHub repository"
          title="GitHub repository (opens in a new tab)"
          target="_blank"
          rel="noopener noreferrer"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            width="24"
            height="24"
            fill="currentColor"
          >
            <path
              d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"
            />
          </svg>
        </a>
        {#if user}
          <ActivityMenu>
            {#snippet trigger({ open, props })}
              <button
                type="button"
                class="utility-link menu-button"
                class:open
                {...props}
                aria-label="Friends' activity"
                title="Friends' activity"
              >
                <!-- A newspaper: the news from friends -->
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  width="22"
                  height="22"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path
                    d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"
                  />
                  <path d="M18 14h-8" />
                  <path d="M15 18h-5" />
                  <path d="M10 6h8v4h-8V6Z" />
                </svg>
              </button>
            {/snippet}
          </ActivityMenu>
          <NotificationsMenu>
            {#snippet trigger({ open, props })}
              <button
                type="button"
                class="utility-link menu-button"
                class:open
                {...props}
                aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
                title="Notifications"
              >
                <!-- A bell -->
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  width="22"
                  height="22"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
                  <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                </svg>
                {#if unread}<span class="unread-badge" aria-hidden="true"
                    >{unreadBadgeText(unread)}</span
                  >{/if}
              </button>
            {/snippet}
          </NotificationsMenu>
        {/if}

        {#if account}
          <Menu align="end">
            {#snippet trigger({ open, props })}
              <button
                type="button"
                class="account-trigger"
                class:open
                {...props}
                aria-label={`Signed in as ${[...new Set(accounts.map((signedIn) => signedIn.user.name))].join(' and ')}`}
              >
                <span class="account-avatars">
                  {#if otherAccount}<span class="other-avatar"
                      ><FriendAvatar {...otherAccount.user} size={24} /></span
                    >{/if}<FriendAvatar
                    {...account.user}
                    size={30}
                    ring={otherAccount ? 'var(--surface)' : undefined}
                  />
                </span>
                <svg
                  class="account-chevron"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.6"
                  aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg
                >
              </button>
            {/snippet}
            {#each accountMenuLists(accounts, account) as list (list.href)}
              <li class="list-choice">
                <a href={list.href} aria-current={list.current ? 'true' : undefined}
                  >{list.label}<span class="check" aria-hidden="true"
                    >{list.current ? '✓' : ''}</span
                  ></a
                >
              </li>
            {/each}
            <li class="history"><a href={HISTORY_PATH}>Recent changes</a></li>
            {#if SYNC_ENABLED && accounts.length > 1}
              <li class="sync"><a href="/sync">Sync lists</a></li>
            {/if}
            <li class="sign-out">
              <button type="submit" form={logoutFormId}>Sign out</button>
            </li>
          </Menu>
          <form id={logoutFormId} method="POST" action="/auth/logout">
            <input type="hidden" name="redirectTo" value={redirectTo} />
          </form>
        {:else if page.url.pathname !== '/home'}
          <!-- The home page has its own, larger sign-in buttons -->
          {#if malEnabled}
            <Menu align="end">
              {#snippet trigger({ open, props })}
                <button type="button" class="account-trigger sign-in-trigger" class:open {...props}>
                  Sign in
                  <svg
                    class="account-chevron"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.6"
                    aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg
                  >
                </button>
              {/snippet}
              <li>
                <button type="button" onclick={() => startAniListSignIn(redirectTo)}
                  >With AniList</button
                >
              </li>
              <li>
                <a href={malSignInPath(redirectTo)} data-sveltekit-reload>With MyAnimeList</a>
              </li>
            </Menu>
          {:else}
            <SignInButton compact {redirectTo} />
          {/if}
        {/if}
      </div>
    </div>
  </nav>
</header>

<SettingsDrawer {preferences} {user} {malUser} {malEnabled} bind:open={settingsOpen} />

<svelte:document {onvisibilitychange} />

<style>
  header {
    container: navigation / inline-size;
    position: relative;
    z-index: 20;
    margin: 0;
    border: 0;
    border-radius: 0;
    background: var(--surface);
    box-shadow: none;
    border-bottom: 1px solid var(--border-subtle);
  }
  nav {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 16px;
    max-width: 1600px;
    margin: 0 auto;
    padding: 8px 24px;
  }
  nav.has-links {
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  }
  .tw\:navbar {
    display: contents;
  }
  .tw\:navbar-start {
    width: auto;
    grid-column: 1;
    grid-row: 1;
  }
  .tw\:navbar-end {
    width: auto;
    gap: 4px;
    grid-column: -2;
    grid-row: 1;
    justify-self: end;
  }
  .home-link {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    border-radius: var(--radius-control);
    text-decoration: none;
  }
  .brand-emblem {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    flex: none;
    border: 0;
    border-radius: var(--radius-control);
    background: var(--you-blue-pale);
    color: var(--you-blue);
    box-shadow: none;
  }
  .brand-type {
    color: var(--text-heading);
    font-size: 1.1rem;
    font-weight: 700;
    letter-spacing: -0.025em;
    line-height: 1.1;
  }
  .brand-dot {
    color: var(--you-blue);
  }
  .utility-link {
    display: grid;
    place-items: center;
    min-width: 44px;
    height: 44px;
    color: var(--text-accent);
    border-radius: var(--radius-control);
    transition: background 160ms ease;
  }
  .utility-link:hover {
    background: var(--you-blue-pale);
  }
  .github-link {
    opacity: 0.7;
  }
  /* The buttons that open the activity and notifications dropdowns */
  .menu-button {
    position: relative;
    padding: 0;
    border: 0;
    background: transparent;
    cursor: pointer;
  }
  .menu-button.open {
    background: var(--you-blue-pale);
    color: var(--you-blue);
  }
  /*
   * The count, on the bell's corner; the button's name says it to screen readers. Neutral, as blue is
   * for actions and selection, and the heading colour stands out on the bar in either theme
   */
  .unread-badge {
    position: absolute;
    top: 4px;
    right: 2px;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border: 2px solid var(--surface);
    border-radius: 999px;
    background: var(--text-heading);
    color: var(--surface);
    font-size: 0.65rem;
    font-weight: 700;
    line-height: 14px;
    text-align: center;
    font-variant-numeric: tabular-nums;
    box-sizing: border-box;
  }
  .github-link:hover {
    opacity: 1;
  }
  .tw\:navbar-end > form {
    display: none;
  }
  .account-trigger {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-height: 44px;
    margin-left: 6px;
    padding: 5px 8px 5px 5px;
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-control);
    background: var(--surface);
    color: var(--text-accent);
    cursor: pointer;
  }
  /*
   * The other account's avatar, smaller, tucks behind the header account's, which a ring in the
   * button's colour sets apart
   */
  .account-avatars {
    display: flex;
    align-items: center;
  }
  .other-avatar {
    display: flex;
    margin-right: -8px;
  }
  .account-chevron {
    width: 14px;
    height: 14px;
    transition: transform 160ms ease;
  }
  .account-trigger.open {
    border-color: var(--you-blue);
  }
  .open .account-chevron {
    transform: rotate(180deg);
  }
  /*
   * The menu's items come from the shared menu; its list choice and sign-out are the header's. A
   * check at the end marks the list the header is about, so the names line up with the items
   * below. A line sets the recent changes, syncing and signing out apart from that choice, when
   * there is one
   */
  .list-choice a {
    gap: 16px;
  }
  .list-choice .check {
    flex: none;
    width: 0.8em;
    margin-left: auto;
    color: var(--you-blue);
    text-align: center;
  }
  li + .history {
    margin-top: 4px;
    padding-top: 4px;
    border-top: 1px solid var(--border-subtle);
  }
  .home-link:focus-visible,
  .utility-link:focus-visible,
  .account-trigger:focus-visible {
    outline: 3px solid var(--you-blue);
    outline-offset: 3px;
  }
  .sign-out button {
    color: var(--text-accent);
  }
  .sign-in-trigger {
    padding: 8px 10px 8px 14px;
    color: var(--text-heading);
    font-size: 0.875rem;
    font-weight: 600;
    white-space: nowrap;
  }
  .primary-links {
    position: relative;
    isolation: isolate;
    grid-column: 2;
    grid-row: 1;
    display: grid;
    grid-template-columns: repeat(var(--tabs), minmax(0, 1fr));
    justify-content: center;
    gap: 4px;
  }
  .primary-links::before {
    content: '';
    position: absolute;
    inset: 0 auto 0 0;
    width: calc((100% - (var(--tabs) - 1) * 4px) / var(--tabs));
    border-radius: var(--radius-control);
    background: var(--you-blue-pale);
    transform: translateX(calc(var(--active-tab) * (100% + 4px)));
    opacity: 0;
    transition:
      transform 240ms cubic-bezier(0.22, 1, 0.36, 1),
      opacity 160ms ease;
    pointer-events: none;
  }
  .primary-links.has-selection::before {
    opacity: 1;
  }
  .primary-links a {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 44px;
    padding: 0 16px;
    border-radius: var(--radius-control);
    font-size: 0.85rem;
    font-weight: 600;
    color: var(--text-accent);
    text-decoration: none;
    white-space: nowrap;
    transition:
      color 160ms ease,
      background 160ms ease,
      box-shadow 160ms ease;
  }
  .primary-links a:hover {
    background: var(--you-blue-pale);
  }
  .primary-links a[aria-current='page'] {
    color: var(--you-blue);
    background: transparent;
  }
  .primary-links a[aria-current='page'] svg {
    color: currentColor;
  }
  .primary-links svg {
    width: 18px;
    height: 18px;
    flex: none;
    transition: color 160ms ease;
  }
  .primary-links a:focus-visible {
    outline: 3px solid var(--you-blue);
    outline-offset: 2px;
  }
  /*
   * The tabs move to a row of their own before the icons beside them would cover them: signed in to
   * both services, with every icon showing, they meet at about 1130px. In rem, as the tabs' labels
   * grow with the text
   */
  @container navigation (max-width: 71rem) {
    nav.has-links {
      grid-template-columns: minmax(0, 1fr) auto;
      row-gap: 4px;
    }
    .primary-links {
      grid-row: 2;
      grid-column: 1 / -1;
      justify-self: center;
    }
  }
  @container navigation (max-width: 600px) {
    nav {
      padding: 5px 12px;
      gap: 8px;
    }
    .github-link {
      display: none;
    }
    .primary-links {
      width: 100%;
    }
    .primary-links a {
      padding: 0 10px;
      gap: 6px;
      font-size: 0.8rem;
    }
    .brand-type {
      font-size: 1.1rem;
    }
    .home-link {
      gap: 8px;
    }
    .account-trigger {
      margin-left: 0;
    }
  }
  /* Four tabs don't fit side by side on a phone, so each label goes under its icon */
  @container navigation (max-width: 480px) {
    .primary-links a {
      flex-direction: column;
      gap: 4px;
      padding: 7px 4px;
      font-size: 0.75rem;
    }
  }
  /*
   * Narrower than the smallest iPhones, the other account's avatar would push the icons into the
   * name. In rem, as the name grows with the text size
   */
  @container navigation (max-width: 23.375rem) {
    .other-avatar {
      display: none;
    }
  }
  @container navigation (max-width: 360px) {
    .tw\:navbar-end {
      gap: 0;
    }
    .account-chevron {
      display: none;
    }
    .account-trigger {
      padding: 5px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .utility-link,
    .account-chevron,
    .primary-links a,
    .primary-links svg,
    .primary-links::before {
      transition: none;
    }
  }
</style>
