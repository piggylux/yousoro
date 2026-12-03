import { isUserName } from '#lib/match.js';
import { isNotificationType } from '#lib/notifications.js';
import type { NyaaSeries } from '#lib/nyaa.js';
import { retryAfterSeconds } from '#lib/read-retry.js';
import { DEFAULT_SCORE_FORMAT, isScoreFormat, toScore100, type ScoreFormat } from '#lib/score.js';
import {
  fingerprint,
  pauseAniList,
  takeAniListRequest,
  type RequestPriority,
} from '#lib/server/rate-limit.js';
import { fromAniListStatistics, type AniListStatistics } from '#lib/server/season-taste.js';
import type { ActivityPage, FriendActivity } from '#lib/types/activity.js';
import type { AiringStatus, Sequel } from '#lib/types/anime.js';
import { OTHER_LISTS, type ListedIds, type OtherList } from '#lib/types/api.js';
import type { FriendWatchingResult, SharedAnime } from '#lib/types/friend-watching.js';
import type { TasteProfile } from '#lib/types/match.js';
import type {
  AppNotification,
  NotificationMedia,
  NotificationsPage,
} from '#lib/types/notification.js';
import type { ScheduleResult, ScheduledEpisode } from '#lib/types/schedule.js';
import type { SeasonTaste } from '#lib/types/season.js';
import type { AnimeYear } from '#lib/types/wrapped.js';

const ANILIST_URL = 'https://graphql.anilist.co';
const publicCache = new Map<string, { data: unknown; expiresAt: number }>();
const pendingReads = new Map<string, Promise<unknown>>();
const airingCache = new Map<
  number,
  { since: number; airingAt: number | null; expiresAt: number }
>();
const MAX_CACHE_ENTRIES = 100;

const MEDIA_FIELDS = `
  id
  idMal
  title { romaji english }
  synonyms
  status
  episodes
  coverImage { extraLarge }
  endDate { year month day }
  nextAiringEpisode { episode airingAt }
  isAdult
  meanScore
`;

export type AniListMedia = {
  id: number;
  /** The same anime's id on MyAnimeList, when AniList knows it */
  idMal: number | null;
  title: { romaji: string; english: string | null };
  /** Other names the anime goes by, in any language; AniList may send null instead of a list */
  synonyms: string[] | null;
  status: AiringStatus;
  episodes: number | null;
  coverImage: { extraLarge: string };
  endDate: { year: number | null; month: number | null; day: number | null };
  /** `airingAt` is Unix time in seconds */
  nextAiringEpisode: { episode: number; airingAt: number } | null;
  /** AniList's flag for adult (18+) titles */
  isAdult: boolean;
  /** The average of all AniList users' scores, out of 100; null until enough have scored it */
  meanScore: number | null;
};

export type AniListEntry = {
  /** CURRENT is "Watching"; REPEATING is "Rewatching" */
  status: 'CURRENT' | 'REPEATING';
  progress: number;
  /** The user's score, in their own score format; 0 when they haven't scored it */
  score: number;
  /** Unix time in seconds of the last change to the entry, or 0 when AniList doesn't know */
  updatedAt: number;
  media: AniListMedia;
};

type GraphQLResponse<T> = {
  data: T | null;
  errors?: { message: string; status?: number }[];
};

/** Thrown when AniList rejects the access token, e.g. once a user's token has expired. */
export class AniListTokenError extends Error {}

/** Thrown when AniList has no user by the requested name. */
export class AniListNotFoundError extends Error {}

export class AniListRateLimitError extends Error {
  constructor(public retryAfter: number) {
    super('AniList request limit reached, please try again shortly');
  }
}

/**
 * Sends a query as the given user, or anonymously when there is no token. Public data needs no
 * token, so the app never holds credentials of its own.
 */
async function query<T>(
  query: string,
  variables: Record<string, unknown>,
  token?: string,
  /**
   * `cacheTtlMs: 0` coalesces a public read while pending without storing its answer here. `cost`
   * is how many requests AniList counts the query as: one for each page it asks for by name
   */
  options: { cacheTtlMs?: number; priority?: RequestPriority; cost?: number } = {}
): Promise<T> {
  const readKey = query.trimStart().startsWith('query')
    ? fingerprint(JSON.stringify([query, variables, token || null]))
    : null;
  // Authenticated reads are only coalesced while pending, never stored in the public cache.
  const cacheKey =
    !token && readKey && options.cacheTtlMs !== 0 ? `yousoro:public:${readKey}` : null;
  if (cacheKey) {
    const cached = publicCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.data as T;
    publicCache.delete(cacheKey);
  }
  if (readKey && pendingReads.has(readKey)) return pendingReads.get(readKey) as Promise<T>;
  // A post-save reload must never join a read that started before the write.
  if (!readKey) pendingReads.clear();
  const pending = sendQuery<T>(query, variables, token, options.priority, options.cost)
    .then((data) => {
      if (cacheKey) {
        if (publicCache.size >= MAX_CACHE_ENTRIES)
          publicCache.delete(publicCache.keys().next().value!);
        publicCache.set(cacheKey, { data, expiresAt: Date.now() + (options.cacheTtlMs ?? 30_000) });
      }
      return data;
    })
    .finally(() => {
      if (!readKey) pendingReads.clear();
      else if (pendingReads.get(readKey) === pending) pendingReads.delete(readKey);
    });
  if (readKey && pendingReads.size < MAX_CACHE_ENTRIES) pendingReads.set(readKey, pending);
  return pending;
}

async function sendQuery<T>(
  query: string,
  variables: Record<string, unknown>,
  token?: string,
  priority?: RequestPriority,
  cost?: number
): Promise<T> {
  const budget = await (cost ? takeAniListRequest(priority, cost) : takeAniListRequest(priority));
  if (!budget.allowed) throw new AniListRateLimitError(budget.retryAfter);
  const response = await fetch(ANILIST_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(10_000),
    redirect: 'error',
    cache: 'no-store',
  });
  if (response.status === 429) {
    const retryAfter = retryAfterSeconds(response.headers.get('Retry-After'));
    await pauseAniList(retryAfter);
    throw new AniListRateLimitError(retryAfter);
  }
  const body: GraphQLResponse<T> = await response.json();

  if (!response.ok || body.errors || !body.data) {
    const messages = body.errors?.map((error) => error.message).join(', ') ?? response.statusText;
    if (body.errors?.some((error) => error.message === 'Invalid token')) {
      throw new AniListTokenError(messages);
    }
    if (body.errors?.some((error) => error.status === 404)) {
      throw new AniListNotFoundError(messages);
    }
    throw new Error(`AniList API returned ${response.status}: ${messages}`);
  }

  return body.data;
}

/** Ids in groups of 50, the most one page of AniList results holds */
function inPages(ids: number[]): number[][] {
  const unique = [...new Set(ids)];
  return Array.from({ length: Math.ceil(unique.length / 50) }, (_, i) =>
    unique.slice(i * 50, i * 50 + 50)
  );
}

/*
 * The ids alone of the anime on the owner's other lists, by list, read along with their own
 * Watching list so the anime search can tell where those it finds are, without a request of its
 * own. About 20 bytes an anime: 18 KB for a list of 1,000
 */
const LISTED_IDS = `
  listed: MediaListCollection(
    userName: $userName
    type: ANIME
    status_in: [${OTHER_LISTS.join(', ')}]
  ) {
    lists { status isCustomList entries { mediaId } }
  }`;

/**
 * The ids on each list, each once. Custom lists repeat anime that are on a status list, and a
 * completed list split by format is several lists of one status
 */
function listedIds(
  lists: { status: string | null; isCustomList: boolean; entries: { mediaId: number }[] }[]
): ListedIds {
  const ids: Partial<Record<OtherList, Set<number>>> = {};
  for (const { status, isCustomList, entries } of lists) {
    if (isCustomList || !OTHER_LISTS.includes(status as OtherList)) continue;
    const list = (ids[status as OtherList] ??= new Set());
    for (const { mediaId } of entries) list.add(mediaId);
  }
  return Object.fromEntries(Object.entries(ids).map(([list, set]) => [list, [...set]]));
}

/**
 * Fetches a user's "Watching" and "Rewatching" lists, media details included, in one request. A
 * read for something decorative, like a badge, can give way first when AniList is busy. With
 * `withListed`, the same request also gives the AniList ids of the anime on their other lists
 */
