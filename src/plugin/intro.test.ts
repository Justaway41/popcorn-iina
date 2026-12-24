import { expect, test } from "bun:test";

import {
    buildTheIntroDbQueries,
    mergeSegments,
    parseTheIntroDbSegments,
    findChapterCredits,
    findChapterIntro,
    findChapterRecap,
    getOverlayAction,
    isInsideIntro,
    NEXT_EPISODE_TAIL_SEC,
    mapAnimeEpisode,
    mapCourEpisode,
    parseAniListRoot,
    parseAniListSequel,
    parseAniSkipInterval,
    parseIntroDbSegment,
    parseKitsuMalId,
    sanitizeSegments,
    seasonEpisodeCounts
} from "./intro";

test("uses a named intro chapter with the next chapter as its end", () => {
    expect(findChapterIntro([
        { title: "Preview", start: 0 },
        { title: "Opening", start: 30 },
        { title: "Episode", start: 120 }
    ])).toEqual({ start: 30, end: 120 });
    expect(findChapterIntro([
        { title: "Opening Theme", start: 30 },
        { title: "Episode", start: 120 }
    ])).toEqual({ start: 30, end: 120 });
    // Names a person typed, not a fixed vocabulary: ED1 and NCOP are ordinary in anime releases.
    expect(findChapterIntro([
        { title: "NCOP", start: 20 },
        { title: "Part A", start: 110 }
    ])).toEqual({ start: 20, end: 110 });
    // Still strict at the start of the name, so a chapter that merely begins with the letters
    // of one is not mistaken for it.
    expect(findChapterIntro([
        { title: "Introduction", start: 30 },
        { title: "Episode", start: 120 }
    ])).toBeNull();
    expect(findChapterIntro([{ title: "OP", start: 30 }])).toBeNull();
});

test("uses named credits chapters through the next chapter or media duration", () => {
    expect(findChapterCredits([
        { title: "Episode", start: 0 },
        { title: "Credits", start: 1200 }
    ], 1500)).toEqual({ start: 1200, end: 1500 });
    expect(findChapterCredits([
        { title: "ED", start: 1200 },
        { title: "Preview", start: 1410 }
    ], 1500)).toEqual({ start: 1200, end: 1410 });
    expect(findChapterCredits([{ title: "Ending Theme", start: 1200 }], 1500))
        .toEqual({ start: 1200, end: 1500 });
    expect(findChapterCredits([
        { title: "ED1", start: 1300 },
        { title: "Preview", start: 1400 }
    ], 1500)).toEqual({ start: 1300, end: 1400 });
    // An endcard is not the ending song.
    expect(findChapterCredits([{ title: "Endcard", start: 1200 }], 1500)).toBeNull();
    expect(findChapterCredits([{ title: "Outro", start: 1200 }], 0)).toBeNull();
});

test("extracts only a MyAnimeList anime mapping from Kitsu", () => {
    expect(parseKitsuMalId({ data: [
        { attributes: { externalSite: "anilist/anime", externalId: "154587" } },
        { attributes: { externalSite: "myanimelist/anime", externalId: "52991" } }
    ] })).toBe("52991");
    expect(parseKitsuMalId({ data: [{ attributes: { externalSite: "myanimelist/manga", externalId: "1" } }] }))
        .toBe("");
});

test("accepts only a finite positive AniSkip opening interval", () => {
    expect(parseAniSkipInterval({
        found: true,
        results: [{ skipType: "op", interval: { startTime: 116.748, endTime: 206.748 } }]
    })).toEqual({ start: 116.748, end: 206.748 });
    expect(parseAniSkipInterval({
        found: true,
        results: [{ skipType: "ed", interval: { startTime: 100, endTime: 200 } }]
    })).toBeNull();
    expect(parseAniSkipInterval({
        found: true,
        results: [{ skipType: "op", interval: { startTime: 200, endTime: 100 } }]
    })).toBeNull();
});

test("selects an AniSkip ending interval when requested", () => {
    const response = {
        found: true,
        results: [
            { skipType: "op", interval: { startTime: 100, endTime: 200 } },
            { skipType: "ed", interval: { startTime: 1320, endTime: 1410 } }
        ]
    };
    expect(parseAniSkipInterval(response, "ed")).toEqual({ start: 1320, end: 1410 });
});

