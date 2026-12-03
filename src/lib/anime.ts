import type { Anime } from '#lib/types/anime.js';

/** Aired episodes the user hasn't watched yet, or 0 when they're caught up or it isn't known. */
export function getEpisodesToWatch(anime: Anime): number {
  return anime.numberAiredEpisodes
    ? Math.max(0, anime.numberAiredEpisodes - anime.currentEpisode)
    : 0;
}

/** How long after it airs an episode counts as new: a day, and some slack for time zones */
export const NEW_EPISODE_MS = 36 * 60 * 60 * 1000;

/** From this many episodes behind, a backlog gets the deeper badge */
export const BIG_BACKLOG = 10;

/**
 * Whether the anime could have a new episode for the user: a recent one they haven't watched.
 * Rewatches don't count: their episodes aren't new
 */
export function mayHaveNewEpisode(anime: Anime): boolean {
  return !anime.rewatching && anime.recentEpisodeAiredAt !== null && getEpisodesToWatch(anime) > 0;
}

/** Whether an episode the user hasn't watched yet aired just now (within NEW_EPISODE_MS) */
export function hasNewEpisode(anime: Anime, now: number): boolean {
  const airedAt = anime.recentEpisodeAiredAt;
  return (
    mayHaveNewEpisode(anime) &&
    airedAt !== null &&
    airedAt <= now &&
    now - airedAt <= NEW_EPISODE_MS
  );
}

/** What the user can do next with an anime, shown as its badge and used to sort the list. */
export type WatchState =
  | 'to-watch'
  | 'completed'
  | 'caught-up'
  // No aired count is known for the states below
  | 'next-episode-unscheduled'
  | 'hiatus'
  | 'not-aired'
  | 'cancelled'
  | 'unknown';

export function getWatchState(anime: Anime): WatchState {
  // Both services report 0 episodes while the total isn't known yet
  if (anime.numberEpisodes && anime.currentEpisode >= anime.numberEpisodes) return 'completed';
  if (getEpisodesToWatch(anime) > 0) return 'to-watch';
  if (anime.numberAiredEpisodes) return 'caught-up';

  switch (anime.status) {
    case 'RELEASING':
      return 'next-episode-unscheduled';
    case 'HIATUS':
      return 'hiatus';
    case 'NOT_YET_RELEASED':
      return 'not-aired';
    case 'CANCELLED':
      return 'cancelled';
    default:
      return 'unknown';
  }
}

/**
 * Search the next episode on any list, but never completed shows. Once caught up, the next one
 * isn't out yet, as AniList counting it aired makes the show one behind, so search the latest
 * episode out instead: the one the user watched last. A show still airing without a next episode
 * scheduled has no aired count, as with streaming releases AniList has no schedule for, so the
 * next episode may well be out: search it
 */
export function getEpisodeToSearch(anime: Anime): number | null {
  const state = getWatchState(anime);
  if (state === 'to-watch') return anime.currentEpisode + 1;
  // A first episode scheduled but not out yet counts 0 aired, which reads as unscheduled too
  if (state === 'next-episode-unscheduled')
    return anime.nextEpisode ? null : anime.currentEpisode + 1;
  if (state === 'caught-up') return anime.currentEpisode;
  return null;
}

/**
 * The episodes a search can step through, from `first` to `last`, and where the user is in the
 * show: the episodes they're behind on, from `firstToWatch` to `last`, or caught up, or with the
 * next episode unscheduled, which `last` then is
 */
export type EpisodeRange = { first: number; last: number } & (
  | { state: 'to-watch'; firstToWatch: number }
  | { state: 'caught-up' | 'next-episode-unscheduled' }
);

/**
 * The episodes a search can step through: back to the first, for one the user watched, and on to
 * the last aired when they're behind, or otherwise to the one to search. The aired count can run
 * one over the total, as AniList counts an episode aired a little early, so the total caps it when
 * known. Null when there's nothing to search, or for a state with no range, as the search then
 * keeps to its one episode
 */
export function getEpisodeRangeToSearch(anime: Anime): EpisodeRange | null {
  const episode = getEpisodeToSearch(anime);
  if (episode === null) return null;
  const first = 1;
  const state = getWatchState(anime);
  switch (state) {
    case 'caught-up':
    case 'next-episode-unscheduled':
      return { state, first, last: episode };
    case 'to-watch': {
      // Being behind means an aired count is known
      const aired = anime.numberAiredEpisodes ?? episode;
      const out = anime.numberEpisodes ? Math.min(aired, anime.numberEpisodes) : aired;
      return { state, first, firstToWatch: episode, last: Math.max(episode, out) };
    }
    default:
      return null;
  }
}

/**
 * The sections of a list, in the order they're listed: new episodes to watch, then rewatches,
 * which can wait as every episode has aired, then caught-up or completed anime, then those without
 * episode info. The viewer can hide any of them
 */
export const LIST_SECTIONS = ['behind', 'rewatching', 'caught-up', 'other'] as const;
export type ListSection = (typeof LIST_SECTIONS)[number];

/** What each section is called, on its filter */
export const LIST_SECTION_LABELS: Record<ListSection, string> = {
  behind: 'Behind',
  rewatching: 'Rewatching',
  'caught-up': 'Caught up',
  other: 'Other',
};

export function isListSection(value: unknown): value is ListSection {
  return LIST_SECTIONS.includes(value as ListSection);
}

export function getListSection(anime: Anime): ListSection {
  switch (getWatchState(anime)) {
    case 'to-watch':
      return anime.rewatching ? 'rewatching' : 'behind';
    case 'completed':
    case 'caught-up':
      return 'caught-up';
    default:
      return 'other';
  }
}