export async function getWatchingEntries(
  userName: string,
  token?: string,
  priority?: RequestPriority,
  withListed = false
): Promise<{
  userId: number;
  userName: string;
  avatarUrl: string | null;
  /** How the user scores anime, which their entries' scores are in */
  scoreFormat: ScoreFormat;
  entries: AniListEntry[];
  /** Only with `withListed` */
  listedIds?: ListedIds;
}> {
  const data = await query<{
    MediaListCollection: {
      user: {
        id: number;
        name: string;
        avatar: { large: string | null } | null;
        mediaListOptions: { scoreFormat: string | null } | null;
      };
      lists: { isCustomList: boolean; entries: AniListEntry[] }[];
    };
    listed?: {
      lists: { status: string | null; isCustomList: boolean; entries: { mediaId: number }[] }[];
    } | null;
  }>(
    `query ($userName: String) {
      MediaListCollection(userName: $userName, type: ANIME, status_in: [CURRENT, REPEATING]) {
        user { id name avatar { large } mediaListOptions { scoreFormat } }
        lists {
          isCustomList
          entries {
            status
            progress
            score
            updatedAt
            media { ${MEDIA_FIELDS} }
          }
        }
      }${withListed ? LISTED_IDS : ''}
    }`,
    { userName },
    token,
    { priority }
  );

  return {
    ...(withListed && { listedIds: listedIds(data.listed?.lists ?? []) }),
    userId: data.MediaListCollection.user.id,
    userName: data.MediaListCollection.user.name,
    avatarUrl: data.MediaListCollection.user.avatar?.large ?? null,
    scoreFormat: isScoreFormat(data.MediaListCollection.user.mediaListOptions?.scoreFormat)
      ? data.MediaListCollection.user.mediaListOptions.scoreFormat
      : DEFAULT_SCORE_FORMAT,
    // Custom lists repeat entries that already appear in the status list
    entries: onePerAnime(
      data.MediaListCollection.lists
        .filter((list) => !list.isCustomList)
        .flatMap((list) => list.entries)
    ),
  };
}

/** A date AniList keeps in parts, any of which may be unknown */
type FuzzyDate = { year: number | null; month: number | null; day: number | null };

const FUZZY_DATE_FIELDS = 'year month day';

/*
 * Only what a planned anime's row shows: plan lists run to over a thousand anime, all read in one
 * request, so alternative titles and airing details are left out. The cover is the smallest size,
 * as rows show it as a thumbnail. AniList sends every relation of an anime, as it can't be asked
 * for sequels alone, so a relation only carries what a sequel that isn't planned shows: its title,
 * whether it's out and whether it's adult. That still adds about two fifths to the answer, which
 * grows with the list: from 705 KB to about 1 MB for one of 1,325 anime
 */
const PLANNED_FIELDS = `
  id
  idMal
  title { romaji english }
  status
  episodes
  coverImage { medium }
  isAdult
  meanScore
  genres
  startDate { ${FUZZY_DATE_FIELDS} }
  relations { edges { relationType node { id type status isAdult title { romaji } } } }
`;

export type AniListPlannedEntry = {
  /** Unix time in seconds of the last change to the entry, or 0 when AniList doesn't know */
  updatedAt: number;
  media: {
    id: number;
    idMal: number | null;
    title: { romaji: string; english: string | null };
    status: AiringStatus;
    episodes: number | null;
    coverImage: { medium: string | null } | null;
    isAdult: boolean;
    meanScore: number | null;
    /** Null where AniList sends none, which its schema allows */
    genres: string[] | null;
    /** Null for an anime AniList has no date for at all, as its schema allows */
    startDate: FuzzyDate | null;
    /**
     * What AniList links the anime to: its prequels, and its sequels that are anime. Everything
     * else it sends is left out before the list is kept. Null where AniList sends no connection,
     * which its schema allows and one entry must not fail a whole list on
     */
    relations: { edges: PlannedRelation[] } | null;
  };
};

type PlannedRelation = {
  relationType: string;
  node: {
    id: number;
    type: 'ANIME' | 'MANGA' | null;
    status: AiringStatus | null;
    isAdult: boolean | null;
    title: { romaji: string } | null;
  };
};

// Of an anime's relations, only its prequels and the anime that continue it are read
const isRead = ({ relationType, node }: PlannedRelation) =>
  relationType === 'PREQUEL' || (relationType === 'SEQUEL' && node.type === 'ANIME');

type PlanningList = { userId: number; userName: string; entries: AniListPlannedEntry[] };

/*
 * Planning lists change rarely and can be large, so anonymous reads are kept a while, trimmed and
 * apart from the public cache, as taste profiles are
 */
const planningCache = new Map<string, { list: PlanningList; expiresAt: number }>();
const PLANNING_TTL_MS = 5 * 60 * 1000;
const MAX_PLANNING_LISTS = 20;

/**
 * A user's "Planning" list, in one request. With a token, as the signed-in viewer, which shows them
 * their own private entries and lists they're allowed to see; anonymous reads are kept for five
 * minutes. A whole plan list can wait, so it gives way to watching lists and saves when AniList is
 * busy
 */
export async function getPlanningEntries(userName: string, token?: string): Promise<PlanningList> {
  // AniList ignores case in names, so every spelling shares one read
  const key = userName.toLowerCase();
  if (!token) {
    const cached = planningCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.list;
  }

  const data = await query<{
    MediaListCollection: {
      user: { id: number; name: string };
      lists: { isCustomList: boolean; entries: AniListPlannedEntry[] }[];
    };
  }>(
    `query ($userName: String) {
      MediaListCollection(userName: $userName, type: ANIME, status_in: [PLANNING]) {
        user { id name }
        lists {
          isCustomList
          entries {
            updatedAt
            media { ${PLANNED_FIELDS} }
          }
        }
      }
    }`,
    // One spelling, so simultaneous reads of the list share one request
    { userName: key },
    token,
    { cacheTtlMs: 0, priority: 'optional' }
  );

  const { user, lists } = data.MediaListCollection;
  const list: PlanningList = {
    userId: user.id,
    userName: user.name,
    // Custom lists repeat entries that already appear in the status list
    entries: onePerAnime(
      lists.filter((list) => !list.isCustomList).flatMap((list) => list.entries)
    ).map(({ updatedAt, media }) => ({
      updatedAt,
      media: {
        ...media,
        relations: media.relations && { edges: media.relations.edges.filter(isRead) },
      },
    })),
  };
  if (!token) {
    planningCache.delete(key);
    if (planningCache.size >= MAX_PLANNING_LISTS)
      planningCache.delete(planningCache.keys().next().value!);
    planningCache.set(key, { list, expiresAt: Date.now() + PLANNING_TTL_MS });
  }
  return list;
}

/** Someone's taste and lists, as the season page reads them, with whose they are */
export type TasteList = { userId: number; userName: string; taste: SeasonTaste };

/*
 * Taste changes slowly, so anonymous reads are kept a while, trimmed and apart from the public
 * cache, as plan lists are
 */
const seasonTasteCache = new Map<string, { list: TasteList; expiresAt: number }>();
const SEASON_TASTE_TTL_MS = 10 * 60 * 1000;
const MAX_SEASON_TASTES = 20;

/**
 * Someone's taste, for ranking a season's anime for them, in one request: AniList's statistics of
 * their list by genre, tag and studio, and the ids alone of the anime on each of their lists, with
 * their progress and scores out of 100. About 30 bytes an anime. With a token, as the signed-in
 * viewer, which shows them their own private entries and lists they're allowed to see; anonymous
 * reads are kept for ten minutes. It gives way to watching lists and saves when AniList is busy
 */
export async function getSeasonTaste(userName: string, token?: string): Promise<TasteList> {
  // Anyone can ask for any name, and a name that can't exist would still spend a request
  if (!isUserName(userName)) throw new AniListNotFoundError(`No AniList user named ${userName}`);
  // AniList ignores case in names, so every spelling shares one read
  const key = userName.toLowerCase();
  if (!token) {
    const cached = seasonTasteCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.list;
  }

  const { User, MediaListCollection } = await query<{
    User: { id: number; name: string; statistics: { anime: AniListStatistics } };
    MediaListCollection: {
      lists: {
        isCustomList: boolean;
        entries: {
          mediaId: number;
          status: string;
          progress: number | null;
          score: number | null;
          updatedAt: number;
        }[];
      }[];
    };
  }>(
    `query ($userName: String) {
      User(name: $userName) {
        id
        name
        statistics {
          anime {
            count
            meanScore
            standardDeviation
            genres(sort: COUNT_DESC) { genre count meanScore }
            tags(limit: 100, sort: COUNT_DESC) { tag { name isAdult } count meanScore }
            studios(limit: 50, sort: COUNT_DESC) {
              studio { name isAnimationStudio }
              count
              meanScore
            }
          }
        }
      }
      MediaListCollection(userName: $userName, type: ANIME) {
        lists {
          isCustomList
          entries { mediaId status progress score(format: POINT_100) updatedAt }
        }
      }
    }`,
    // One spelling, so simultaneous reads of the list share one request
    { userName: key },
    token,
    { cacheTtlMs: 0, priority: 'optional' }
  );

  // Custom lists repeat entries that already appear in the status list
  const entries = onePerAnime(
    MediaListCollection.lists
      .filter((list) => !list.isCustomList)
      .flatMap((list) => list.entries)
      .map((entry) => ({ ...entry, media: { id: entry.mediaId } }))
  ).map(({ mediaId, status, progress, score }) => ({
    id: mediaId,
    status,
    progress: progress ?? 0,
    score100: score ?? 0,
  }));
  const list: TasteList = {
    userId: User.id,
    userName: User.name,
    taste: fromAniListStatistics(User.statistics.anime, entries),
  };
  if (!token) {
    seasonTasteCache.delete(key);
    if (seasonTasteCache.size >= MAX_SEASON_TASTES)
      seasonTasteCache.delete(seasonTasteCache.keys().next().value!);
    seasonTasteCache.set(key, { list, expiresAt: Date.now() + SEASON_TASTE_TTL_MS });
  }
  return list;
}