test("shows the control from the intro start until just before its end", () => {
    const interval = { start: 10, end: 100 };
    expect(isInsideIntro(9.99, interval)).toBe(false);
    expect(isInsideIntro(10, interval)).toBe(true);
    expect(isInsideIntro(99.99, interval)).toBe(true);
    expect(isInsideIntro(100, interval)).toBe(false);
});

test("prioritizes Skip Intro over a ready Next Episode action", () => {
    const segments = { intro: { start: 10, end: 100 }, recap: null, credits: { start: 90, end: 150 } };
    expect(getOverlayAction(95, segments, true)).toBe("intro");
    expect(getOverlayAction(120, segments, true)).toBe("next");
    expect(getOverlayAction(120, segments, false)).toBeNull();
    expect(getOverlayAction(160, segments, true)).toBeNull();
});

test("offers Skip Recap ahead of the intro that follows it", () => {
    const segments = {
        intro: { start: 100, end: 190 },
        recap: { start: 10, end: 100 },
        credits: null
    };
    expect(getOverlayAction(50, segments, true)).toBe("recap");
    expect(getOverlayAction(100, segments, true)).toBe("intro");
    // overlapping data must not let a recap mask the intro past its own end
    expect(getOverlayAction(150, { ...segments, recap: { start: 10, end: 900 } }, true)).toBe("recap");
});

test("falls back to the tail of the file when no credits interval was found", () => {
    const duration = 3000;
    const bare = { intro: null, recap: null, credits: null };
    expect(getOverlayAction(duration - NEXT_EPISODE_TAIL_SEC - 1, bare, true, duration)).toBeNull();
    expect(getOverlayAction(duration - NEXT_EPISODE_TAIL_SEC, bare, true, duration)).toBe("next");
    // nothing to play next means nothing to offer
    expect(getOverlayAction(duration - 1, bare, false, duration)).toBeNull();
    // credits sitting early in the file are an outro, and do not stop the tail closing the episode
    const withCredits = { ...bare, credits: { start: 100, end: 200 } };
    expect(getOverlayAction(duration - 1, withCredits, true, duration)).toBe("next");
    expect(getOverlayAction(150, withCredits, true, duration)).toBe("credits");
    // short clips are not episodes; the whole file would otherwise be "the tail"
    expect(getOverlayAction(120, bare, true, 130)).toBeNull();
    // an unknown duration must not trigger anything
    expect(getOverlayAction(120, bare, true, 0)).toBeNull();
});

test("offers the skip again after seeking back into an interval already skipped", () => {
    const segments = { intro: { start: 0, end: 32 }, recap: null, credits: null };
    expect(getOverlayAction(10, segments, false)).toBe("intro");
    // skipping seeks just past the end, so the control falls away on its own
    expect(getOverlayAction(32.5, segments, false)).toBeNull();
    // and the interval must survive that, or rewinding leaves nothing to offer
    expect(getOverlayAction(10, segments, false)).toBe("intro");
});

test("reads an IntroDB segment, treating an absent one as no data", () => {
    // captured from api.introdb.app for Dark S01E01
    const dark = {
        imdb_id: "tt5753856",
        season: 1,
        episode: 1,
        intro: { start_sec: 192, end_sec: 276, start_ms: 192000, end_ms: 276000, confidence: 1, submission_count: 1 },
        recap: null,
        outro: { start_sec: 2907, end_sec: 3092, start_ms: 2907000, end_ms: 3092000, confidence: 1, submission_count: 1 }
    };
    expect(parseIntroDbSegment(dark, "intro")).toEqual({ start: 192, end: 276 });
    expect(parseIntroDbSegment(dark, "outro")).toEqual({ start: 2907, end: 3092 });
    expect(parseIntroDbSegment(dark, "recap")).toBeNull();
    // fractional seconds are real: Game of Thrones S01E01 outro
    expect(parseIntroDbSegment({ outro: { start_sec: 3631.5, end_sec: 3699.5 } }, "outro"))
        .toEqual({ start: 3631.5, end: 3699.5 });
    // an intro starting at zero is valid, as on Friends
    expect(parseIntroDbSegment({ intro: { start_sec: 0, end_sec: 47 } }, "intro"))
        .toEqual({ start: 0, end: 47 });
    // an unknown title still answers 200 with nulls rather than 404
    expect(parseIntroDbSegment({ imdb_id: "tt9999999", intro: null, recap: null, outro: null }, "intro"))
        .toBeNull();
    expect(parseIntroDbSegment({ intro: { start_sec: 200, end_sec: 100 } }, "intro")).toBeNull();
    expect(parseIntroDbSegment({ intro: { start_sec: -5, end_sec: 100 } }, "intro")).toBeNull();
    expect(parseIntroDbSegment({ intro: { end_sec: 100 } }, "intro")).toBeNull();
    expect(parseIntroDbSegment(null, "intro")).toBeNull();
});

