import { redirect } from '@sveltejs/kit';

import { ownListPath } from '#lib/server/redirect.js';

import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  // Signed-in visitors go straight to their own list, rather than by way of /home, which would send
  // them there with a second round trip. The site's address stays /home for everyone else
  const list = ownListPath(locals);
  if (list) redirect(303, list);
  redirect(308, '/home');
};
