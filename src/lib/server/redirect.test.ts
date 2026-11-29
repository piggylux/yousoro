import { describe, expect, it } from 'vitest';

import { ownListPath, safeRedirectPath } from '#lib/server/redirect.js';
import { DEFAULT_PREFERENCES, type Preferences } from '#lib/types/preferences.js';

describe('ownListPath', () => {
  const session = { token: 'a.b.c', user: { id: 1, name: 'Piggy lux', avatarUrl: null } };
  const malSession = {
    token: 'mal',
    refreshToken: 'refresh',
    expiresAt: 0,
    user: { id: 2, name: 'MalUser', avatarUrl: null },
  };
  const locals = (signedIn: Partial<App.Locals>, mainList?: Preferences['mainList']) => ({
    session: null,
    malSession: null,
    ...signedIn,
    preferences: { ...DEFAULT_PREFERENCES, ...(mainList && { mainList }) },
  });

  it('is null when signed out', () => {
    expect(ownListPath(locals({}))).toBeNull();
  });

  it('is the AniList list of someone signed in with AniList, with the name made safe for a path', () => {
    expect(ownListPath(locals({ session }))).toBe('/user/anilist/Piggy%20lux');
  });

  it('is the MyAnimeList list of someone signed in with MyAnimeList alone', () => {
    expect(ownListPath(locals({ malSession }))).toBe('/user/myanimelist/MalUser');
  });

  it('is the main list of someone signed in to both', () => {
    expect(ownListPath(locals({ session, malSession }))).toBe('/user/anilist/Piggy%20lux');
    expect(ownListPath(locals({ session, malSession }, 'myanimelist'))).toBe(
      '/user/myanimelist/MalUser'
    );
  });

  it('is the list of the one account signed in, whichever list was main before', () => {
    expect(ownListPath(locals({ session }, 'myanimelist'))).toBe('/user/anilist/Piggy%20lux');
    expect(ownListPath(locals({ malSession }, 'anilist'))).toBe('/user/myanimelist/MalUser');
  });
});

describe('safeRedirectPath', () => {
  it.each([
    ['/user/anilist/Piggylux', '/user/anilist/Piggylux'],
    ['/user/anilist/Piggylux?x=1#top', '/user/anilist/Piggylux?x=1#top'],
  ])('keeps a path on this site: %s', (path, expected) => {
    expect(safeRedirectPath(path)).toBe(expected);
  });

  it.each([
    ['another site', 'https://evil.example/'],
    ['a protocol-relative URL', '//evil.example'],
    ['a tab trick', '/\t/evil.example'],
    ['a newline trick', '/\n/evil.example'],
    ['a backslash trick', '/\\evil.example'],
    ['a script URL', 'javascript:alert(1)'],
    ['a relative path', 'home'],
    ['a non-string', 42],
  ])('sends %s to /home', (_, path) => {
    expect(safeRedirectPath(path)).toBe('/home');
  });
});