test("rejects skip intervals that would seek out of the episode", () => {
    const intro = { start: 30, end: 120 };
    const credits = { start: 1400, end: 1440 };
    // a rip chaptered only "Intro" then "Credits" makes the whole episode look like an intro
    expect(sanitizeSegments({ intro: { start: 0, end: 1400 }, recap: null, credits }, 1440))
        .toEqual({ intro: null, recap: null, credits });
    // nor may a skip land in the tail, where it would offer Next Episode instead of the episode
    expect(sanitizeSegments({ intro: { start: 1300, end: 1400 }, recap: null, credits: null }, 1440))
        .toEqual({ intro: null, recap: null, credits: null });
    expect(sanitizeSegments({ intro, recap: { start: 0, end: 30 }, credits }, 1440))
        .toEqual({ intro, recap: { start: 0, end: 30 }, credits });
    // credits legitimately run to the end of the file, and a submission timed against a slightly
    // longer cut runs just past it: that is still where the credits are
    expect(sanitizeSegments({ intro, recap: null, credits: { start: 1400, end: 1440.1 } }, 1440))
        .toEqual({ intro, recap: null, credits: { start: 1400, end: 1440 } });
    // far past it is another edit, whose timings say nothing about this file
    expect(sanitizeSegments({ intro, recap: null, credits: { start: 1400, end: 1520 } }, 1440))
        .toEqual({ intro, recap: null, credits: null });
    expect(sanitizeSegments({ intro, recap: null, credits: { start: 1450, end: 1480 } }, 1440))
        .toEqual({ intro, recap: null, credits: null });
    // an opening filed as credits, as TheIntroDB does for Naruto S04E13, is not an outro
    expect(sanitizeSegments({ intro, recap: null, credits: { start: 0, end: 89 } }, 1440))
        .toEqual({ intro, recap: null, credits: null });
    // an unknown duration cannot rule anything out beyond the length of the segment itself
    expect(sanitizeSegments({ intro, recap: null, credits }, 0))
        .toEqual({ intro, recap: null, credits });
});

test("an ending song inside the episode is an outro to skip, not the end of the episode", () => {
    const duration = 1440;
    // A 24 minute episode whose ED runs 19:00-20:30, with a scene after it.
    const segments = { intro: null, recap: null, credits: { start: 1140, end: 1230 } };

    expect(getOverlayAction(1200, segments, true, duration)).toBe("credits");
    // Past the outro the episode carries on, so nothing is offered until the tail.
    expect(getOverlayAction(1250, segments, true, duration)).toBeNull();
    // The end of the file still offers the next episode, which credits used to suppress.
    expect(getOverlayAction(1400, segments, true, duration)).toBe("next");

    // Credits that run to the end of the file are the end of the episode, as before.
    const ending = { intro: null, recap: null, credits: { start: 1380, end: 1440 } };
    expect(getOverlayAction(1400, ending, true, duration)).toBe("next");

    // Without a duration there is no inside to be past, so credits stay the end.
    expect(getOverlayAction(1200, segments, true, 0)).toBe("next");
    // Skipping an outro seeks inside this file, so it does not wait for a next episode to load.
    expect(getOverlayAction(1200, segments, false, duration)).toBe("credits");
    // Leaving the episode does need one.
    expect(getOverlayAction(1400, segments, false, duration)).toBeNull();
    expect(getOverlayAction(1400, ending, false, duration)).toBeNull();
});

