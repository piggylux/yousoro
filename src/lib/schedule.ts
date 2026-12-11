import { ANILIST_GRAPHQL_URL } from '#lib/anime-search.js';
import { aniListRetryAfter } from '#lib/read-retry.js';
import type { ScheduledEpisode, ScheduleResult } from '#lib/types/schedule.js';

/*
 * The episode calendar asks AniList straight from the browser, as the anime search does, so each
 * calendar counts against the viewer's own AniList allowance rather than the app's, which every
 * list load and save shares. Airings are public, so no sign-in token is sent. A batch of up to 500
 * anime takes a request for each 50 airings in the four weeks, up to 4 of them: a list airing 30
 * weekly shows needs 3. A calendar opened again within the hour, in the same visit, asks nothing
 */
const SCHEDULE_QUERY = `query ($ids: [Int], $from: Int, $until: Int, $page: Int) {
  Page(page: $page, perPage: 50) {
    pageInfo { hasNextPage }
    airingSchedules(mediaId_in: $ids, airingAt_greater: $from, airingAt_lesser: $until, sort: TIME) {
      mediaId episode airingAt
    }
  }
}`;
/** Pages of airings one batch may ask for: 200, as many as a list airing 50 weekly shows has */
const MAX_PAGES = 4;

const cache = new Map<string, { result: ScheduleResult; reuseUntil: number; expiresAt: number }>();
const pending = new Map<string, Promise<ScheduleResult>>();
let retryAt = 0;
export const getScheduleRetryAt = () => retryAt;
/** Also enforce retention for fallback data that is already being displayed. */
export function scheduleExpired(result: ScheduleResult | null, now: number): boolean {
  return Boolean(
    result?.stale && result.fetchedAt !== undefined && now >= result.fetchedAt + 24 * 60 * 60 * 1000
  );
}
export class ScheduleUnavailable extends Error {
  constructor(
    message: string,
    public retryAt = 0
  ) {
    super(message);
  }
}

async function readBatch(
  batch: number[],
  from: number,
  until: number,
  refresh: boolean
): Promise<ScheduleResult> {
  const key = `${from}:${until}:${batch.join(',')}`;
  const cached = cache.get(key);
  if (
    cached &&
    cached.reuseUntil > Date.now() &&
    cached.expiresAt > Date.now() &&
    (!refresh || (!cached.result.partial && !cached.result.stale))
  )
    return cached.result;
  const fallback = () => {
    if (!cached || cached.expiresAt <= Date.now()) return null;
    const result = { ...cached.result, stale: true };
    cache.set(key, { ...cached, result, reuseUntil: Date.now() + 30_000 });
    return result;
  };
  if (Date.now() < retryAt) {
    const saved = fallback();
    if (saved) return saved;
    throw new ScheduleUnavailable('AniList is busy. Please wait before retrying.', retryAt);
  }
  const previous = pending.get(key);
  if (previous) return previous;
  const request = askAniList(batch, from, until)
    .then((answer) => {
      if (answer.retryAfter) retryAt = Math.max(retryAt, Date.now() + answer.retryAfter * 1000);
      // A page AniList didn't give leaves out airings the last answer still has, so they're kept
      // and labelled stale, expiring with that answer rather than this one
      const data =
        answer.partialReason === 'unavailable' && cached && cached.expiresAt > Date.now()
          ? withEarlier(answer, cached.result)
          : answer;
      if (cache.size >= 50) cache.delete(cache.keys().next().value!);
      const fetchedAt = data.fetchedAt ?? Date.now();
      cache.set(key, {
        result: { ...data, fetchedAt },
        reuseUntil:
          data.stale || (data.partial && data.partialReason !== 'limit')
            ? Date.now() + 30_000
            : fetchedAt + 60 * 60 * 1000,
        expiresAt: fetchedAt + 24 * 60 * 60 * 1000,
      });
      return { ...data, fetchedAt };
    })
    .catch((err) => {
      const saved = fallback();
      if (saved) return saved;
      throw err instanceof ScheduleUnavailable
        ? err
        : new ScheduleUnavailable(
            'Could not load the full schedule. Your next known episodes are still shown.'
          );
    })
    .finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

/** A partial answer completed with the airings an earlier answer had that it lacks */
function withEarlier(answer: ScheduleResult, earlier: ScheduleResult): ScheduleResult {
  const episodes = new Map(answer.episodes.map((e) => [`${e.mediaId}:${e.episode}`, e]));
  for (const e of earlier.episodes) {
    if (!episodes.has(`${e.mediaId}:${e.episode}`)) episodes.set(`${e.mediaId}:${e.episode}`, e);
  }
  return {
    ...answer,
    episodes: [...episodes.values()].sort(
      (a, b) => a.airsAt - b.airsAt || a.mediaId - b.mediaId || a.episode - b.episode
    ),
    stale: true,
    fetchedAt: Math.min(answer.fetchedAt ?? Date.now(), earlier.fetchedAt ?? Date.now()),
  };
}

/** Thrown for a page AniList didn't give, with the seconds to wait when it asked for a pause */
class PageUnavailable extends Error {
  constructor(public retryAfter = 0) {
    super('AniList did not give the schedule');
  }
}

async function askPage(ids: number[], from: number, until: number, page: number) {
  const response = await fetch(ANILIST_GRAPHQL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      query: SCHEDULE_QUERY,
      variables: { ids, from: from - 1, until, page },
    }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 429) throw new PageUnavailable(aniListRetryAfter(response.headers));
  const answer = await response.json().catch(() => null);
  const data = answer?.data?.Page;
  // An answer with errors may still carry data, but not all of it, so it isn't used
  if (!response.ok || answer?.errors?.length || !Array.isArray(data?.airingSchedules)) {
    throw new PageUnavailable();
  }
  return data as {
    pageInfo: { hasNextPage: boolean } | null;
    airingSchedules: { mediaId: number; episode: number; airingAt: number }[];
  };
}