/**
 * AniList can hold two entries for one anime, as when another site imports a list twice at once.
 * The one updated last stands for it, in the place of the first; without update times, the first
 */
function onePerAnime<T extends { media: { id: number }; updatedAt?: number }>(entries: T[]): T[] {
  const byAnime = new Map<number, T>();
  for (const entry of entries) {
    const kept = byAnime.get(entry.media.id);
    if (!kept || (entry.updatedAt ?? 0) > (kept.updatedAt ?? 0)) byAnime.set(entry.media.id, entry);
  }
  return [...byAnime.values()];
}

/**
 * AniList's details of anime by their MyAnimeList ids, keyed by those ids, in one public request
 * per 50 of them. MyAnimeList doesn't say which episodes have aired or when the next one will, so
 * MyAnimeList lists take that from AniList. An anime AniList doesn't know is left out
 */
export async function getMediaByMalIds(
  malIds: number[],
  priority?: RequestPriority
): Promise<Map<number, AniListMedia>> {
  const pages = await Promise.all(
    inPages([...malIds].sort((a, b) => a - b)).map((chunk) =>
      query<{ Page: { media: AniListMedia[] } }>(
        `query ($ids: [Int]) {
          Page(perPage: 50) {
            media(idMal_in: $ids, type: ANIME) { ${MEDIA_FIELDS} }
          }
        }`,
        { ids: chunk },
        undefined,
        { priority }
      )
    )
  );
  const byMalId = new Map<number, AniListMedia>();
  for (const media of pages.flatMap((page) => page.Page.media)) {
    // AniList occasionally has two entries for one MyAnimeList anime; the first one stands
    if (media.idMal !== null && !byMalId.has(media.idMal)) byMalId.set(media.idMal, media);
  }
  return byMalId;
}

/**
 * When each of the given anime last aired an episode, as Unix time in seconds, for those that aired
 * one after `since` (Unix time in seconds); the others are left out. One page of 50 airings, newest
 * first, is plenty for the day or two `since` covers
 */
export async function getLatestAirings(
  mediaIds: number[],
  since: number
): Promise<Map<number, number>> {
  const latest = new Map<number, number>();
  const missing = [...new Set(mediaIds)]
    .sort((a, b) => a - b)
    .filter((id) => {
      const cached = airingCache.get(id);
      if (!cached || cached.expiresAt <= Date.now() || cached.since > since) return true;
      if (cached.airingAt !== null && cached.airingAt > since) latest.set(id, cached.airingAt);
      return false;
    });
  if (!missing.length) return latest;
  // Stable timestamps let simultaneous refreshes reuse the same public request too.
  const querySince = Math.floor(since / 30) * 30;
  const data = await query<{
    Page: { airingSchedules: { mediaId: number; airingAt: number }[] };
  }>(
    `query ($ids: [Int], $since: Int) {
      Page(perPage: 50) {
        airingSchedules(
          mediaId_in: $ids
          airingAt_greater: $since
          notYetAired: false
          sort: TIME_DESC
        ) {
          mediaId
          airingAt
        }
      }
    }`,
    { ids: missing, since: querySince },
    undefined,
    { priority: 'optional' }
  );
  const fetched = new Map<number, number>();
  // Newest first, so each anime's first airing is its latest
  for (const { mediaId, airingAt } of data.Page.airingSchedules) {
    if (!fetched.has(mediaId)) fetched.set(mediaId, airingAt);
  }
  for (const id of missing) {
    if (airingCache.size >= 1000) airingCache.delete(airingCache.keys().next().value!);
    const airingAt = fetched.get(id) ?? null;
    airingCache.set(id, { since: querySince, airingAt, expiresAt: Date.now() + 30_000 });
    if (airingAt !== null && airingAt > since) latest.set(id, airingAt);
  }
  return latest;
}

// The latest episode logged for each anime, or null for none, shared by every list
const lastAiredCache = new Map<number, { episode: number | null; expiresAt: number }>();
// Without a next episode scheduled, AniList rarely adds to an anime's log of airings
const LAST_AIRED_TTL_MS = 6 * 60 * 60 * 1000;
// AniList counts each anime's page as a request, so a list with many asks in a few small ones
const LAST_AIRED_PER_REQUEST = 5;

/**
 * The latest episode each of the given anime aired, from AniList's log of airings, for anime it
 * has no next episode scheduled for, whose aired count can't come from that. Anime with nothing
 * logged, as many web series, are left out. Each anime takes a page of its own, as a long-running
 * show's log would fill one they shared, and AniList counts each page as a request. So the answer
 * for each anime is kept for every list for hours, and the anime still to look up go 5 to a
 * request, with whatever budget is spare: those it has no room for are left out, and looked up on
 * a later read. A list waits `waitMs` at most, so its first load isn't held up; answers that come
 * later are kept for the next
 */
export async function getLastAiredEpisodes(
  mediaIds: number[],
  waitMs = 1500
): Promise<Map<number, number>> {
  const lastAired = new Map<number, number>();
  const missing = [...new Set(mediaIds)]
    .sort((a, b) => a - b)
    .filter((id) => {
      const cached = lastAiredCache.get(id);
      if (!cached || cached.expiresAt <= Date.now()) return true;
      if (cached.episode !== null) lastAired.set(id, cached.episode);
      return false;
    });
  const groups = Array.from(
    { length: Math.ceil(missing.length / LAST_AIRED_PER_REQUEST) },
    (_, i) => missing.slice(i * LAST_AIRED_PER_REQUEST, (i + 1) * LAST_AIRED_PER_REQUEST)
  );
  const settled = Promise.allSettled(
    groups.map(async (ids) => {
      // Ids are numbers, so they're safe in the query itself, which takes no list of pages
      const data = await query<Record<string, { airingSchedules: { episode: number }[] }>>(
        `query {
          ${ids
            .map(
              (id) =>
                `m${id}: Page(perPage: 1) { airingSchedules(mediaId: ${id}, notYetAired: false, sort: EPISODE_DESC) { episode } }`
            )
            .join('\n')}
        }`,
        {},
        undefined,
        { priority: 'spare', cacheTtlMs: 0, cost: ids.length }
      );
      for (const id of ids) {
        const episode = data[`m${id}`]?.airingSchedules[0]?.episode ?? null;
        // Refreshed entries go last, so the oldest is the one evicted
        lastAiredCache.delete(id);
        if (lastAiredCache.size >= 1000) lastAiredCache.delete(lastAiredCache.keys().next().value!);
        lastAiredCache.set(id, { episode, expiresAt: Date.now() + LAST_AIRED_TTL_MS });
        if (episode !== null) lastAired.set(id, episode);
      }
    })
  ).then((answers) => {
    const failed = answers.find((answer) => answer.status === 'rejected');
    if (failed) console.error('Could not get logged airings from AniList', failed.reason);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([settled, new Promise((resolve) => (timer = setTimeout(resolve, waitMs)))]);
  clearTimeout(timer);
  // A copy, as answers that come later only go to the cache
  return new Map(lastAired);
}

// Earlier parts are finished, so a series' count changes only when AniList's data does
const seriesCache = new Map<number, { series: NyaaSeries; expiresAt: number }>();
const ARC_TTL_MS = 24 * 60 * 60 * 1000;
// Until AniList knows how long an earlier part is, which can be soon after it ends
const UNKNOWN_LENGTH_TTL_MS = 60 * 60 * 1000;
// Bleach: Thousand-Year Blood War has four parts; a longer chain is more likely a wrong count
const MAX_EARLIER_PARTS = 8;
/** The formats a series' parts come in, rather than its films and specials */
export const SERIES_FORMATS = ['TV', 'TV_SHORT', 'ONA'];

// A title's words, without the punctuation ending them: "Kokurasetai:" and "Kokurasetai?" match
const titleWords = (title: string) =>
  title
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{N}]+$/u, ''))
    .filter(Boolean);

/**
 * The first part's title, up to the words the parts share, as release names number the series
 * under it: "JoJo no Kimyou na Bouken: Steel Ball Run" for its "- 1st STAGE"
 */
function seriesTitle(title: string, length: number) {
  const words: string[] = [];
  let count = 0;
  for (const word of title.split(/\s+/)) {
    if (count === length) break;
    words.push(word);
    if (word.replace(/[^\p{L}\p{N}]+$/u, '')) count++;
  }
  return words.join(' ').replace(/[\s:\-–—]+$/, '');
}

/**
 * What an anime's search needs from the other entries of its series. `arc` is the first part of
 * the series it continues, when AniList splits it in several entries, and how many episodes come
 * before it. Earlier TV parts count while their titles start with the words the anime's title
 * shares with the part right before it, less any season words, so the 366 episodes of Bleach
 * don't count for Bleach: Thousand-Year Blood War. Null when there's no earlier part or the count
 * is uncertain, as a wrong count would find another episode. `related` are the titles of the
 * series' other TV entries, as "Yu☆Gi☆Oh! Duel Monsters GX" for Yu☆Gi☆Oh! Duel Monsters, and
 * `native` the anime's own title in its language, which many sukebei.nyaa.si releases use
 */