test("credits too long to be an ending song are not offered as a skip", () => {
    // A chapter named "Ending" with nothing after it until far later swallows the episode.
    const segments = { intro: null, recap: null, credits: { start: 60, end: 1000 } };

    expect(getOverlayAction(300, segments, true, 1440)).toBeNull();
    expect(getOverlayAction(1400, segments, true, 1440)).toBe("next");
});

test("an outro with a scene after it is skipped, however short that scene is", () => {
    // The ordinary anime shape: the ending song, then half a minute of epilogue or preview.
    const anime = { intro: null, recap: null, credits: { start: 1300, end: 1390 } };
    expect(getOverlayAction(1350, anime, true, 1420)).toBe("credits");
    // Once past the outro there is nothing left to skip, so leaving is offered over the scene.
    expect(getOverlayAction(1391, anime, true, 1420)).toBe("next");
    // A few seconds of black or a studio card is not a scene worth stopping for.
    expect(getOverlayAction(1350, anime, true, 1398)).toBe("next");
});

test("credits too long to skip still offer the next episode when they close the file", () => {
    const long = { intro: null, recap: null, credits: { start: 3200, end: 3560 } };
    expect(getOverlayAction(3300, long, true, 3590)).toBe("next");
});

test("the tail does not offer the next episode before credits known to start later", () => {
    const short = { intro: null, recap: null, credits: { start: 1475, end: 1500 } };
    expect(getOverlayAction(1450, short, true, 1500)).toBeNull();
    expect(getOverlayAction(1480, short, true, 1500)).toBe("next");
});

test("prefers the chapter naming the opening song over one calling the cold open Intro", () => {
    expect(findChapterIntro([
        { title: "Intro", start: 0 }, { title: "OP", start: 37 }, { title: "Part A", start: 127 }
    ])).toEqual({ start: 37, end: 127 });
    // Avant is the scene before the opening, which is the episode itself.
    expect(findChapterIntro([
        { title: "Avant", start: 0 }, { title: "OP", start: 389 }, { title: "Part A", start: 479 }
    ])).toEqual({ start: 389, end: 479 });
    expect(findChapterIntro([{ title: "Avant", start: 0 }, { title: "Part A", start: 90 }])).toBeNull();
});

test("reads the other chapter names real releases use", () => {
    expect(findChapterIntro([{ title: "Title Credits", start: 204 }, { title: "Scene", start: 213 }]))
        .toEqual({ start: 204, end: 213 });
    const portuguese = [
        { title: "Abertura (Song)", start: 69 }, { title: "Episódio", start: 159 },
        { title: "Encerramento (Song)", start: 1328 }, { title: "Aviso", start: 1418 }
    ];
    expect(findChapterIntro(portuguese)).toEqual({ start: 69, end: 159 });
    expect(findChapterCredits(portuguese, 1440)).toEqual({ start: 1328, end: 1418 });
    expect(findChapterRecap([
        { title: "Opening", start: 11 }, { title: "Recap", start: 101 }, { title: "Part A", start: 190 }
    ])).toEqual({ start: 101, end: 190 });
});

test("takes the credits that close the episode, not a stray one near the start", () => {
    const stray = { title: "End Credits", start: 169 };
    const scene = { title: "Scene", start: 178 };
    expect(findChapterCredits([stray, scene, { title: "End Credits", start: 2535 }], 2600))
        .toEqual({ start: 2535, end: 2600 });
    // Two in a row are one run of credits.
    expect(findChapterCredits([
        { title: "ED", start: 1300 }, { title: "Credits", start: 1390 }, { title: "Preview", start: 1410 }
    ], 1440)).toEqual({ start: 1300, end: 1410 });
});

const search = (media: unknown[]) => ({ data: { Page: { media } } });
const tv = (id: number, idMal: number, year: number, episodes: number | null, english: string, extra: Record<string, unknown> = {}) => ({
    id, idMal, format: "TV", episodes, startDate: { year, month: 4 }, synonyms: [], title: { english, romaji: english }, ...extra
});

