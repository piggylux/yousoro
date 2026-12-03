import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

let AniListApi: (typeof import('#lib/server/anilist.js'))['AniListApi'];

const cacheNamespace = vi.hoisted(() => ({ value: 0 }));
beforeEach(async () => {
  cacheNamespace.value++;
  vi.resetModules();
  ({ AniListApi } = await import('#lib/server/anilist.js'));
});

vi.mock('#lib/server/rate-limit.js', () => ({
  fingerprint: (value: string) => `${cacheNamespace.value}:${value}`,
  takeAniListRequest: async () => ({ allowed: true, retryAfter: 0 }),
  pauseAniList: vi.fn(),
}));

function media(title: { romaji: string; english: string | null }, synonyms: string[] | null) {
  return {
    id: 1,
    title,
    synonyms,
    status: 'RELEASING',
    episodes: 12,
    coverImage: { extraLarge: 'https://s4.anilist.co/cover.jpg' },
    endDate: { year: null, month: null, day: null },
    nextAiringEpisode: { episode: 5, airingAt: 0 },
    isAdult: false,
    meanScore: 78,
  };
}

type Airing = { mediaId: number; airingAt: number };

const tooManyRequests = () =>
  Response.json({ data: null, errors: [{ message: 'Too Many Requests' }] }, { status: 429 });