export async function getSeries(mediaId: number): Promise<NyaaSeries> {
  const cached = seriesCache.get(mediaId);
  if (cached && cached.expiresAt > Date.now()) return cached.series;
  const part = async (id: number) => {
    const data = await query<{
      Media: {
        title: { romaji: string; native: string | null };
        relations: {
          edges: {
            relationType: string;
            node: {
              id: number;
              type: string;
              format: string | null;
              episodes: number | null;
              title: { romaji: string; english: string | null };
            };
          }[];
        };
      };
    }>(
      `query ($id: Int) {
        Media(id: $id) {
          title { romaji native }
          relations {
            edges { relationType node { id type format episodes title { romaji english } } }
          }
        }
      }`,
      { id },
      undefined,
      { priority: 'optional' }
    );
    const entries = data.Media.relations.edges.filter(
      ({ node }) => node.type === 'ANIME' && SERIES_FORMATS.includes(node.format ?? '')
    );
    return {
      title: data.Media.title.romaji,
      native: data.Media.title.native,
      earlier: entries
        .filter(({ relationType }) => relationType === 'PREQUEL')
        .map(({ node }) => node),
      related: entries.flatMap(({ node }) => [node.title.romaji, node.title.english ?? []].flat()),
    };
  };

  const first = await part(mediaId);
  let unknownLength = false;
  const arc = await (async () => {
    let current = first;
    if (current.earlier.length !== 1) return null;
    const words = titleWords(current.title);
    const before = titleWords(current.earlier[0].title.romaji);
    const series: string[] = [];
    while (series.length < words.length && words[series.length] === before[series.length])
      series.push(words[series.length]);
    // "SPY×FAMILY Season 3" and "SPY×FAMILY Season 2" are both "SPY×FAMILY"
    while (series.length && /^(season|part|cour|\d+(st|nd|rd|th)?)$/.test(series.at(-1)!))
      series.pop();
    if (!series.length) return null;

    let offset = 0;
    for (let count = 0; count < MAX_EARLIER_PARTS; count++) {
      const earlier = current.earlier.filter(({ title }) =>
        series.every((word, index) => titleWords(title.romaji)[index] === word)
      );
      if (!earlier.length)
        return offset
          ? { offset, title: seriesTitle(current.title, series.length), season: count + 1 }
          : null;
      if (earlier.length > 1) return null;
      if (!earlier[0].episodes) {
        unknownLength = true;
        return null;
      }
      offset += earlier[0].episodes;
      current = await part(earlier[0].id);
    }
    return null;
  })();
  const series = { arc, related: first.related, native: first.native };
  if (seriesCache.size >= 1000) seriesCache.delete(seriesCache.keys().next().value!);
  seriesCache.set(mediaId, {
    series,
    expiresAt: Date.now() + (unknownLength ? UNKNOWN_LENGTH_TTL_MS : ARC_TTL_MS),
  });
  return series;
}

/** A sequel as AniList links it, with the viewer's own list status of it: null when not listed */
export type AniListSequel = Omit<Sequel, 'planned'> & { listStatus: string | null };

/**
 * The anime that continue an anime, as AniList links them, each once. With a token, each comes with
 * the token owner's list status of it; anonymously, always null. Only asked as an anime is
 * finished, so the watching list itself never carries relations
 */
export async function getSequels(mediaId: number, token?: string): Promise<AniListSequel[]> {
  const data = await query<{
    Media: {
      relations: {
        edges: {
          relationType: string;
          node: {
            id: number;
            idMal: number | null;
            type: string | null;
            format: string | null;
            status: AiringStatus | null;
            episodes: number | null;
            isAdult: boolean | null;
            /** Null where AniList sends none, which its schema allows */
            title: { romaji: string; english: string | null } | null;
            coverImage: { large: string | null } | null;
            startDate: FuzzyDate | null;
            mediaListEntry: { status: string } | null;
          };
        }[];
      } | null;
    };
  }>(
    `query ($id: Int) {
      Media(id: $id) {
        relations {
          edges {
            relationType
            node {
              id
              idMal
              type
              format
              status
              episodes
              isAdult
              title { romaji english }
              coverImage { large }
              startDate { ${FUZZY_DATE_FIELDS} }
              mediaListEntry { status }
            }
          }
        }
      }
    }`,
    { id: mediaId },
    token,
    { cacheTtlMs: 0, priority: 'optional' }
  );
  const seen = new Set<number>();
  return (data.Media.relations?.edges ?? []).flatMap(({ relationType, node }) => {
    // One without a title couldn't be shown
    if (relationType !== 'SEQUEL' || node.type !== 'ANIME' || !node.title || seen.has(node.id))
      return [];
    seen.add(node.id);
    return [
      {
        id: node.id,
        malId: node.idMal ?? null,
        title: node.title.romaji,
        englishTitle: node.title.english,
        coverUrl: node.coverImage?.large ?? null,
        isAdult: node.isAdult ?? false,
        // A sequel AniList gives no status for is most likely out already, as on the plan list
        status: node.status ?? 'FINISHED',
        format: node.format,
        episodes: node.episodes,
        startDate: {
          year: node.startDate?.year ?? null,
          month: node.startDate?.month ?? null,
          day: node.startDate?.day ?? null,
        },
        listStatus: node.mediaListEntry?.status ?? null,
      },
    ];
  });
}

/** One anime on the token owner's list: its list status, in AniList's terms, and what's in it */
export type ListEntry = {
  /** AniList's id for the entry itself, which deleting it takes */
  id: number;
  status: string;
  progress: number;
  /** Out of the owner's own score format; 0 when not scored */
  score: number;
  /** How many times it was watched again */
  repeat: number;
} & EntryDates;

/**
 * The token owner's entry for one anime, or null when it's not on their list. Asked before adding
 * an anime found by search, which may be on the list already, before undoing that, and before a
 * save that finishes an anime, so reverting it can put its dates and rewatch count back
 */
export async function getListEntry(token: string, mediaId: number): Promise<ListEntry | null> {
  type Read = Omit<ListEntry, keyof EntryDates> & {
    startedAt: FuzzyDate | null;
    completedAt: FuzzyDate | null;
  };
  const data = await query<{ Media: { mediaListEntry: Read | null } | null }>(
    `query ($id: Int) {
      Media(id: $id, type: ANIME) {
        mediaListEntry {
          id status progress score repeat
          startedAt { ${FUZZY_DATE_FIELDS} } completedAt { ${FUZZY_DATE_FIELDS} }
        }
      }
    }`,
    { id: mediaId },
    token,
    { cacheTtlMs: 0 }
  );
  const entry = data.Media?.mediaListEntry;
  if (!entry) return null;
  return {
    ...entry,
    startedAt: fromFuzzyDate(entry.startedAt),
    completedAt: fromFuzzyDate(entry.completedAt),
  };
}

/** The token owner's list status of one anime, in AniList's terms, or null when not on their list */
export async function getListStatus(token: string, mediaId: number): Promise<string | null> {
  return (await getListEntry(token, mediaId))?.status ?? null;
}

/** Takes an entry off the token owner's list, by the entry's own id */
export async function deleteEntry(token: string, entryId: number): Promise<void> {
  await query<{ DeleteMediaListEntry: { deleted: boolean } }>(
    `mutation ($id: Int) { DeleteMediaListEntry(id: $id) { deleted } }`,
    { id: entryId },
    token
  );
}

export type AniListUser = { id: number; name: string; avatarUrl: string | null };

// Airings are public metadata. Neither credentials nor a user's list are cached here.
const scheduleCache = new Map<
  string,
  { episodes: ScheduledEpisode[]; freshUntil: number; expiresAt: number; fetchedAt: number }