test("finds the first cour of the franchise a title names, and only for a title it knows", () => {
    // Copied shape of a live search: the search ranks a sequel above the first season.
    const bleach = search([
        tv(2, 53998, 2023, 13, "BLEACH: Thousand-Year Blood War - The Separation"),
        tv(1, 41467, 2022, 13, "BLEACH: Thousand-Year Blood War"),
        tv(3, 56784, 2024, 14, "BLEACH: Thousand-Year Blood War - The Conflict")
    ]);
    expect(parseAniListRoot(bleach, "Bleach: Thousand-Year Blood War")).toEqual({ anilistId: 1, malId: "41467", episodes: 13 });

    // A spin-off shares the leading words but the first season is earlier, so it is the root.
    const titan = search([
        tv(5, 31374, 2015, 12, "Attack on Titan: Junior High"),
        tv(4, 16498, 2013, 25, "Attack on Titan"),
        { ...tv(6, 42091, 2020, 1, "Attack on Titan ~Chronicle~"), format: "MOVIE" }
    ]);
    expect(parseAniListRoot(titan, "Attack on Titan")?.malId).toBe("16498");
    // Romaji and synonyms count as the title too; punctuation and case do not.
    expect(parseAniListRoot(search([tv(7, 16498, 2013, 25, "Attack on Titan", { title: { english: "Attack on Titan", romaji: "Shingeki no Kyojin" } })]), "SHINGEKI NO KYOJIN")?.malId).toBe("16498");
    expect(parseAniListRoot(search([tv(8, 52991, 2023, 28, "Frieren: Beyond Journey\u2019s End")]), "Frieren: Beyond Journey's End")?.malId).toBe("52991");

    // A search answers something for any words at all; without a matching title it is not anime.
    expect(parseAniListRoot(search([tv(9, 1, 2001, 12, "Office Ladies Anime")]), "The Office")).toBeNull();
    expect(parseAniListRoot(search([{ ...tv(10, 21, 1999, null, "ONE PIECE"), idMal: null }]), "One Piece")).toBeNull();
    expect(parseAniListRoot({ errors: [{ message: "Too Many Requests" }] }, "One Piece")).toBeNull();
    expect(parseAniListRoot(null, "")).toBeNull();
});

test("follows the earliest sequel that is itself a run of episodes", () => {
    const relations = (edges: unknown[]) => ({ data: { Media: { relations: { edges } } } });
    expect(parseAniListSequel(relations([
        { relationType: "SIDE_STORY", node: tv(20, 31374, 2015, 12, "Junior High") },
        { relationType: "SEQUEL", node: { ...tv(21, 36702, 2018, 1, "Roar of Awakening"), format: "MOVIE" } },
        { relationType: "SEQUEL", node: tv(22, 35760, 2018, 12, "Season 3") },
        { relationType: "PREQUEL", node: tv(23, 16498, 2013, 25, "Season 1") }
    ]))).toEqual({ anilistId: 22, malId: "35760", episodes: 12 });
    // An airing cour reports no episode count yet.
    expect(parseAniListSequel(relations([{ relationType: "SEQUEL", node: tv(24, 61316, 2026, null, "Season 4") }])))
        .toEqual({ anilistId: 24, malId: "61316", episodes: null });
    expect(parseAniListSequel(relations([]))).toBeNull();
    expect(parseAniListSequel({ errors: [] })).toBeNull();
});

test("counts a series' episodes per season, leaving specials out", () => {
    const episodes = [
        { season: 1, episode: 1 }, { season: 1, episode: 2 }, { season: 0, episode: 1 },
        { season: 2, episode: 1 }, { season: 2, episode: 2 }, { season: 2, episode: 3 }
    ];
    expect(seasonEpisodeCounts(episodes)).toEqual([{ season: 1, count: 2 }, { season: 2, count: 3 }]);
    expect(seasonEpisodeCounts([])).toEqual([]);
});