/**
 * The episodes of a batch of anime airing from `from` until `until`, in Unix seconds, page by
 * page. A page that fails after the first leaves the result partial; the first failing leaves
 * nothing to show, so it throws
 */
async function askAniList(ids: number[], from: number, until: number): Promise<ScheduleResult> {
  const requested = new Set(ids);
  const episodes = new Map<string, ScheduledEpisode>();
  let partial = false;
  let partialReason: ScheduleResult['partialReason'];
  let retryAfter = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    let data: Awaited<ReturnType<typeof askPage>>;
    try {
      data = await askPage(ids, from, until, page);
    } catch (err) {
      const wait = err instanceof PageUnavailable ? err.retryAfter : 0;
      if (wait) retryAt = Math.max(retryAt, Date.now() + wait * 1000);
      if (page === 1) {
        throw new ScheduleUnavailable(
          'Could not load the full schedule. Your next known episodes are still shown.',
          retryAt
        );
      }
      partial = true;
      partialReason = 'unavailable';
      retryAfter = wait;
      break;
    }
    for (const { mediaId, episode, airingAt } of data.airingSchedules) {
      if (requested.has(mediaId) && airingAt >= from && airingAt < until)
        episodes.set(`${mediaId}:${episode}`, { mediaId, episode, airsAt: airingAt * 1000 });
    }
    partial = Boolean(data.pageInfo?.hasNextPage);
    if (!partial) break;
  }
  return {
    episodes: [...episodes.values()].sort(
      (a, b) => a.airsAt - b.airsAt || a.mediaId - b.mediaId || a.episode - b.episode
    ),
    partial,
    fetchedAt: Date.now(),
    ...(partial ? { partialReason: partialReason ?? 'limit' } : {}),
    ...(retryAfter ? { retryAfter } : {}),
  };
}

/** Public airing metadata only; no list titles, profiles, tokens or persistent storage. */
export async function loadSchedule(
  mediaIds: number[],
  from: number,
  until: number,
  refresh = false
): Promise<ScheduleResult> {
  const ids = [...new Set(mediaIds)].sort((a, b) => a - b);
  const result: ScheduleResult = { episodes: [], partial: false };
  for (let start = 0; start < ids.length; start += 500) {
    let part: ScheduleResult;
    try {
      part = await readBatch(ids.slice(start, start + 500), from, until, refresh);
    } catch (err) {
      if (start === 0) throw err;
      return {
        ...result,
        partial: true,
        partialReason: 'unavailable',
        ...(retryAt > Date.now() ? { retryAfter: Math.ceil((retryAt - Date.now()) / 1000) } : {}),
      };
    }
    result.episodes.push(...part.episodes);
    result.partial ||= part.partial;
    if (part.stale) result.stale = true;
    if (part.fetchedAt)
      result.fetchedAt = Math.min(result.fetchedAt ?? part.fetchedAt, part.fetchedAt);
    if (part.partialReason)
      result.partialReason =
        result.partialReason === 'unavailable' ? 'unavailable' : part.partialReason;
    if (part.retryAfter) result.retryAfter = Math.max(result.retryAfter ?? 0, part.retryAfter);
  }
  return result;
}