>();
export async function getUpcomingAirings(
  mediaIds: number[],
  from: number,
  until: number
): Promise<ScheduleResult> {
  const ids = [...new Set(mediaIds)].sort((a, b) => a - b);
  const episodes = new Map<string, ScheduledEpisode>();
  const fallback = new Map<number, { episodes: ScheduledEpisode[]; fetchedAt: number }>();
  const timestamps: number[] = [];
  const add = (episode: ScheduledEpisode) =>
    episodes.set(`${episode.mediaId}:${episode.episode}`, episode);
  const missing = ids.filter((id) => {
    const key = `${from}:${until}:${id}`;
    const cached = scheduleCache.get(key);
    if (cached && cached.freshUntil > Date.now()) {
      cached.episodes.forEach(add);
      timestamps.push(cached.fetchedAt);
      return false;
    }
    if (cached && cached.expiresAt > Date.now()) fallback.set(id, cached);
    else scheduleCache.delete(key);
    return true;
  });
  const requested = new Set(missing);
  let partial = false;
  let retryAfter: number | undefined;
  let partialReason: ScheduleResult['partialReason'];
  for (let page = 1; missing.length && page <= 4; page++) {
    try {
      const data = await query<{
        Page: {
          pageInfo: { hasNextPage: boolean };
          airingSchedules: { mediaId: number; episode: number; airingAt: number }[];
        };
      }>(
        `query ($ids: [Int], $from: Int, $until: Int, $page: Int) {
          Page(page: $page, perPage: 50) {
            pageInfo { hasNextPage }
            airingSchedules(mediaId_in: $ids, airingAt_greater: $from, airingAt_lesser: $until, sort: TIME) {
              mediaId episode airingAt
            }
          }
        }`,
        { ids: missing, from: from - 1, until, page },
        undefined,
        { priority: 'optional', cacheTtlMs: 60 * 60 * 1000 }
      );
      for (const airing of data.Page.airingSchedules) {
        if (requested.has(airing.mediaId) && airing.airingAt >= from && airing.airingAt < until)
          add({ mediaId: airing.mediaId, episode: airing.episode, airsAt: airing.airingAt * 1000 });
      }
      partial = data.Page.pageInfo.hasNextPage;
      if (!partial) break;
    } catch (err) {
      if (page === 1 && episodes.size === 0 && fallback.size === 0) throw err;
      partial = true;
      partialReason = 'unavailable';
      if (err instanceof AniListRateLimitError) retryAfter = err.retryAfter;
      break;
    }
  }
  if (!partial) {
    const fetchedAt = Date.now();
    const freshUntil = fetchedAt + 60 * 60 * 1000;
    const expiresAt = fetchedAt + 24 * 60 * 60 * 1000;
    for (const id of missing) {
      if (scheduleCache.size >= 2000) scheduleCache.delete(scheduleCache.keys().next().value!);
      scheduleCache.set(`${from}:${until}:${id}`, {
        episodes: [...episodes.values()].filter((episode) => episode.mediaId === id),
        expiresAt,
        freshUntil,
        fetchedAt,
      });
    }
    timestamps.push(fetchedAt);
  } else {
    for (const saved of fallback.values()) {
      timestamps.push(saved.fetchedAt);
      for (const episode of saved.episodes) {
        if (!episodes.has(`${episode.mediaId}:${episode.episode}`)) add(episode);
      }
    }
  }
  return {
    episodes: [...episodes.values()].sort(
      (a, b) => a.airsAt - b.airsAt || a.mediaId - b.mediaId || a.episode - b.episode
    ),
    partial,
    fetchedAt: timestamps.length ? Math.min(...timestamps) : Date.now(),
    ...(partial && fallback.size ? { stale: true } : {}),
    ...(partial ? { partialReason: partialReason ?? 'limit' } : {}),
    ...(retryAfter ? { retryAfter } : {}),
  };
}

/** One lookup for all cards, without downloading each friend's list. */
export async function getFriendsWatching(
  token: string,
  viewerId: number,
  mediaIds: number[]
): Promise<FriendWatchingResult> {
  const result: FriendWatchingResult = { matches: {}, partial: false };
  if (!mediaIds.length) return result;
  const wanted = new Set(mediaIds);
  for (let page = 1; page <= 4; page++) {
    const data = await query<{
      Viewer?: AniListUserFields | null;
      self?: {
        lists: {
          isCustomList: boolean;
          entries: {
            mediaId: number;
            progress: number;
            status: string;
          }[];
        }[];
      } | null;
      Page: {
        pageInfo: { hasNextPage: boolean };
        mediaList: {
          mediaId: number;
          progress: number;
          status: string;
          user: AniListUserFields;
        }[];
      };
    }>(
      `query ($ids: [Int], $page: Int, $viewerId: Int!, $includeViewer: Boolean!) {
        Viewer @include(if: $includeViewer) { id name avatar { large } }
        self: MediaListCollection(userId: $viewerId, type: ANIME, status_in: [CURRENT, REPEATING])
          @include(if: $includeViewer) {
          lists { isCustomList entries { mediaId progress status } }
        }
        Page(page: $page, perPage: 50) {
          pageInfo { hasNextPage }
          mediaList(type: ANIME, isFollowing: true, mediaId_in: $ids,
            status_in: [CURRENT, REPEATING], sort: MEDIA_ID) {
            mediaId progress status user { id name avatar { large } }
          }
        }
      }`,
      { ids: mediaIds, page, viewerId, includeViewer: page === 1 },
      token,
      { priority: 'optional' }
    ).catch((error) => {
      // Keep already-loaded matches if the optional budget runs out mid-pagination.
      if (page > 1 && error instanceof AniListRateLimitError) {
        result.retryAfter = error.retryAfter;
        return null;
      }
      throw error;
    });
    if (!data) {
      result.partial = true;
      break;
    }
    if (page === 1 && data.Viewer && data.self) {
      if (data.Viewer.id !== viewerId)
        throw new AniListTokenError('Your AniList account changed, please sign in again');
      for (const list of data.self.lists) {
        if (list.isCustomList) continue;
        for (const entry of list.entries) {
          if (!wanted.has(entry.mediaId) || !['CURRENT', 'REPEATING'].includes(entry.status))
            continue;
          const people = (result.matches[entry.mediaId] ??= []);
          if (!people.some((person) => person.id === viewerId))
            people.push({
              ...toUser(data.Viewer),
              progress: entry.progress,
              rewatching: entry.status === 'REPEATING',
              isViewer: true,
            });
        }
      }
    }
    const { Page } = data;
    for (const entry of Page.mediaList) {
      if (
        !wanted.has(entry.mediaId) ||
        entry.user.id === viewerId ||
        !['CURRENT', 'REPEATING'].includes(entry.status)
      )
        continue;
      const friends = (result.matches[entry.mediaId] ??= []);
      if (!friends.some((friend) => friend.id === entry.user.id)) {
        friends.push({
          ...toUser(entry.user),
          progress: entry.progress,
          rewatching: entry.status === 'REPEATING',
        });
      }
    }
    result.partial = Page.pageInfo.hasNextPage;
    if (!result.partial) break;
  }
  for (const friends of Object.values(result.matches)) {
    friends.sort(
      (a, b) => Number(!!b.isViewer) - Number(!!a.isViewer) || a.name.localeCompare(b.name)
    );
  }
  return result;
}

/** Only the fields needed to compare the viewer with friends; no airing enrichment. */
export async function getSharedAnime(token: string, userId: number): Promise<SharedAnime[]> {
  const { MediaListCollection } = await query<{
    MediaListCollection: {
      lists: {
        isCustomList: boolean;
        entries: {
          media: {
            id: number;
            isAdult: boolean;
            title: { romaji: string };
            coverImage?: { large: string | null };
          };
        }[];
      }[];
    };
  }>(
    `query ($userId: Int) {
      MediaListCollection(userId: $userId, type: ANIME, status_in: [CURRENT, REPEATING]) {
        lists { isCustomList entries { media { id title { romaji } isAdult coverImage { large } } } }
      }
    }`,
    { userId },
    token,
    { priority: 'optional' }
  );
  return onePerAnime(
    MediaListCollection.lists.filter((list) => !list.isCustomList).flatMap((list) => list.entries)
  ).map(({ media }) => ({
    id: media.id,
    title: media.title.romaji,
    isAdult: media.isAdult,
    coverUrl: media.coverImage?.large,
  }));
}

/*
 * Taste profiles are read for links anyone can share, so each is kept a while, trimmed, apart from
 * the public cache: AniList's answer for a long list is a megabyte
 */
const tasteCache = new Map<string, { profile: TasteProfile; expiresAt: number }>();
const TASTE_TTL_MS = 10 * 60 * 1000;
const MAX_TASTE_PROFILES = 50;

/**
 * What someone thinks of the anime on their list, to compare tastes, from their whole list in one
 * request. It's always read anonymously, as comparisons are public and cached for anyone, so
 * private entries stay private; and it's the first read to give way when AniList is busy
 */
export async function getTasteProfile(userName: string): Promise<TasteProfile> {
  // Anyone can ask for any name, and a name that can't exist would still spend a request
  if (!isUserName(userName)) throw new AniListNotFoundError(`No AniList user named ${userName}`);
  // AniList ignores case in names, so every spelling shares one read
  const key = userName.toLowerCase();
  const cached = tasteCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.profile;

  const { MediaListCollection } = await query<{
    MediaListCollection: {
      user: {
        id: number;
        name: string;
        avatar: { large: string | null } | null;
        mediaListOptions: { scoreFormat: string | null } | null;
      };
      lists: {
        isCustomList: boolean;
        entries: {
          status: string;
          /** In the user's own score format; 0 when they haven't scored it */
          score: number;
          updatedAt: number;
          media: {
            id: number;
            title: { romaji: string };
            coverImage: { large: string | null } | null;
            isAdult: boolean;
            meanScore: number | null;
            status: AiringStatus;
          };
        }[];
      }[];
    };
  }>(
    `query ($userName: String) {
      MediaListCollection(userName: $userName, type: ANIME) {
        user { id name avatar { large } mediaListOptions { scoreFormat } }
        lists {
          isCustomList
          entries {
            status
            score
            updatedAt
            media { id title { romaji } coverImage { large } isAdult meanScore status }
          }
        }
      }
    }`,
    { userName: key },
    undefined,
    { priority: 'spare', cacheTtlMs: 0 }
  );

  const { user, lists } = MediaListCollection;
  const profile: TasteProfile = {
    id: user.id,
    name: user.name,
    avatarUrl: user.avatar?.large ?? null,
    scoreFormat: isScoreFormat(user.mediaListOptions?.scoreFormat)
      ? user.mediaListOptions.scoreFormat
      : DEFAULT_SCORE_FORMAT,
    scored: [],
    seen: [],
    planned: [],
  };
  const entries = onePerAnime(
    lists.filter((list) => !list.isCustomList).flatMap((list) => list.entries)
  );
  /*
   * Scores out of 100 are worked out here rather than asked for: AniList answers `score` with them
   * too, past the first entry, when a query also asks for `score(format: POINT_100)`
   */
  for (const { status, score, media } of entries) {
    const anime = {
      id: media.id,
      title: media.title.romaji,
      coverUrl: media.coverImage?.large ?? null,
      isAdult: media.isAdult,
      meanScore: media.meanScore,
    };
    if (status === 'PLANNING') {
      // Nobody can start one that hasn't aired yet, alone or with friends
      if (media.status !== 'NOT_YET_RELEASED') profile.planned.push(anime);
    } else if (score > 0)
      profile.scored.push({ ...anime, score, score100: toScore100(score, profile.scoreFormat) });
    else profile.seen.push(media.id);
  }

  tasteCache.delete(key);
  if (tasteCache.size >= MAX_TASTE_PROFILES) tasteCache.delete(tasteCache.keys().next().value!);
  tasteCache.set(key, { profile, expiresAt: Date.now() + TASTE_TTL_MS });
  return profile;
}