test("places a Cinemeta season and episode in the cour AniSkip keys by", () => {
    const entry = (malId: string, episodes: number | null) => ({ anilistId: Number(malId), malId, episodes });
    // Attack on Titan: Cinemeta season 3 is 22 episodes, MAL has it as 12 + 10.
    const titan = [entry("16498", 25), entry("25777", 12), entry("35760", 12), entry("38524", 10), entry("40028", 16), entry("48583", 12)];
    const titanSeasons = [{ season: 1, count: 25 }, { season: 2, count: 12 }, { season: 3, count: 22 }, { season: 4, count: 28 }];
    expect(mapAnimeEpisode(titanSeasons, titan, 1, 21)).toEqual({ malId: "16498", episode: 21 });
    expect(mapAnimeEpisode(titanSeasons, titan, 3, 12)).toEqual({ malId: "35760", episode: 12 });
    expect(mapAnimeEpisode(titanSeasons, titan, 3, 15)).toEqual({ malId: "38524", episode: 3 });
    expect(mapAnimeEpisode(titanSeasons, titan, 4, 20)).toEqual({ malId: "48583", episode: 4 });
    // Past everything the chain covers there is nothing to ask for.
    expect(mapAnimeEpisode(titanSeasons, titan, 4, 29)).toBeNull();
    expect(mapAnimeEpisode(titanSeasons, titan, 5, 1)).toBeNull();

    // One cour give or take a special is that cour, so the specials do not shift later seasons.
    const seasonsWithSpecial = [{ season: 1, count: 26 }, { season: 2, count: 12 }];
    expect(mapAnimeEpisode(seasonsWithSpecial, titan, 2, 1)).toEqual({ malId: "25777", episode: 1 });
    // One cour split across two Cinemeta seasons continues its numbering.
    const split = [{ season: 1, count: 13 }, { season: 2, count: 12 }];
    expect(mapAnimeEpisode(split, [entry("31240", 25)], 2, 1)).toEqual({ malId: "31240", episode: 14 });
    // An airing cour with no count yet covers the rest of its season.
    expect(mapAnimeEpisode([{ season: 1, count: 1100 }], [entry("21", null)], 1, 1000)).toEqual({ malId: "21", episode: 1000 });
    expect(mapAnimeEpisode([], titan, 1, 1)).toBeNull();
});

test("reads a cour episode back onto the season the sidebar draws", () => {
    const entry = (malId: string, episodes: number | null) => ({ anilistId: Number(malId), malId, episodes });
    // Bleach: Thousand-Year Blood War. Simkl files every cour as its own show numbered from
    // one, so "episode 6 of MAL 56784" is the sidebar's season 3 episode 6.
    const bleach = [entry("41467", 13), entry("53998", 13), entry("56784", 14), entry("62651", 10)];
    const bleachSeasons = [
        { season: 1, count: 13 },
        { season: 2, count: 13 },
        { season: 3, count: 14 },
        { season: 4, count: 10 }
    ];
    expect(mapCourEpisode(bleachSeasons, bleach, "56784", 6)).toEqual({ season: 3, episode: 6 });
    expect(mapCourEpisode(bleachSeasons, bleach, "41467", 13)).toEqual({ season: 1, episode: 13 });
    expect(mapCourEpisode(bleachSeasons, bleach, "53998", 1)).toEqual({ season: 2, episode: 1 });
    // Nothing to place: past the cour's own length, or a cour this show does not contain.
    expect(mapCourEpisode(bleachSeasons, bleach, "56784", 15)).toBeNull();
    expect(mapCourEpisode(bleachSeasons, bleach, "16498", 1)).toBeNull();

    // Exact inverse of the forward mapping, including a season split across two MAL entries
    // and a cour split across two Cinemeta seasons.
    const titan = [entry("16498", 25), entry("25777", 12), entry("35760", 12), entry("38524", 10), entry("40028", 16), entry("48583", 12)];
    const titanSeasons = [{ season: 1, count: 25 }, { season: 2, count: 12 }, { season: 3, count: 22 }, { season: 4, count: 28 }];
    for (const [season, episode] of [[1, 21], [3, 12], [3, 15], [4, 20]] as const) {
        const cour = mapAnimeEpisode(titanSeasons, titan, season, episode);
        expect(cour).not.toBeNull();
        expect(mapCourEpisode(titanSeasons, titan, cour?.malId ?? "", cour?.episode ?? 0))
            .toEqual({ season, episode });
    }
    const split = [{ season: 1, count: 13 }, { season: 2, count: 12 }];
    expect(mapCourEpisode(split, [entry("31240", 25)], "31240", 14)).toEqual({ season: 2, episode: 1 });
    expect(mapCourEpisode([], titan, "16498", 1)).toBeNull();
});