/** Lower comes first, in the order of LIST_SECTIONS */
function getSortGroup(anime: Anime): number {
  return LIST_SECTIONS.indexOf(getListSection(anime));
}

/**
 * Anime with new episodes to watch first: those whose episode just aired, the newest airing first,
 * then the others. Then rewatches. Otherwise the ones the user updated most recently come first,
 * since those are what they're actively watching. Then caught-up anime, the next
 * episode to air first. Then anime with no episode info. Anime in the same place keep their
 * original order.
 */
export function sortWatchingList(animeList: Anime[]): Anime[] {
  return animeList.toSorted((a, b) => {
    const groupA = getSortGroup(a);
    const groupB = getSortGroup(b);
    if (groupA !== groupB) return groupA - groupB;
    if (groupA === 0) {
      // Whether an episode aired recently is as of when the list loaded, so the order doesn't
      // change while the viewer looks at it
      const airedA = a.recentEpisodeAiredAt ?? 0;
      const airedB = b.recentEpisodeAiredAt ?? 0;
      if (airedA !== airedB) return airedB - airedA;
    }
    // Within a group, anime with no update time or no scheduled episode go last
    if (groupA <= 1) return (b.lastUpdatedAt ?? 0) - (a.lastUpdatedAt ?? 0);
    if (groupA === 2) {
      // `|| 0` because two unscheduled anime give Infinity - Infinity, which is NaN
      return (a.nextEpisode?.airsAt ?? Infinity) - (b.nextEpisode?.airsAt ?? Infinity) || 0;
    }
    return 0;
  });
}

/** The soonest scheduled episode across the whole list, or null when none is scheduled. */
export function getNextUp(
  animeList: Anime[]
): { anime: Anime; episode: number; airsAt: number } | null {
  let nextUp: { anime: Anime; episode: number; airsAt: number } | null = null;
  for (const anime of animeList) {
    if (anime.nextEpisode && (!nextUp || anime.nextEpisode.airsAt < nextUp.airsAt)) {
      nextUp = { anime, episode: anime.nextEpisode.number, airsAt: anime.nextEpisode.airsAt };
    }
  }
  return nextUp;
}

export type Backlog = {
  /** Unwatched aired episodes across the whole list */
  episodes: number;
  /** How many anime those episodes come from */
  anime: number;
  /** The anime with the most episodes left, the first one listed on a tie */
  biggest: { anime: Anime; episodes: number } | null;
};

/*
 * Text as the search compares it: lowercase, without accents ("pokemon" finds "Pokémon"), and with
 * punctuation and symbols as spaces, as people rarely type them ("yu gi oh" finds "Yu☆Gi☆Oh!")
 */
const foldText = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ');

/** An anime's titles, folded once so each search only compares them */
export type SearchIndex = {
  /** Every title, folded, one after another */
  words: string;
  /** The same without any spaces, so "yugioh" finds "Yu-Gi-Oh!" and "rezero" finds "Re:Zero" */
  squashed: string;
};

export function searchIndex(
  anime: Pick<Anime, 'title' | 'englishTitle'> & { otherTitles?: string[] }
): SearchIndex {
  const words = foldText(
    [anime.title, anime.englishTitle ?? '', ...(anime.otherTitles ?? [])].join(' ')
  );
  return { words, squashed: words.replaceAll(' ', '') };
}

/** The words of a search, folded like the titles; none for an empty search */
export function searchWords(search: string): string[] {
  return foldText(search).split(' ').filter(Boolean);
}

/**
 * Whether an anime's titles, any of them, hold every word of the search, in any order and in part.
 * Words match with or without the spaces and punctuation between them. No words match every anime
 */
export function matchesSearch(index: SearchIndex, words: string[]): boolean {
  return words.every((word) => index.words.includes(word) || index.squashed.includes(word));
}

/** The anime in the sections the viewer shows, in the same order */
export function inShownSections(animeList: Anime[], hiddenSections: ListSection[]): Anime[] {
  if (hiddenSections.length === 0) return animeList;
  return animeList.filter((anime) => !hiddenSections.includes(getListSection(anime)));
}

/** How many anime are in each section */
export function countBySection(animeList: Anime[]): Record<ListSection, number> {
  const counts: Record<ListSection, number> = {
    behind: 0,
    rewatching: 0,
    'caught-up': 0,
    other: 0,
  };
  for (const anime of animeList) counts[getListSection(anime)] += 1;
  return counts;
}

/** The anime to list: all of them, or without those AniList marks as adult when they're hidden */
export function withoutHiddenMature<T extends Pick<Anime, 'isAdult'>>(
  animeList: T[],
  showMature: boolean
): T[] {
  return showMature ? animeList : animeList.filter((anime) => !anime.isAdult);
}

/**
 * New episodes the user has fallen behind on. Rewatches are left out: their episodes aired long
 * ago, and the user watches them at their own pace.
 */
export function getBacklog(animeList: Anime[]): Backlog {
  const backlog: Backlog = { episodes: 0, anime: 0, biggest: null };
  for (const anime of animeList) {
    if (anime.rewatching) continue;
    const episodes = getEpisodesToWatch(anime);
    if (episodes > 0) {
      backlog.episodes += episodes;
      backlog.anime += 1;
      if (!backlog.biggest || episodes > backlog.biggest.episodes) {
        backlog.biggest = { anime, episodes };
      }
    }
  }
  return backlog;
}