/** Years in anime are read for links anyone can share, so each is kept a while, like profiles */
const yearCache = new Map<string, { year: AnimeYear; expiresAt: number }>();
// An episode's length when AniList doesn't know it: most TV anime run about this long
const TYPICAL_EPISODE_MINUTES = 24;

/**
 * The anime someone finished in a year, from their public list, to sum up their year. Only anime
 * with a finish date in it count: AniList sets one when an anime is marked completed. Read
 * anonymously and at the lowest priority, as taste profiles are
 */
export async function getAnimeYear(userName: string, year: number): Promise<AnimeYear> {
  if (!isUserName(userName)) throw new AniListNotFoundError(`No AniList user named ${userName}`);
  const key = `${userName.toLowerCase()}:${year}`;
  const cached = yearCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.year;

  const { MediaListCollection } = await query<{
    MediaListCollection: {
      user: {
        id: number;
        name: string;
        avatar: { large: string | null } | null;
        mediaListOptions: { scoreFormat: string | null } | null;
      };
      lists: {
        isCustomList: boolean;
        entries: {
          status: 'COMPLETED' | 'REPEATING';
          score: number;
          progress: number;
          updatedAt: number;
          completedAt: { month: number | null };
          media: {
            id: number;
            title: { romaji: string };
            coverImage: { large: string | null } | null;
            isAdult: boolean;
            meanScore: number | null;
            episodes: number | null;
            duration: number | null;
            genres: string[] | null;
          };
        }[];
      }[];
    };
  }>(
    `query ($userName: String, $after: FuzzyDateInt, $before: FuzzyDateInt) {
      MediaListCollection(userName: $userName, type: ANIME, status_in: [COMPLETED, REPEATING],
        completedAt_greater: $after, completedAt_lesser: $before) {
        user { id name avatar { large } mediaListOptions { scoreFormat } }
        lists {
          isCustomList
          entries {
            status
            score
            progress
            updatedAt
            completedAt { month }
            media {
              id title { romaji } coverImage { large } isAdult meanScore episodes duration genres
            }
          }
        }
      }
    }`,
    // Dates are read as YYYYMMDD, and a date with only its year as YYYY0000
    { userName: userName.toLowerCase(), after: year * 10000 - 1, before: (year + 1) * 10000 },
    undefined,
    { priority: 'spare', cacheTtlMs: 0 }
  );

  const { user, lists } = MediaListCollection;
  const scoreFormat = isScoreFormat(user.mediaListOptions?.scoreFormat)
    ? user.mediaListOptions.scoreFormat
    : DEFAULT_SCORE_FORMAT;
  const animeYear: AnimeYear = {
    id: user.id,
    name: user.name,
    avatarUrl: user.avatar?.large ?? null,
    scoreFormat,
    year,
    finished: onePerAnime(
      lists.filter((list) => !list.isCustomList).flatMap((list) => list.entries)
    ).map(({ status, score, progress, completedAt, media }) => {
      // An anime being rewatched was watched in full before: its progress is the rewatch's
      const episodes = status === 'REPEATING' ? Math.max(progress, media.episodes ?? 0) : progress;
      return {
        id: media.id,
        title: media.title.romaji,
        coverUrl: media.coverImage?.large ?? null,
        isAdult: media.isAdult,
        meanScore: media.meanScore,
        score,
        score100: score > 0 ? toScore100(score, scoreFormat) : null,
        episodes,
        minutes: episodes * (media.duration ?? TYPICAL_EPISODE_MINUTES),
        month: completedAt.month,
        genres: media.genres ?? [],
      };
    }),
  };

  yearCache.delete(key);
  if (yearCache.size >= MAX_TASTE_PROFILES) yearCache.delete(yearCache.keys().next().value!);
  yearCache.set(key, { year: animeYear, expiresAt: Date.now() + TASTE_TTL_MS });
  return animeYear;
}

type AniListUserFields = { id: number; name: string; avatar: { large: string | null } | null };

function toUser(user: AniListUserFields): AniListUser {
  return { id: user.id, name: user.name, avatarUrl: user.avatar?.large ?? null };
}

// AniList returns at most 50 per page; 4 pages keeps a big following list to 5 requests in all
const FOLLOWING_PAGE_SIZE = 50;
const FOLLOWING_MAX_PAGES = 4;

/**
 * The users someone follows on AniList, by name. AniList has no separate friends feature, so
 * these are their friends. `total` can be larger than the list when it stops at the page limit.
 */
export async function getFollowing(
  userName: string,
  token?: string,
  knownUser?: AniListUser
): Promise<{ user: AniListUser; following: AniListUser[]; total: number }> {
  const user =
    knownUser && knownUser.name.toLowerCase() === userName.toLowerCase()
      ? knownUser
      : toUser(
          (
            await query<{ User: AniListUserFields }>(
              'query ($name: String) { User(name: $name) { id name avatar { large } } }',
              { name: userName },
              token,
              { cacheTtlMs: 5 * 60 * 1000 }
            )
          ).User
        );

  const following: AniListUser[] = [];
  let total = 0;
  for (let page = 1; page <= FOLLOWING_MAX_PAGES; page++) {
    const { Page } = await query<{
      Page: {
        pageInfo: { total: number; hasNextPage: boolean };
        following: AniListUserFields[];
      };
    }>(
      `query ($id: Int!, $page: Int) {
        Page(page: $page, perPage: ${FOLLOWING_PAGE_SIZE}) {
          pageInfo { total hasNextPage }
          following(userId: $id, sort: USERNAME) { id name avatar { large } }
        }
      }`,
      { id: user.id, page },
      token,
      { cacheTtlMs: 5 * 60 * 1000 }
    );
    following.push(...Page.following.map(toUser));
    total = Page.pageInfo.total;
    if (!Page.pageInfo.hasNextPage) break;
  }

  return { user, following, total };
}

/** The user the token belongs to. */
export async function getViewer(token: string): Promise<AniListUser> {
  if (!token) throw new AniListTokenError('An access token is required to identify the user');

  const data = await query<{ Viewer: AniListUserFields }>(
    'query { Viewer { id name avatar { large } } }',
    {},
    token
  );

  return toUser(data.Viewer);
}

/**
 * How many notifications the user hasn't seen on AniList. Asked in the background for the bell in
 * the header, so it gives way to everything else
 */
export async function getUnreadNotificationCount(token: string): Promise<number> {
  const data = await query<{ Viewer: { unreadNotificationCount: number | null } }>(
    'query { Viewer { unreadNotificationCount } }',
    {},
    token,
    { priority: 'spare' }
  );
  return Math.max(0, data.Viewer.unreadNotificationCount ?? 0);
}

const NOTIFICATIONS_PAGE_SIZE = 20;
const ANILIST_SITE = 'https://anilist.co';

type NotificationMediaFields = {
  id: number;
  type: 'ANIME' | 'MANGA' | null;
  title: { romaji: string | null } | null;
  coverImage: { medium: string | null } | null;
  isAdult: boolean | null;
};

/** One notification as AniList sends it; which fields are there depends on its type */
type NotificationFields = {
  id?: number;
  type?: string | null;
  createdAt?: number | null;
  episode?: number | null;
  activityId?: number | null;
  commentId?: number | null;
  threadId?: number | null;
  thread?: { id: number; title: string | null } | null;
  media?: NotificationMediaFields | null;
  user?: FeedUserFields | null;
  reason?: string | null;
  deletedMediaTitles?: (string | null)[] | null;
  deletedMediaTitle?: string | null;
  status?: string | null;
  notes?: string | null;
  submittedTitle?: string | null;
  staff?: { id: number; name: { full: string | null } | null } | null;
  character?: { id: number; name: { full: string | null } | null } | null;
};