test("takes the AniSkip submission nearest the file's runtime, and none for a different cut", () => {
    const response = {
        found: true,
        results: [
            { skipType: "op", episodeLength: 1449, interval: { startTime: 198, endTime: 288 } },
            { skipType: "op", episodeLength: 1463, interval: { startTime: 208, endTime: 298 } },
            { skipType: "ed", episodeLength: 1464, interval: { startTime: 1358, endTime: 1448 } }
        ]
    };
    expect(parseAniSkipInterval(response, "op", 1443)).toEqual({ start: 198, end: 288 });
    expect(parseAniSkipInterval(response, "op", 1470)).toEqual({ start: 208, end: 298 });
    // The one ending submission is 21 seconds off the 1443s file, which AniSkip's own filter
    // rejected; it is well inside a minute and now counts.
    expect(parseAniSkipInterval(response, "ed", 1443)).toEqual({ start: 1358, end: 1448 });
    // Two minutes off is another edit of the episode altogether.
    expect(parseAniSkipInterval(response, "op", 1600)).toBeNull();
    // Without a runtime to compare against, the first valid submission stands, as before.
    expect(parseAniSkipInterval(response, "op")).toEqual({ start: 198, end: 288 });
});

test("reads TheIntroDB segments, whose open ends mean the edges of the file", () => {
    // captured from api.theintrodb.org for Naruto S02E43, plus a recap marked as absent
    expect(parseTheIntroDbSegments({
        intro: [{ start_ms: null, end_ms: 101802 }],
        recap: [{ start_ms: 0, end_ms: 0 }],
        credits: [{ start_ms: 1287000, end_ms: null }]
    }, 1390)).toEqual({ intro: { start: 0, end: 101.802 }, recap: null, credits: { start: 1287, end: 1390 } });
    // Without a duration the end of the file is unknown, not a guess.
    expect(parseTheIntroDbSegments({ credits: [{ start_ms: 1287000, end_ms: null }] }, 0).credits).toBeNull();
    for (const bad of [null, "", { intro: {} }, { intro: [null, { start_ms: "1", end_ms: 5 }, { start_ms: 9, end_ms: 3 }] }]) {
        expect(parseTheIntroDbSegments(bad, 1390)).toEqual({ intro: null, recap: null, credits: null });
    }
});

test("takes the closing credits when TheIntroDB lists several", () => {
    // captured for Naruto S04E13, whose first entry is the opening under the wrong name
    expect(parseTheIntroDbSegments({
        credits: [{ start_ms: 0, end_ms: 89465 }, { start_ms: 1284000, end_ms: null }]
    }, 1414).credits).toEqual({ start: 1284, end: 1414 });
});

test("ignores TheIntroDB timings taken from a different edit", () => {
    const timed = (group_duration_ms: number) => ({ group_duration_ms, intro: [{ start_ms: 1000, end_ms: 90000 }] });
    expect(parseTheIntroDbSegments(timed(1430_000), 1390).intro).toEqual({ start: 1, end: 90 });
    expect(parseTheIntroDbSegments(timed(1600_000), 1390).intro).toBeNull();
});

test("addresses TheIntroDB by IMDb id, then by TVDB id", () => {
    const at = { season: 2, episode: 5 };
    const media = { imdbId: "tt0409591", tvdbId: "78857" };
    expect(buildTheIntroDbQueries(media, at, [at])).toEqual([
        "imdb_id=tt0409591&season=2&episode=5", "tvdb_id=78857&season=2&episode=5"
    ]);
    expect(buildTheIntroDbQueries({ imdbId: "tt0409591" }, at, [at])).toEqual(["imdb_id=tt0409591&season=2&episode=5"]);
    expect(buildTheIntroDbQueries({ imdbId: "", tvdbId: "78857" }, at, [at])).toEqual([]);
    expect(buildTheIntroDbQueries(media, { season: 0, episode: 1 }, [])).toEqual([]);
});

