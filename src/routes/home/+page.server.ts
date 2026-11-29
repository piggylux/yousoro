import { redirect } from '@sveltejs/kit';

import { ownListPath } from '#lib/server/redirect.js';

import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  // Signed-in visitors go straight to their own list
  const list = ownListPath(locals);
  if (list) redirect(303, list);
};