// Every member of AniList's NotificationUnion. One it adds later sends no fields and is left out
const NOTIFICATION_FIELDS = `
  ... on AiringNotification { id type createdAt episode media { ...notificationMedia } }
  ... on FollowingNotification { id type createdAt user { ...notificationUser } }
  ... on ActivityMessageNotification { id type createdAt activityId user { ...notificationUser } }
  ... on ActivityMentionNotification { id type createdAt activityId user { ...notificationUser } }
  ... on ActivityReplyNotification { id type createdAt activityId user { ...notificationUser } }
  ... on ActivityReplySubscribedNotification {
    id type createdAt activityId user { ...notificationUser }
  }
  ... on ActivityLikeNotification { id type createdAt activityId user { ...notificationUser } }
  ... on ActivityReplyLikeNotification { id type createdAt activityId user { ...notificationUser } }
  ... on ThreadCommentMentionNotification {
    id type createdAt commentId thread { id title } user { ...notificationUser }
  }
  ... on ThreadCommentReplyNotification {
    id type createdAt commentId thread { id title } user { ...notificationUser }
  }
  ... on ThreadCommentSubscribedNotification {
    id type createdAt commentId thread { id title } user { ...notificationUser }
  }
  ... on ThreadCommentLikeNotification {
    id type createdAt commentId thread { id title } user { ...notificationUser }
  }
  ... on ThreadLikeNotification {
    id type createdAt threadId thread { id title } user { ...notificationUser }
  }
  ... on RelatedMediaAdditionNotification { id type createdAt media { ...notificationMedia } }
  ... on MediaDataChangeNotification { id type createdAt reason media { ...notificationMedia } }
  ... on MediaMergeNotification {
    id type createdAt reason deletedMediaTitles media { ...notificationMedia }
  }
  ... on MediaDeletionNotification { id type createdAt reason deletedMediaTitle }
  ... on MediaSubmissionUpdateNotification {
    id type createdAt status notes submittedTitle media { ...notificationMedia }
  }
  ... on StaffSubmissionUpdateNotification {
    id type createdAt status notes staff { id name { full } }
  }
  ... on CharacterSubmissionUpdateNotification {
    id type createdAt status notes character { id name { full } }
  }
`;

// The anime and people that notifications and friends' activity show. Their pictures are drawn at
// 40px or less, so the smallest sizes AniList has: 100px wide, a quarter of a large avatar's weight
const FEED_FRAGMENTS = `
  fragment notificationMedia on Media { id type title { romaji } coverImage { medium } isAdult }
  fragment notificationUser on User { id name avatar { medium } }
`;

/** A person as the notifications and friends' activity ask for them */
type FeedUserFields = { id: number; name: string; avatar: { medium: string | null } | null };

function isId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Only https images, since the URL ends up in an <img> */
function httpsImage(url: string | null | undefined): string | null {
  return typeof url === 'string' && url.startsWith('https://') ? url : null;
}

function nonEmpty(text: string | null | undefined): string | null {
  return text?.trim() || null;
}

function toFeedUser(user: FeedUserFields): AniListUser {
  return { id: user.id, name: user.name, avatarUrl: httpsImage(user.avatar?.medium) };
}

function toFeedMedia(media: NotificationMediaFields): NotificationMedia {
  return {
    id: media.id,
    title: nonEmpty(media.title?.romaji),
    coverUrl: httpsImage(media.coverImage?.medium),
    isAdult: media.isAdult ?? false,
  };
}

function mediaUrl(media: NotificationMediaFields | null): string | null {
  return media && `${ANILIST_SITE}/${media.type === 'MANGA' ? 'manga' : 'anime'}/${media.id}`;
}

/**
 * Trims a notification to what the list shows. Its link is put together from AniList's ids rather
 * than taken from AniList as it is; null for a notification of a type this app doesn't know, or
 * without a time to place it by
 */
