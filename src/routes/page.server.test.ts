import { describe, expect, it } from 'vitest';

import { DEFAULT_PREFERENCES } from '#lib/types/preferences.js';

import { load } from './+page.server';

function arrive(locals: Partial<App.Locals>) {
  const event = {
    locals: { session: null, malSession: null, preferences: DEFAULT_PREFERENCES, ...locals },
  };
  return Promise.resolve().then(() => load(event as unknown as Parameters<typeof load>[0]));
}

describe("the site's address", () => {
  it('takes signed-in visitors straight to their own list, for this visit only', async () => {
    const session = { token: 'a.b.c', user: { id: 1, name: 'Piggylux', avatarUrl: null } };
    await expect(arrive({ session })).rejects.toMatchObject({
      status: 303,
      location: '/user/anilist/Piggylux',
    });
  });

  it('moves everyone else to /home for good', async () => {
    await expect(arrive({})).rejects.toMatchObject({ status: 308, location: '/home' });
  });
});