// Answers the list query the way AniList would, with one entry, the recent airings query with
// `airings`, and the airings log with the episodes `logged`, each with an error when null
function answerWith(
  entryMedia: ReturnType<typeof media>,
  airings: Airing[] | null = [],
  logged: number[] | null = []
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_: string, init: RequestInit) => {
      const { query } = JSON.parse(init.body as string) as { query: string };
      if (query.includes('m1: Page')) {
        return logged
          ? Response.json({
              data: { m1: { airingSchedules: logged.map((episode) => ({ episode })) } },
            })
          : tooManyRequests();
      }
      if (query.includes('airingSchedules')) {
        return airings
          ? Response.json({ data: { Page: { airingSchedules: airings } } })
          : tooManyRequests();
      }
      return Response.json({
        data: {
          MediaListCollection: {
            user: {
              id: 7,
              name: 'Piggylux',
              avatar: null,
              mediaListOptions: { scoreFormat: 'POINT_10_DECIMAL' },
            },
            lists: [
              {
                isCustomList: false,
                entries: [
                  { status: 'CURRENT', progress: 2, score: 8.5, updatedAt: 0, media: entryMedia },
                ],
              },
            ],
          },
        },
      });
    })
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AniListApi.getUserAnimeList', () => {
  it('reads calendar lists without requesting the optional recent-airing badges', async () => {
    answerWith(media({ romaji: 'Fixture', english: null }, []));
    const { animeList } = await new AniListApi('token').getUserAnimeList('Fixture', false);
    expect(animeList[0].currentEpisode).toBe(2);
    expect(animeList[0].recentEpisodeAiredAt).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('gives the English title, and the synonyms other than the main titles', async () => {
    answerWith(
      media({ romaji: 'Kanojo no Tomodachi', english: "My Girlfriend's Friend" }, [
        'Kanojo no Tomodachi',
        "My Girlfriend's Friend",
        'KanoTomo',
      ])
    );
    const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
    expect(animeList[0].title).toBe('Kanojo no Tomodachi');
    expect(animeList[0].englishTitle).toBe("My Girlfriend's Friend");
    expect(animeList[0].otherTitles).toEqual(['KanoTomo']);
  });

  it("gives the mean score, and the owner's score in their own score format", async () => {
    answerWith(media({ romaji: 'Koupen-chan', english: null }, []));
    const { scoreFormat, animeList } = await new AniListApi().getUserAnimeList('Piggylux');
    expect(scoreFormat).toBe('POINT_10_DECIMAL');
    expect(animeList[0].meanScore).toBe(78);
    expect(animeList[0].userScore).toBe(8.5);
  });

  it('copes with no English title and no synonyms', async () => {
    answerWith(media({ romaji: 'Koupen-chan', english: null }, null));
    const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
    expect(animeList[0].englishTitle).toBeNull();
    expect(animeList[0].otherTitles).toEqual([]);
  });

  it('gives when the latest episode aired, the newest airing of each anime', async () => {
    const now = Math.floor(Date.now() / 1000);
    answerWith(media({ romaji: 'Koupen-chan', english: null }, []), [
      { mediaId: 1, airingAt: now },
      { mediaId: 1, airingAt: now - 1000 },
    ]);
    const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
    expect(animeList[0].recentEpisodeAiredAt).toBe(now * 1000);
  });

  it('gives no air time for an anime that hasn’t aired an episode recently', async () => {
    answerWith(media({ romaji: 'Koupen-chan', english: null }, []), []);
    const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
    expect(animeList[0].recentEpisodeAiredAt).toBeNull();
  });

  it('lists an anime AniList holds twice once, as last updated, in the first one’s place', async () => {
    const entry = (id: number, progress: number, updatedAt: number) => ({
      status: 'CURRENT',
      progress,
      score: 0,
      updatedAt,
      media: { ...media({ romaji: `Anime ${id}`, english: null }, []), id },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: {
            MediaListCollection: {
              user: { id: 7, name: 'Piggylux', avatar: null, mediaListOptions: null },
              lists: [
                {
                  isCustomList: false,
                  entries: [entry(1, 1, 100), entry(2, 4, 100), entry(1, 10, 200)],
                },
                { isCustomList: true, entries: [entry(1, 10, 200)] },
              ],
            },
          },
        })
      )
    );
    const { animeList } = await new AniListApi().getUserAnimeList('Piggylux', false);
    expect(animeList.map(({ id, currentEpisode }) => [id, currentEpisode])).toEqual([
      [1, 10],
      [2, 4],
    ]);
  });

  describe('an anime still airing with no next episode scheduled', () => {
    const unscheduled = () => ({
      ...media({ romaji: 'Chiikawa', english: null }, []),
      episodes: null as unknown as number,
      nextAiringEpisode: null as unknown as { episode: number; airingAt: number },
    });

    it('counts the episodes aired from the latest one AniList logged', async () => {
      const now = Math.floor(Date.now() / 1000);
      answerWith(unscheduled(), [{ mediaId: 1, airingAt: now }], [5]);
      const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
      expect(animeList[0].numberAiredEpisodes).toBe(5);
      // Behind, so the latest episode may be new
      expect(animeList[0].recentEpisodeAiredAt).toBe(now * 1000);
    });

    it('counts the user caught up once they watched the latest one logged', async () => {
      answerWith(unscheduled(), [], [2]);
      const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
      expect(animeList[0].numberAiredEpisodes).toBe(2);
    });

    it('stays without a count once the user watched past the latest one logged', async () => {
      answerWith(unscheduled(), [], [1]);
      const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
      expect(animeList[0].numberAiredEpisodes).toBeNull();
    });

    it('stays without a count when AniList logged no airings', async () => {
      answerWith(unscheduled(), [], []);
      const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
      expect(animeList[0].numberAiredEpisodes).toBeNull();
    });

    it('still gives the list when AniList fails to give the log', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      answerWith(unscheduled(), [], null);
      const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
      expect(animeList[0].title).toBe('Chiikawa');
      expect(animeList[0].numberAiredEpisodes).toBeNull();
    });

    it('is not looked up for an anime with a next episode scheduled', async () => {
      answerWith(media({ romaji: 'Koupen-chan', english: null }, []), [], [9]);
      const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
      expect(animeList[0].numberAiredEpisodes).toBe(4);
      const queries = vi
        .mocked(fetch)
        .mock.calls.map(
          ([, init]) => (JSON.parse(init!.body as string) as { query: string }).query
        );
      expect(queries.some((query) => query.includes('m1: Page'))).toBe(false);
    });
  });

  it('still gives the list when AniList fails to give recent airings', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    answerWith(media({ romaji: 'Koupen-chan', english: null }, []), null);
    const { animeList } = await new AniListApi().getUserAnimeList('Piggylux');
    expect(animeList[0].title).toBe('Koupen-chan');
    expect(animeList[0].recentEpisodeAiredAt).toBeNull();
  });
});