function toNotification(fields: NotificationFields): AppNotification | null {
  const { type } = fields;
  if (!isNotificationType(type) || !isId(fields.id) || !isId(fields.createdAt)) return null;

  const media = fields.media && isId(fields.media.id) ? fields.media : null;
  const actor = fields.user && isId(fields.user.id) ? toFeedUser(fields.user) : null;
  const thread = fields.thread && isId(fields.thread.id) ? fields.thread : null;

  // Only the notifications about an anime or manga have one, and they lead to its page
  let href = mediaUrl(media);
  let subject: string | null = null;
  switch (type) {
    case 'MEDIA_MERGE':
      subject = nonEmpty(
        fields.deletedMediaTitles?.filter((title): title is string => !!title?.trim()).join(', ')
      );
      break;
    case 'MEDIA_DELETION':
      subject = nonEmpty(fields.deletedMediaTitle);
      break;
    case 'MEDIA_SUBMISSION_UPDATE':
      subject = nonEmpty(media?.title?.romaji) ?? nonEmpty(fields.submittedTitle);
      break;
    case 'STAFF_SUBMISSION_UPDATE':
      if (fields.staff && isId(fields.staff.id)) {
        href = `${ANILIST_SITE}/staff/${fields.staff.id}`;
        subject = nonEmpty(fields.staff.name?.full);
      }
      break;
    case 'CHARACTER_SUBMISSION_UPDATE':
      if (fields.character && isId(fields.character.id)) {
        href = `${ANILIST_SITE}/character/${fields.character.id}`;
        subject = nonEmpty(fields.character.name?.full);
      }
      break;
    case 'FOLLOWING':
      // To their list here, as the people watching an anime with you do
      if (actor && isUserName(actor.name)) href = `/user/anilist/${encodeURIComponent(actor.name)}`;
      break;
    case 'THREAD_LIKE': {
      const threadId = isId(fields.threadId) ? fields.threadId : thread?.id;
      if (threadId) href = `${ANILIST_SITE}/forum/thread/${threadId}`;
      subject = nonEmpty(thread?.title);
      break;
    }
    case 'THREAD_COMMENT_MENTION':
    case 'THREAD_SUBSCRIBED':
    case 'THREAD_COMMENT_REPLY':
    case 'THREAD_COMMENT_LIKE':
      if (thread) {
        const comment = isId(fields.commentId) ? `/comment/${fields.commentId}` : '';
        href = `${ANILIST_SITE}/forum/thread/${thread.id}${comment}`;
      }
      subject = nonEmpty(thread?.title);
      break;
    case 'ACTIVITY_MESSAGE':
    case 'ACTIVITY_MENTION':
    case 'ACTIVITY_REPLY':
    case 'ACTIVITY_REPLY_SUBSCRIBED':
    case 'ACTIVITY_LIKE':
    case 'ACTIVITY_REPLY_LIKE':
      if (isId(fields.activityId)) href = `${ANILIST_SITE}/activity/${fields.activityId}`;
      break;
  }

  const status = nonEmpty(fields.status);
  const reason = nonEmpty(fields.reason) ?? nonEmpty(fields.notes);
  return {
    id: fields.id,
    type,
    createdAt: fields.createdAt * 1000,
    href,
    ...(actor ? { actor } : {}),
    ...(media ? { media: toFeedMedia(media) } : {}),
    ...(isId(fields.episode) ? { episode: fields.episode } : {}),
    ...(subject ? { subject } : {}),
    ...(status ? { status } : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * A page of the user's AniList notifications, of every type, newest first. With `markRead`, the read
 * also clears AniList's unread count, the way opening the notifications on AniList does, and says
 * how many were unread
 */
export async function getNotifications(
  token: string,
  { page, markRead }: { page: number; markRead: boolean }
): Promise<NotificationsPage> {
  // Every type, so no `type_in`: AniList fails with a server error when it's null
  const data = await query<{
    Viewer?: { unreadNotificationCount: number | null } | null;
    Page: {
      pageInfo: { hasNextPage: boolean | null };
      notifications: (NotificationFields | null)[];
    };
  }>(
    `query ($page: Int, $markRead: Boolean!) {
      Viewer @include(if: $markRead) { unreadNotificationCount }
      Page(page: $page, perPage: ${NOTIFICATIONS_PAGE_SIZE}) {
        pageInfo { hasNextPage }
        notifications(resetNotificationCount: $markRead) {
          ${NOTIFICATION_FIELDS}
        }
      }
    }
    ${FEED_FRAGMENTS}`,
    { page, markRead },
    token,
    { priority: 'optional' }
  );

  return {
    notifications: data.Page.notifications.flatMap((fields) => {
      const notification = fields && toNotification(fields);
      return notification ? [notification] : [];
    }),
    hasNextPage: data.Page.pageInfo.hasNextPage ?? false,
    ...(markRead ? { unread: Math.max(0, data.Viewer?.unreadNotificationCount ?? 0) } : {}),
  };
}

const ACTIVITY_PAGE_SIZE = 20;

/** One update to an anime list, as AniList sends it */
type ListActivityFields = {
  id?: number;
  status?: string | null;
  progress?: string | null;
  createdAt?: number | null;
  likeCount?: number | null;
  replyCount?: number | null;
  user?: FeedUserFields | null;
  media?: NotificationMediaFields | null;
};

function count(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0;
}

/**
 * Trims an update to what the dropdown shows, linking it from its id alone; null without the
 * person, the anime, what happened, or a time to place it by
 */
function toActivity(fields: ListActivityFields): FriendActivity | null {
  const status = nonEmpty(fields.status);
  const { user, media } = fields;
  if (!isId(fields.id) || !isId(fields.createdAt) || !status) return null;
  if (!user || !isId(user.id) || !nonEmpty(user.name) || !media || !isId(media.id)) return null;
  return {
    id: fields.id,
    createdAt: fields.createdAt * 1000,
    href: `${ANILIST_SITE}/activity/${fields.id}`,
    user: toFeedUser(user),
    media: toFeedMedia(media),
    status,
    progress: nonEmpty(fields.progress),
    likes: count(fields.likeCount),
    replies: count(fields.replyCount),
  };
}

/**
 * A page of the updates the people the viewer follows made to their anime lists, newest first.
 * AniList's following feed also has the viewer's own, which are left out by id
 */
export async function getFriendActivity(
  token: string,
  { page, viewerId }: { page: number; viewerId: number }
): Promise<ActivityPage> {
  // Without a token AniList ignores `isFollowing`, and sends everyone's activity instead
  if (!token) throw new AniListTokenError("An access token is required to see friends' activity");
  const data = await query<{
    Page: {
      pageInfo: { hasNextPage: boolean | null };
      activities: (ListActivityFields | null)[];
    };
  }>(
    `query ($page: Int, $viewerId: Int) {
      Page(page: $page, perPage: ${ACTIVITY_PAGE_SIZE}) {
        pageInfo { hasNextPage }
        activities(isFollowing: true, type: ANIME_LIST, userId_not: $viewerId, sort: ID_DESC) {
          ... on ListActivity {
            id status progress createdAt likeCount replyCount
            user { ...notificationUser }
            media { ...notificationMedia }
          }
        }
      }
    }
    ${FEED_FRAGMENTS}`,
    { page, viewerId },
    token,
    { priority: 'optional' }
  );

  return {
    activities: data.Page.activities.flatMap((fields) => {
      const activity = fields && toActivity(fields);
      return activity ? [activity] : [];
    }),
    hasNextPage: data.Page.pageInfo.hasNextPage ?? false,
  };
}

/** An AniList date as text: YYYY-MM-DD, or YYYY-MM or YYYY as far as it's known; null without a year */
export function fromFuzzyDate(date: FuzzyDate | null | undefined): string | null {
  if (!date?.year) return null;
  const pad = (part: number) => String(part).padStart(2, '0');
  if (!date.month) return String(date.year);
  return `${date.year}-${pad(date.month)}${date.day ? `-${pad(date.day)}` : ''}`;
}

/** A date written as fromFuzzyDate writes it, for AniList; undefined leaves AniList's date as it is */
function toFuzzyDate(date: string | null | undefined): FuzzyDate | undefined {
  if (!date) return undefined;
  const [year, month, day] = date.split('-').map(Number);
  return { year, month: month ?? null, day: day ?? null };
}

/** A list entry's dates, as fromFuzzyDate writes them */
export type EntryDates = { startedAt: string | null; completedAt: string | null };

/** AniList clears a date sent with no part known */
const NO_DATE: FuzzyDate = { year: null, month: null, day: null };

/**
 * Updates the token owner's own list entry: the watched episode count, the score (in their own
 * score format, 0 clearing it), or both. What isn't given is left as it is. A save copied from
 * another service also sets the status and dates, and gives the score out of 100 (`scoreRaw`),
 * whatever format the user scores in; an anime not yet on the list is added. Reverting a save that
 * finished an anime also sets how many times it was watched again (`repeat`), and clears the dates
 * it didn't have (`clear`): a date given as null is left as it is, as a copy does
 */
export async function saveEntry(
  token: string,
  mediaId: number,
  changes: {
    progress?: number;
    score?: number;
    status?: string;
    scoreRaw?: number;
    repeat?: number;
    startedAt?: string | null;
    completedAt?: string | null;
    clear?: (keyof EntryDates)[];
  },
  priority?: RequestPriority
): Promise<{ progress: number; score: number; status: string } & EntryDates> {
  if (!token) throw new AniListTokenError('An access token is required to update a list');
  const { clear = [], ...fields } = changes;
  const date = (name: keyof EntryDates) =>
    clear.includes(name) ? NO_DATE : toFuzzyDate(fields[name]);

  const data = await query<{
    SaveMediaListEntry: {
      progress: number;
      score: number;
      status: string;
      startedAt: FuzzyDate | null;
      completedAt: FuzzyDate | null;
    };
  }>(
    `mutation (
      $mediaId: Int
      $progress: Int
      $score: Float
      $status: MediaListStatus
      $scoreRaw: Int
      $repeat: Int
      $startedAt: FuzzyDateInput
      $completedAt: FuzzyDateInput
    ) {
      SaveMediaListEntry(
        mediaId: $mediaId
        progress: $progress
        score: $score
        status: $status
        scoreRaw: $scoreRaw
        repeat: $repeat
        startedAt: $startedAt
        completedAt: $completedAt
      ) { progress score status startedAt { ${FUZZY_DATE_FIELDS} } completedAt { ${FUZZY_DATE_FIELDS} } }
    }`,
    // Left out of the JSON when undefined, so AniList keeps the current value
    {
      mediaId,
      ...fields,
      startedAt: date('startedAt'),
      completedAt: date('completedAt'),
    },
    token,
    { priority }
  );

  const { startedAt, completedAt, ...saved } = data.SaveMediaListEntry;
  return { ...saved, startedAt: fromFuzzyDate(startedAt), completedAt: fromFuzzyDate(completedAt) };
}

/**
 * Saves several of the token owner's entries in one request, as AniList limits requests rather than
 * the changes in them: each one's episode count and status, and its score out of 100 and dates when
 * given. Anime not yet on the list are added. AniList refuses the whole request when it refuses one
 * of them
 */
export async function saveEntries(
  token: string,
  entries: ({
    mediaId: number;
    progress: number;
    status: string;
    scoreRaw?: number;
  } & Partial<EntryDates>)[],
  priority?: RequestPriority
): Promise<void> {
  if (!token) throw new AniListTokenError('An access token is required to update a list');
  if (!entries.length) return;
  const variables: Record<string, unknown> = {};
  const declarations = entries.map((entry, i) => {
    Object.assign(variables, {
      [`mediaId${i}`]: entry.mediaId,
      [`progress${i}`]: entry.progress,
      [`status${i}`]: entry.status,
      // Left out of the JSON when undefined, so AniList keeps the current score and dates
      [`scoreRaw${i}`]: entry.scoreRaw,
      [`startedAt${i}`]: toFuzzyDate(entry.startedAt),
      [`completedAt${i}`]: toFuzzyDate(entry.completedAt),
    });
    return `$mediaId${i}: Int, $progress${i}: Int, $status${i}: MediaListStatus, $scoreRaw${i}: Int, $startedAt${i}: FuzzyDateInput, $completedAt${i}: FuzzyDateInput`;
  });
  const saves = entries.map(
    (_, i) =>
      `save${i}: SaveMediaListEntry(mediaId: $mediaId${i}, progress: $progress${i}, status: $status${i}, scoreRaw: $scoreRaw${i}, startedAt: $startedAt${i}, completedAt: $completedAt${i}) { id }`
  );
  await query(`mutation (${declarations.join(', ')}) {\n${saves.join('\n')}\n}`, variables, token, {
    priority,
  });
}

/** An entry on a user's whole list, with what the sync page shows of its anime */
export type AniListListEntry = {
  status: string;
  progress: number;
  /** Out of 100; 0 when unscored */
  score: number;
  /** Unix time in seconds of the last change to the entry, or 0 when AniList doesn't know */
  updatedAt: number;
  startedAt: FuzzyDate | null;
  completedAt: FuzzyDate | null;
  /** The user's own notes, and how many times they watched it again */
  notes: string | null;
  repeat: number;
  media: {
    id: number;
    idMal: number | null;
    title: { romaji: string };
    coverImage: { extraLarge: string };
    isAdult: boolean;
  };
};

/**
 * Every anime on a user's own list, whatever its status, read 500 at a time (the most AniList
 * gives at once), up to 10,000
 */
export async function getAllListEntries(
  userId: number,
  token: string,
  priority?: RequestPriority
): Promise<AniListListEntry[]> {
  const entries: AniListListEntry[] = [];
  for (let chunk = 1, more = true; more && chunk <= 20; chunk++) {
    const data = await query<{
      MediaListCollection: {
        hasNextChunk: boolean;
        lists: { entries: AniListListEntry[] }[];
      };
    }>(
      `query ($userId: Int, $chunk: Int) {
        MediaListCollection(userId: $userId, type: ANIME, chunk: $chunk, perChunk: 500) {
          hasNextChunk
          lists {
            entries {
              status
              progress
              score(format: POINT_100)
              updatedAt
              startedAt { ${FUZZY_DATE_FIELDS} }
              completedAt { ${FUZZY_DATE_FIELDS} }
              notes
              repeat
              media { id idMal title { romaji } coverImage { extraLarge } isAdult }
            }
          }
        }
      }`,
      { userId, chunk },
      token,
      { priority }
    );
    // Custom lists mostly repeat entries of the status lists, but an entry hidden from the status
    // lists is only in its custom lists, so every list is read and each anime kept once
    for (const list of data.MediaListCollection.lists) entries.push(...list.entries);
    more = data.MediaListCollection.hasNextChunk;
  }
  return onePerAnime(entries);
}

export function getAiredEpisodes(media: AniListMedia): number | null {
  if (media.status === 'FINISHED') {
    return media.episodes;
  }

  if (media.status === 'NOT_YET_RELEASED') {
    return null;
  }

  // Airing shows may have no next episode scheduled yet
  return media.nextAiringEpisode ? media.nextAiringEpisode.episode - 1 : null;
}