test("Thousand-Year Blood War is one late season of Bleach, never that series' own season one", () => {
    const episodes = [13, 13, 14, 10].flatMap((count, index) =>
        Array.from({ length: count }, (_, episode) => ({ season: index + 1, episode: episode + 1 })));
    const media = { imdbId: "tt14986406", tvdbId: "74796" };
    expect(buildTheIntroDbQueries(media, { season: 1, episode: 5 }, episodes))
        .toEqual(["tvdb_id=74796&season=17&episode=5"]);
    expect(buildTheIntroDbQueries(media, { season: 3, episode: 6 }, episodes))
        .toEqual(["tvdb_id=74796&season=17&episode=32"]);
});

const NOTHING = { intro: null, recap: null, credits: null };
const only = (type: "intro" | "recap" | "credits", start: number, end: number) =>
    ({ ...NOTHING, [type]: { start, end } });

test("the more trusted source keeps an interval whichever answered first", () => {
    const interval = (start: number) => ({ start, end: start + 10 });
    expect(mergeSegments({ intro: null, recap: null, credits: interval(1) }, [
        { intro: interval(20), recap: null, credits: interval(20) },
        { intro: interval(300), recap: interval(300), credits: interval(300) }
    ])).toEqual({ intro: interval(20), recap: interval(300), credits: interval(1) });
});

test("databases that agree outvote one timed against another cut", () => {
    // Attack on Titan S1E6: Next Episode came up in the ending song and threw away the last scene.
    const merged = mergeSegments(NOTHING, [
        only("credits", 1357.6, 1447.6), only("credits", 1342, 1432), only("credits", 1341.8, 1432.1)
    ]);
    expect(merged.credits).toEqual({ start: 1341.8, end: 1432.1 });
    expect(getOverlayAction(1360, merged, true, 1448.1)).toBe("credits");
});

test("TheIntroDB's edges are used where it agrees, since they are the closer ones", () => {
    // Better Call Saul S3E3: the intro ends at 119.7 by its music, and 124 skipped into the story.
    expect(mergeSegments(NOTHING, [
        NOTHING, only("intro", 109, 124), only("intro", 106.5, 120.4)
    ]).intro).toEqual({ start: 106.5, end: 120.4 });
    // Succession S2E3: a minute apart is another cut, and trust decides as before.
    expect(mergeSegments(NOTHING, [
        NOTHING, only("intro", 195, 287), only("intro", 134.1, 223.1)
    ]).intro).toEqual({ start: 195, end: 287 });
    // Two others agreeing without it still beat it.
    expect(mergeSegments(NOTHING, [
        only("intro", 60, 150), only("intro", 61, 151), only("intro", 0, 90)
    ]).intro).toEqual({ start: 60, end: 150 });
    // Same start, very different end: not the same intro.
    expect(mergeSegments(NOTHING, [
        NOTHING, only("intro", 0, 114), only("intro", 0, 20)
    ]).intro).toEqual({ start: 0, end: 114 });
});

test("credits that one database ends early still close the episode", () => {
    // Stranger Things S2E4: the dubbing cast rolls to the end, but IntroDB stops 54s before it.
    const merged = mergeSegments(NOTHING, [
        NOTHING, only("credits", 2582.8, 2705.3), only("credits", 2594.5, 2759.5)
    ]);
    expect(merged.credits).toEqual({ start: 2594.5, end: 2759.5 });
    expect(getOverlayAction(2600, merged, true, 2759.5)).toBe("next");
});

test("Skip Intro is offered just before the marked start, since markers run a few seconds late", () => {
    const segments = { intro: { start: 50, end: 138 }, recap: null, credits: null };
    expect(getOverlayAction(46.9, segments, true, 1420)).toBeNull();
    expect(getOverlayAction(47, segments, true, 1420)).toBe("intro");
    expect(getOverlayAction(137.9, segments, true, 1420)).toBe("intro");
    expect(getOverlayAction(138, segments, true, 1420)).toBeNull();
    // A recap running up to the intro is still the one to skip.
    expect(getOverlayAction(48, { ...segments, recap: { start: 10, end: 50 } }, true, 1420)).toBe("recap");
});
