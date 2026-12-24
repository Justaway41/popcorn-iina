(() => {
  // src/shared/messages.ts
  var MESSAGE_NAMES = {
    PlayItem: "playItem",
    RequestConfiguration: "requestConfiguration",
    Configuration: "configuration",
    SetMediaType: "setMediaType",
    SetEpisodeOrder: "setEpisodeOrder",
    HistoryUpdated: "historyUpdated",
    RemoveHistoryEntry: "removeHistoryEntry",
    ShowNextEpisode: "showNextEpisode",
    SearchFocusChanged: "searchFocusChanged",
    PasteSearchText: "pasteSearchText",
    NowPlaying: "nowPlaying"
  };

  // src/shared/addons.ts
  function canonicalizeManifestUrl(value) {
    const trimmed = value.trim();
    const normalized = trimmed.replace(/^stremio:\/\//i, "https://");
    const parts = parseUrl(normalized);
    const basePath = parts.path.replace(/\/manifest\.json\/?$/i, "").replace(/\/+$/, "");
    return `${parts.scheme}://${parts.authority}${basePath}/manifest.json${parts.query}`;
  }
  function getAddonHostname(manifestUrl) {
    const authority = parseUrl(canonicalizeManifestUrl(manifestUrl)).authority.split("@").pop() || "";
    if (authority.startsWith("["))
      return authority.slice(0, authority.indexOf("]") + 1);
    return authority.replace(/:\d+$/, "");
  }
  function parseAddons(value, legacyUrl) {
    let stored = value;
    try {
      if (typeof stored === "string")
        stored = JSON.parse(stored);
    } catch {
      stored = [];
    }
    const seen = new Set;
    const addons = Array.isArray(stored) ? stored.flatMap((entry) => {
      const item = getRecord(entry);
      const name = typeof item?.name === "string" ? item.name.trim() : "";
      if (!name || typeof item?.manifestUrl !== "string" || typeof item.enabled !== "boolean")
        return [];
      try {
        const manifestUrl = canonicalizeManifestUrl(item.manifestUrl);
        if (seen.has(manifestUrl))
          return [];
        seen.add(manifestUrl);
        return [{ name, manifestUrl, enabled: item.enabled }];
      } catch {
        return [];
      }
    }) : [];
    if (addons.length > 0 || typeof legacyUrl !== "string" || !legacyUrl.trim())
      return addons;
    try {
      const manifestUrl = canonicalizeManifestUrl(legacyUrl);
      return [{ name: getAddonHostname(manifestUrl), manifestUrl, enabled: true }];
    } catch {
      return [];
    }
  }
  function parseAddonManifest(value) {
    const manifest = getRecord(value);
    const name = typeof manifest?.name === "string" ? manifest.name.trim() : "";
    if (!name)
      throw new Error("Manifest is missing a name.");
    const supported = new Set(["catalog", "meta", "stream", "subtitles"]);
    const resources = [...new Set((Array.isArray(manifest?.resources) ? manifest.resources : []).map((resource) => typeof resource === "string" ? resource : getString(getRecord(resource)?.name)).filter((resource) => supported.has(resource)))];
    if (resources.length === 0)
      throw new Error("Manifest does not provide a supported resource.");
    const strings = (input) => Array.isArray(input) ? input.filter((entry) => typeof entry === "string" && Boolean(entry)) : [];
    const subtitleScopes = (Array.isArray(manifest?.resources) ? manifest.resources : []).flatMap((resource) => {
      const detail = getRecord(resource);
      if (resource !== "subtitles" && detail?.name !== "subtitles")
        return [];
      return [{
        types: strings(detail?.types ?? manifest?.types),
        idPrefixes: strings(detail?.idPrefixes ?? manifest?.idPrefixes)
      }];
    });
    return {
      name,
      resources,
      ...subtitleScopes.length ? { subtitleScopes } : {},
      types: strings(manifest?.types),
      catalogs: Array.isArray(manifest?.catalogs) ? manifest.catalogs.flatMap(parseCatalog) : []
    };
  }
  async function loadAddonStreams(addons, load, options = {}) {
    const { timeoutMs, onProgress } = options;
    const answers = addons.map(() => null);
    let failedAddons = 0;
    let successfulAddons = 0;
    let pending = addons.length;
    const collect = () => {
      const seen = new Set;
      const streams = [];
      answers.forEach((answer, index) => {
        answer?.forEach((stream) => {
          if (seen.has(stream.url))
            return;
          seen.add(stream.url);
          streams.push({ ...stream, addonName: addons[index].name });
        });
      });
      return { streams, failedAddons, successfulAddons };
    };
    await Promise.all(addons.map(async (addon, index) => {
      try {
        const answer = await withinTimeout(load(addon), timeoutMs);
        if (answer !== null) {
          answers[index] = answer;
          successfulAddons += 1;
        }
      } catch {
        failedAddons += 1;
      }
      pending -= 1;
      if (pending > 0)
        onProgress?.(collect());
    }));
    return collect();
  }
  async function loadEnabledAddonStreams(addons, loadManifest, loadStreams, options = {}) {
    const manifestTimeoutMs = options.manifestTimeoutMs ?? options.timeoutMs;
    return loadAddonStreams(addons.filter((addon) => addon.enabled), async (addon) => {
      const manifest = await withinTimeout(loadManifest(addon), manifestTimeoutMs);
      return manifest.resources.includes("stream") ? await loadStreams(addon) : null;
    }, options);
  }
  function withinTimeout(promise, timeoutMs) {
    if (!timeoutMs || timeoutMs <= 0)
      return promise;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Addon did not answer within ${timeoutMs} ms.`)), timeoutMs);
      promise.then((value) => {
        clearTimeout(timer);
        resolve(value);
      }, (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }
  function getRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  }
  function getString(value) {
    return typeof value === "string" ? value.trim() : "";
  }
  function parseCatalog(value) {
    const item = getRecord(value);
    const id = getString(item?.id);
    const type = getString(item?.type);
    if (!id || !type)
      return [];
    return [{
      id,
      type,
      ...getString(item?.name) ? { name: getString(item?.name) } : {},
      extra: Array.isArray(item?.extra) ? item.extra.flatMap((value2) => {
        const extra = getRecord(value2);
        const name = getString(extra?.name);
        return name ? [{ name, ...extra?.isRequired === true ? { isRequired: true } : {} }] : [];
      }) : []
    }];
  }
  function parseUrl(value) {
    const match = value.match(/^(https?):\/\/([^/?#]+)(\/[^?#]*)?(\?[^#]*)?(?:#.*)?$/i);
    if (!match || /\s/.test(match[2])) {
      throw new Error("Addon URL must start with http://, https://, or stremio://");
    }
    return {
      scheme: match[1].toLowerCase(),
      authority: match[2],
      path: match[3] || "",
      query: match[4] || ""
    };
  }

  // src/shared/history.ts
  var MAX_HISTORY_ITEMS = 100;
  function parseWatchHistory(value) {
    try {
      const items = typeof value === "string" ? JSON.parse(value) : value;
      if (!Array.isArray(items))
        return [];
      return items.flatMap(parseEntry).slice(0, MAX_HISTORY_ITEMS);
    } catch {
      return [];
    }
  }
  function parseEpisodeWatchState(value, legacyHistory = []) {
    let stored = value;
    try {
      stored = typeof value === "string" ? JSON.parse(value) : value;
    } catch {
      stored = null;
    }
    const item = getRecord2(stored);
    const state = {
      local: parseWatchedShows(item?.local),
      simkl: parseWatchedShows(item?.simkl),
      simklCours: parseWatchedCours(item?.simklCours)
    };
    for (const entry of legacyHistory) {
      if (!entry.watched || !entry.episode)
        continue;
      addWatchedEpisode(state.local, historyTitleId(entry), episodeCoordinate(entry.episode));
    }
    return state;
  }
  function episodeCoordinate(episode) {
    return `${episode.season}:${episode.episode}`;
  }
  function markEpisodeWatched(state, context) {
    if (!context.episode)
      return state;
    const next = parseEpisodeWatchState(state);
    addWatchedEpisode(next.local, mediaTitleId(context.media), episodeCoordinate(context.episode));
    return next;
  }
  function applySimklWatchedPatches(state, patches) {
    const next = parseEpisodeWatchState(state);
    for (const patch of parseWatchedShows(patches)) {
      next.simkl = next.simkl.filter((show) => show.id !== patch.id);
      if (patch.episodes.length > 0)
        next.simkl.push(patch);
    }
    return next;
  }
  function addSimklWatchedEpisodes(state, patches) {
    const next = parseEpisodeWatchState(state);
    for (const patch of parseWatchedShows(patches)) {
      for (const episode of patch.episodes)
        addWatchedEpisode(next.simkl, patch.id, episode);
    }
    return next;
  }
  function pendingSimklUploads(state) {
    const next = parseEpisodeWatchState(state);
    return next.local.flatMap((show) => {
      const known = next.simkl.find((item) => item.id === show.id)?.episodes ?? [];
      const episodes = show.episodes.filter((episode) => !known.includes(episode));
      return episodes.length > 0 ? [{ id: show.id, episodes }] : [];
    });
  }
  function clearSimklWatched(state) {
    return { ...parseEpisodeWatchState(state), simkl: [], simklCours: [] };
  }
  function mergeSimklCours(state, cours) {
    const next = parseEpisodeWatchState(state);
    for (const cour of parseWatchedCours(cours)) {
      const existing = next.simklCours.find((item) => item.malId === cour.malId);
      next.simklCours = next.simklCours.filter((item) => item.malId !== cour.malId);
      next.simklCours.push({
        ...cour,
        episodes: cour.episodes.length > 0 ? cour.episodes : existing?.episodes ?? []
      });
    }
    return next;
  }
  function parseWatchedCours(value) {
    if (!Array.isArray(value))
      return [];
    return value.flatMap((item) => {
      const record = getRecord2(item);
      const malId = readString(record?.malId);
      if (!malId)
        return [];
      const episodes = Array.isArray(record?.episodes) ? [...new Set(record.episodes.filter(isCourEpisode))] : [];
      const paused = getRecord2(record?.paused);
      const pausedEpisode = paused ? paused.episode : null;
      const progress = typeof paused?.progress === "number" ? paused.progress : null;
      const cour = {
        malId,
        imdbId: readString(record?.imdbId),
        name: readString(record?.name),
        year: readString(record?.year),
        ownership: readOwnership(record),
        simklId: readString(record?.simklId),
        episodes,
        lastWatchedAt: readString(record?.lastWatchedAt)
      };
      if (isCourEpisode(pausedEpisode) && progress !== null && Number.isFinite(progress)) {
        cour.paused = {
          episode: pausedEpisode,
          at: readString(paused?.at),
          progress: Math.max(0, Math.min(100, progress))
        };
      }
      return episodes.length > 0 || cour.paused ? [cour] : [];
    });
  }
  function readOwnership(record) {
    const stored = record?.ownership;
    if (stored === "owner" || stored === "other" || stored === "unknown")
      return stored;
    return record?.ownsImdb === false ? "other" : "unknown";
  }
  function isCourEpisode(value) {
    return typeof value === "number" && Number.isInteger(value) && value > 0;
  }
  function readString(value) {
    return typeof value === "string" ? value : "";
  }
  function applyWatchedMarks(entries, state) {
    return entries.map((entry) => {
      if (entry.watched || !entry.episode)
        return entry;
      return isEpisodeWatched(state, entry.media, entry.episode) ? { ...entry, watched: true, progress: 100 } : entry;
    });
  }
  function isEpisodeWatched(state, media, episode, legacyHistory = []) {
    const titleId = mediaTitleId(media);
    const coordinate = episodeCoordinate(episode);
    if ([...state.local, ...state.simkl].some((show) => show.id === titleId && show.episodes.includes(coordinate)))
      return true;
    return legacyHistory.some((entry) => entry.watched && entry.episode != null && historyTitleId(entry) === titleId && episodeCoordinate(entry.episode) === coordinate);
  }
  function recordPlayback(entries, context, percent, playedAt) {
    if (!Number.isFinite(percent) || percent < 5)
      return entries;
    const id = historyContextId(context);
    const existing = entries.find((entry2) => entry2.id === id);
    const progress = Math.max(0, Math.min(100, percent));
    const entry = {
      id,
      media: context.media,
      ...context.episode ? { episode: context.episode } : {},
      lastPlayedAt: playedAt,
      watched: Boolean(existing?.watched || progress >= 90),
      progress
    };
    const titleId = mediaTitleId(context.media);
    return [entry, ...entries.filter((item) => item.id !== id && (entry.watched || item.watched || historyTitleId(item) !== titleId))].slice(0, MAX_HISTORY_ITEMS);
  }
  function removeHistoryEntry(entries, id) {
    const target = entries.find((entry) => entry.id === id);
    if (!id || !target)
      return entries;
    return entries.filter((entry) => historyTitleId(entry) !== historyTitleId(target));
  }
  function historyTitleId(entry) {
    return mediaTitleId(entry.media);
  }
  function getHistoryEntry(entries, context) {
    const id = historyContextId(context);
    return entries.find((entry) => entry.id === id) || null;
  }
  function getResumePercent(progress, watched) {
    return !watched && progress !== null && progress >= 5 && progress < 90 ? progress : null;
  }
  function parseEntry(value) {
    const item = getRecord2(value);
    const media = parseMedia(item?.media);
    const episode = item?.episode == null ? null : parseEpisode(item.episode);
    const id = getString2(item?.id);
    const lastPlayedAt = getString2(item?.lastPlayedAt);
    const watched = item?.watched;
    if (!item || !media || item.episode != null && !episode || !id || !lastPlayedAt || typeof watched !== "boolean") {
      return [];
    }
    if (id !== (episode?.id || media.imdbId || media.providerId || media.id))
      return [];
    return [{
      id,
      media,
      ...episode ? { episode } : {},
      lastPlayedAt,
      watched,
      progress: normalizeProgress(item.progress, watched)
    }];
  }
  function normalizeProgress(value, watched) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return watched ? 100 : null;
    }
    return Math.max(0, Math.min(100, value));
  }
  function parseWatchedShows(value) {
    if (!Array.isArray(value))
      return [];
    const shows = [];
    for (const valueShow of value) {
      const item = getRecord2(valueShow);
      const id = getString2(item?.id).trim();
      if (!id || !Array.isArray(item?.episodes))
        continue;
      const existing = shows.find((show2) => show2.id === id);
      const show = existing || { id, episodes: [] };
      if (!existing)
        shows.push(show);
      for (const coordinate of item.episodes) {
        if (typeof coordinate !== "string" || !isEpisodeCoordinate(coordinate))
          continue;
        if (!show.episodes.includes(coordinate))
          show.episodes.push(coordinate);
      }
      show.episodes.sort(compareEpisodeCoordinates);
    }
    return shows;
  }
  function addWatchedEpisode(shows, id, coordinate) {
    if (!id || !isEpisodeCoordinate(coordinate))
      return;
    let show = shows.find((item) => item.id === id);
    if (!show) {
      show = { id, episodes: [] };
      shows.push(show);
    }
    if (!show.episodes.includes(coordinate))
      show.episodes.push(coordinate);
    show.episodes.sort(compareEpisodeCoordinates);
  }
  function isEpisodeCoordinate(value) {
    const match = /^(\d+):(\d+)$/.exec(value);
    if (!match)
      return false;
    return match.slice(1).every((part) => Number.isSafeInteger(Number(part)));
  }
  function compareEpisodeCoordinates(first, second) {
    const [firstSeason, firstEpisode] = first.split(":").map(Number);
    const [secondSeason, secondEpisode] = second.split(":").map(Number);
    return firstSeason - secondSeason || firstEpisode - secondEpisode;
  }
  function mediaTitleId(media) {
    return media.imdbId || media.providerId || media.id;
  }
  function parseMedia(value) {
    const item = getRecord2(value);
    const type = item?.type === "movie" || item?.type === "series" ? item.type : null;
    const id = getString2(item?.id);
    const imdbId = getString2(item?.imdbId);
    const name = getString2(item?.name);
    if (!item || !type || !id || !(imdbId || getString2(item.providerId)) || !name)
      return null;
    return {
      id,
      imdbId,
      type,
      name,
      releaseInfo: getString2(item.releaseInfo),
      poster: getString2(item.poster),
      ...getString2(item.sourceManifestUrl) ? { sourceManifestUrl: getString2(item.sourceManifestUrl) } : {},
      ...getString2(item.providerId) ? { providerId: getString2(item.providerId) } : {},
      ...getString2(item.providerType) ? { providerType: getString2(item.providerType) } : {},
      ...getString2(item.malId) ? { malId: getString2(item.malId) } : {},
      ...getString2(item.tvdbId) ? { tvdbId: getString2(item.tvdbId) } : {}
    };
  }
  function historyContextId(context) {
    return context.episode?.id || context.media.imdbId || context.media.providerId || context.media.id;
  }
  function parseEpisode(value) {
    const item = getRecord2(value);
    const id = getString2(item?.id);
    const name = getString2(item?.name);
    const season = getNumber(item?.season);
    const episode = getNumber(item?.episode);
    if (!item || !id || !name || season === null || episode === null)
      return null;
    return {
      id,
      name,
      season,
      episode,
      aired: getString2(item.aired),
      description: getString2(item.description),
      thumbnail: getString2(item.thumbnail)
    };
  }
  function getRecord2(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  }
  function getString2(value) {
    return typeof value === "string" ? value : "";
  }
  function getNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  // src/shared/stremio.ts
  var CINEMETA_BASE_URL = "https://v3-cinemeta.strem.io";
  var CINEMETA_MANIFEST_URL = `${CINEMETA_BASE_URL}/manifest.json`;
  var OPEN_SUBTITLES_BASE_URL = "https://opensubtitles-v3.strem.io";
  var LANGUAGE_ALIASES = [
    ["English", ["english", "eng"]],
    ["Japanese", ["japanese", "jpn"]],
    ["Hindi", ["hindi", "hin"]],
    ["Korean", ["korean", "kor"]],
    ["Chinese", ["chinese", "chi", "zho"]],
    ["Spanish", ["spanish", "spa"]],
    ["French", ["french", "fre", "fra"]],
    ["German", ["german", "ger", "deu"]],
    ["Italian", ["italian", "ita"]],
    ["Portuguese", ["portuguese", "por", "pob"]],
    ["Russian", ["russian", "rus"]],
    ["Arabic", ["arabic", "ara"]],
    ["Tamil", ["tamil", "tam"]],
    ["Telugu", ["telugu", "tel"]]
  ];
  function buildCinemetaSeriesUrl(imdbId) {
    return `${CINEMETA_BASE_URL}/meta/series/${encodeURIComponent(imdbId)}.json`;
  }
  function buildOpenSubtitlesUrl(type, videoId) {
    return `${OPEN_SUBTITLES_BASE_URL}/subtitles/${type}/${encodeURIComponent(videoId)}.json`;
  }
  function buildStremioStreamUrl(manifestUrl, type, videoId) {
    return buildStremioResourceUrl(manifestUrl, "stream", type, videoId);
  }
  function buildStremioResourceUrl(manifestUrl, resource, type, id, extra = {}) {
    const canonical = canonicalizeManifestUrl(manifestUrl);
    const queryIndex = canonical.indexOf("?");
    const path = queryIndex === -1 ? canonical : canonical.slice(0, queryIndex);
    const query = queryIndex === -1 ? "" : canonical.slice(queryIndex);
    const extraPath = Object.entries(extra).map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
    return path.replace(/\/manifest\.json$/i, `/${resource}/${encodeURIComponent(type)}/${encodeURIComponent(id)}${extraPath.length ? `/${extraPath.join("/")}` : ""}.json`) + query;
  }
  function parseMediaTypePreference(value) {
    return value === "series" ? "series" : "movie";
  }
  function parseEpisodeOrder(value) {
    return value === "newest" ? "newest" : "oldest";
  }
  function parseSkipSegments(value) {
    return value !== false;
  }
  function cacheRank(cached) {
    return cached === true ? 0 : cached === null ? 1 : 2;
  }
  function parseMediaResponse(value, source = { manifestUrl: CINEMETA_MANIFEST_URL }) {
    const metas = getRecord3(value)?.metas;
    if (!Array.isArray(metas)) {
      return [];
    }
    return metas.flatMap((entry) => {
      const item = getRecord3(entry);
      const id = getString3(item?.id);
      const providerType = getString3(item?.type);
      const type = providerType === "movie" ? "movie" : providerType === "series" || providerType === "anime" ? "series" : null;
      const name = getString3(item?.name);
      if (!id || !type || !name) {
        return [];
      }
      const imdbId = firstImdbId(item?.imdb_id, id, getRecord3(item?.behaviorHints)?.defaultVideoId);
      const tvdbId = getStringOrNumber(item?.tvdb_id);
      return [{
        id,
        imdbId,
        type,
        name,
        releaseInfo: getString3(item?.releaseInfo) || getStringOrNumber(item?.year),
        poster: getString3(item?.poster),
        sourceManifestUrl: source.manifestUrl,
        providerId: id,
        providerType,
        malId: getStringOrNumber(item?.mal_id),
        .../^\d+$/.test(tvdbId) ? { tvdbId } : {}
      }];
    });
  }
  function parseMediaMetadata(value, source, preview) {
    const meta = getRecord3(getRecord3(value)?.meta);
    if (!meta)
      return { media: preview, episodes: [] };
    const parsed = parseMediaResponse({ metas: [meta] }, source)[0];
    const media = parsed ? {
      ...preview,
      ...parsed,
      name: parsed.name || preview.name,
      releaseInfo: parsed.releaseInfo || preview.releaseInfo,
      poster: parsed.poster || preview.poster,
      imdbId: parsed.imdbId || preview.imdbId,
      malId: parsed.malId || preview.malId || ""
    } : preview;
    return { media, episodes: parseSeriesEpisodes(value) };
  }
  function isImdbId(value) {
    return /^tt\d+$/i.test(value.trim());
  }
  function isCompatibleSubtitleId(value) {
    return /^tt\d+(?::\d+:\d+)?$/i.test(value.trim());
  }
  function parseSeriesEpisodes(value) {
    const videos = getRecord3(getRecord3(value)?.meta)?.videos;
    if (!Array.isArray(videos)) {
      return [];
    }
    return videos.flatMap((entry) => {
      const item = getRecord3(entry);
      const providerId = getString3(item?.id);
      const name = getString3(item?.name) || getString3(item?.title);
      const season = getNumber2(item?.season);
      const episode = getNumber2(item?.number);
      if (!providerId || !name || season === null || episode === null) {
        return [];
      }
      const imdbId = firstImdbId(item?.imdb_id);
      const imdbSeason = getNumber2(item?.imdbSeason);
      const imdbEpisode = getNumber2(item?.imdbEpisode);
      const id = imdbId && imdbSeason !== null && imdbEpisode !== null ? `${imdbId}:${imdbSeason}:${imdbEpisode}` : providerId;
      return [{
        id,
        name,
        season,
        episode,
        aired: getString3(item?.firstAired) || getString3(item?.released),
        description: getString3(item?.description) || getString3(item?.overview),
        thumbnail: getString3(item?.thumbnail)
      }];
    });
  }
  function parseReleaseShowTitle(description) {
    const line = (description.split(`
`)[0] || "").replace(/[^\x20-\x7E]+/g, " ");
    const marker = /\bS\d{1,2}(?:-\d{1,2})?\b|\bE\d{1,4}\b|\(\d{4}\)/i.exec(line);
    if (!marker || marker.index === 0)
      return "";
    return line.slice(0, marker.index).trim().replace(/\s+/g, " ");
  }
  function parseStreamSubtitles(value) {
    if (!Array.isArray(value))
      return [];
    return value.flatMap((entry) => {
      const item = getRecord3(entry);
      const url = getString3(item?.url);
      const lang = getString3(item?.lang);
      if (!lang || !isSubtitleUrl(url))
        return [];
      return [{
        url,
        lang,
        filename: getString3(item?.subtitleFileName) || getString3(item?.filename) || getString3(item?.name),
        movieReleaseName: getString3(item?.movieReleaseName) || getString3(item?.release),
        fps: (getPositiveNumber(item?.fpsMilli) || 0) / 1000 || getPositiveNumber(item?.fps) || 0,
        season: getNonNegativeInteger(item?.season) || 0,
        episode: getNonNegativeInteger(item?.episode) || 0
      }];
    });
  }
  function isSubtitleUrl(value) {
    return /^https?:\/\/[^\s/?#@\\]+(?:[/?#][^\s\\]*)?$/i.test(value);
  }
  function parsePlayableStreams(value) {
    const streams = getRecord3(value)?.streams;
    if (!Array.isArray(streams)) {
      return [];
    }
    return streams.flatMap((entry) => {
      const stream = getRecord3(entry);
      const url = getString3(stream?.url);
      if (!isHttpUrl(url)) {
        return [];
      }
      const name = getString3(stream?.name);
      const description = getString3(stream?.description);
      const providerTitle = getString3(stream?.title) || description || name || "Stream";
      const behaviorHints = getRecord3(stream?.behaviorHints);
      const streamData = getRecord3(stream?.streamData);
      const service = getRecord3(streamData?.service);
      const torrent = getRecord3(streamData?.torrent);
      const filename = getString3(behaviorHints?.filename) || getString3(streamData?.filename);
      const rawTitle = filename || providerTitle;
      const subtitleTracks = parseStreamSubtitles(stream?.subtitles);
      const metadata = [name, providerTitle, description, filename].join(" ");
      const structuredCached = getBoolean(service?.cached) ?? getBoolean(streamData?.cached);
      const structuredSeeders = getNonNegativeInteger(torrent?.seeders) ?? getNonNegativeInteger(streamData?.seeders);
      const structuredSize = formatByteSize(getPositiveNumber(behaviorHints?.videoSize) ?? getPositiveNumber(streamData?.size));
      return [{
        title: cleanStreamTitle(rawTitle),
        rawTitle,
        url,
        resolution: parseResolution(filename || metadata, metadata),
        source: (filename.match(SOURCE_PATTERN) || metadata.match(SOURCE_PATTERN))?.[0] || "",
        size: structuredSize || metadata.match(/(?:💾\s*)?([\d.]+\s*[KMGT]B)\b/i)?.[1] || "",
        audioLanguages: parseAudioLanguages(metadata),
        subtitleLanguages: parseSubtitleLanguages(stream?.subtitles),
        ...subtitleTracks.length ? { subtitleTracks } : {},
        cached: structuredCached ?? parseCacheStatus(metadata),
        seeders: structuredSeeders ?? parseSeeders(metadata),
        showTitle: parseReleaseShowTitle(description)
      }];
    });
  }
  function isEpisodeAvailable(episode, now = new Date) {
    const aired = Date.parse(episode.aired);
    return !Number.isFinite(aired) || aired <= now.getTime();
  }
  function serialEpisodes(episodes, current) {
    const specials = current?.season === 0;
    const scoped = episodes.filter((episode) => episode.season === 0 === specials);
    return scoped.length > 0 ? scoped : episodes;
  }
  function uniqueEpisodes(episodes) {
    const sorted = [...episodes].sort((a, b) => {
      if (a.season !== b.season)
        return a.season - b.season;
      if (a.episode !== b.episode)
        return a.episode - b.episode;
      return a.id.localeCompare(b.id);
    });
    return sorted.filter((episode, index) => {
      const previous = sorted[index - 1];
      return !previous || previous.season !== episode.season || previous.episode !== episode.episode;
    });
  }
  function findNextEpisode(episodes, current, now = new Date) {
    const ordered = uniqueEpisodes(serialEpisodes(episodes, current));
    const index = ordered.findIndex((episode) => episode.id === current.id || episode.season === current.season && episode.episode === current.episode);
    const next = index !== -1 ? ordered[index + 1] : ordered.find((episode) => episode.season > current.season || episode.season === current.season && episode.episode > current.episode);
    return next && isEpisodeAvailable(next, now) ? next : null;
  }
  function isHttpUrl(value) {
    return /^https?:\/\/[^/]+/i.test(value.trim());
  }
  function cleanStreamTitle(value) {
    const firstLine = value.split(/\r?\n/).find((line) => line.trim())?.trim() || value.trim();
    const cleaned = firstLine.replace(/\.(?:mkv|mp4|avi|mov|m4v|ts|m2ts|webm|iso)$/i, "").replace(/【[^】]*】/g, " ").replace(/\[[^\]]*(?:www\s*\.|\.com|\.net|\.org|\.tv|[一-鿿])[^\]]*\]/gi, " ").replace(/\b(?:www\s*\.\s*)?[a-z0-9-]+\s*\.\s*(?:com|net|org|tv|me)\b/gi, " ").replace(/\p{Extended_Pictographic}|[\uFE0F\u200D]/gu, " ").replace(/[._]+/g, " ").replace(/\bH\s*26([45])\b/gi, "H.26$1").replace(/\bS(\d{1,2})\s+E(\d{1,3})\b/gi, "S$1E$2").replace(/\bWEB\s+DL\b/gi, "WEB-DL").replace(/\b(?:4K|(?:2160|1440|1080|720|576|480|360|240)p)\b/gi, " ").replace(/\b\d+(?:\.\d+)?\s*[KMGT]B\b/gi, " ").replace(/[|•]+/g, " ").replace(/\s+/g, " ").trim().replace(/\s+(?=(?:S\d{1,2}E\d{1,3}|WEB(?:-?DL|Rip)|BluRay|REMUX|HDR(?:10\+?)?|DV|DoVi|HEVC|AVC|AV1|x26[45]|H\.26[45])\b)/gi, " · ");
    return cleaned || firstLine || "Stream";
  }
  var RESOLUTION_PATTERN = /\b(4K|(?:2160|1440|1080|720|576|480|360|240)p)\b/i;
  var SOURCE_PATTERN = /\b(WEB-?DL|WEBRip|BluRay|BRRip|HDRip|REMUX)\b/i;
  var RESOLUTION_ALIASES = [
    [/\b(?:4K\s*)?UHD\b/i, "2160p"],
    [/\bQHD\b/i, "1440p"],
    [/\bFHD\b/i, "1080p"],
    [/\bHD\b/i, "720p"]
  ];
  function normalizeResolution(value) {
    if (!value)
      return "";
    return /^4k$/i.test(value) ? "2160p" : value.toLowerCase();
  }
  function parseResolution(primary, metadata) {
    const literal = normalizeResolution(primary.match(RESOLUTION_PATTERN)?.[0] || "");
    if (literal)
      return literal;
    return RESOLUTION_ALIASES.find(([pattern]) => pattern.test(metadata))?.[1] || "";
  }
  function parseCacheStatus(value) {
    if (/\b(?:uncached|not\s+ready|download(?:ing)?)\b/i.test(value))
      return false;
    if (/\b(?:cached|instant|ready)\b/i.test(value))
      return true;
    const cached = /⚡|\[[^\]\r\n]{1,20}\+\]/.test(value);
    const uncached = /⬇|⏳/.test(value);
    return cached === uncached ? null : cached;
  }
  function parseSeeders(value) {
    const match = value.match(/(?:\bseeders?\s*[:=]?\s*|[👤👥🌱⇄⇋]\s*)(\d+)\b/iu) ?? value.match(/\bS:\s*(\d+)\b/i);
    return match ? Number(match[1]) : null;
  }
  function formatByteSize(value) {
    if (value === null)
      return "";
    const units = ["B", "KB", "MB", "GB", "TB"];
    const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
    const amount = value / 1024 ** exponent;
    const precision = amount >= 10 || exponent === 0 ? 1 : 2;
    return `${Number(amount.toFixed(precision))} ${units[exponent]}`;
  }
  function parseAudioLanguages(value) {
    let audioMetadata = value.replace(/\be[\s._-]*subs?\b/gi, " ");
    LANGUAGE_ALIASES.forEach(([, aliases]) => {
      const language = `(?:${aliases.join("|")})`;
      audioMetadata = audioMetadata.replace(new RegExp(`\\b${language}\\b[\\s._-]*(?:subtitles?|subs?|cc)\\b`, "gi"), " ").replace(new RegExp(`\\b(?:subtitles?|subs?|cc)\\b[\\s:._-]*${language}\\b`, "gi"), " ");
    });
    const languages = LANGUAGE_ALIASES.flatMap(([name, aliases]) => new RegExp(`\\b(?:${aliases.join("|")})\\b`, "i").test(audioMetadata) ? [name] : []);
    if (languages.length > 1)
      return languages;
    const generic = /\bdual[\s._-]*audio\b/i.test(audioMetadata) ? "Dual Audio" : /\bmulti(?:[\s._-]*(?:audio|dub))?\b/i.test(audioMetadata) ? "Multi" : "";
    if (!generic)
      return languages;
    return languages.length === 0 ? [generic] : [...languages, "Other"];
  }
  function parseSubtitleLanguages(value) {
    if (!Array.isArray(value))
      return null;
    return [...new Set(value.flatMap((entry) => {
      const language = normalizeLanguage(getString3(getRecord3(entry)?.lang));
      return language ? [language] : [];
    }))];
  }
  function normalizeLanguage(value) {
    const normalized = value.trim().toLowerCase();
    if (!normalized)
      return "";
    const language = LANGUAGE_ALIASES.find(([, aliases]) => aliases.includes(normalized))?.[0];
    if (language)
      return language;
    return normalized.length <= 3 ? normalized.toUpperCase() : value.trim();
  }
  function getRecord3(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  }
  function getString3(value) {
    return typeof value === "string" ? value : "";
  }
  function getBoolean(value) {
    return typeof value === "boolean" ? value : null;
  }
  function getPositiveNumber(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  }
  function getNonNegativeInteger(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
  }
  function getStringOrNumber(value) {
    return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  }
  function firstImdbId(...values) {
    return values.map(getString3).find(isImdbId) || "";
  }
  function getNumber2(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  // src/shared/stream-choice.ts
  function titleKey(value) {
    return value.replace(/\([^)]*\)/g, " ").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }
  function showRank(streamTitle, wanted) {
    if (!wanted || !streamTitle)
      return 0;
    return titleKey(streamTitle) === titleKey(wanted) ? 0 : 1;
  }
  function releaseTokens(name) {
    return new Set(name.toLowerCase().replace(/\.[a-z0-9]{2,4}$/, "").replace(/\d+/g, " ").split(/[^a-z]+/).filter((token) => token.length > 1));
  }
  var SAME_RELEASE_OVERLAP = 0.6;
  function releaseRank(name, previous) {
    if (previous.size === 0)
      return 0;
    const tokens = releaseTokens(name);
    if (tokens.size === 0)
      return 1;
    let shared = 0;
    tokens.forEach((token) => {
      if (previous.has(token))
        shared += 1;
    });
    return shared / Math.max(tokens.size, previous.size) >= SAME_RELEASE_OVERLAP ? 0 : 1;
  }
  function pickNextEpisodeStream(streams, options = {}) {
    const target = qualityHeight(options.previousResolution || "");
    const preferredAudio = (options.preferredAudio || "").trim().toLowerCase();
    const preferredSubtitle = (options.preferredSubtitle || "").trim().toLowerCase();
    const previousRelease = releaseTokens(options.previousRelease || "");
    let bestStream = null;
    let bestRank = [];
    streams.forEach((stream, index) => {
      const height = qualityHeight(stream.resolution);
      const rank = [
        showRank(stream.showTitle || "", options.showTitle || ""),
        cacheRank(stream.cached),
        releaseRank(stream.rawTitle || "", previousRelease),
        languageRank(stream.audioLanguages, preferredAudio),
        languageRank(stream.subtitleLanguages, preferredSubtitle),
        height === null ? 1 : 0,
        target !== null && height === target ? 0 : 1,
        -(height ?? 0),
        index
      ];
      if (!bestStream || compareRanks(rank, bestRank) < 0) {
        bestStream = stream;
        bestRank = rank;
      }
    });
    return bestStream;
  }
  var UNNAMED_AUDIO_LABELS = ["dual audio", "multi", "other"];
  function languageRank(languages, preferred) {
    if (!preferred)
      return 0;
    if (!languages || languages.length === 0)
      return 1;
    const normalized = languages.map((language) => language.trim().toLowerCase());
    if (normalized.includes(preferred))
      return 0;
    return normalized.every((language) => UNNAMED_AUDIO_LABELS.includes(language)) ? 1 : 2;
  }
  function compareRanks(a, b) {
    for (let index = 0;index < a.length; index += 1) {
      if (a[index] !== b[index])
        return a[index] - b[index];
    }
    return 0;
  }
  function qualityHeight(quality) {
    if (/^4k$/i.test(quality))
      return 2160;
    const match = quality.match(/^(\d{3,4})p$/i);
    return match ? Number(match[1]) : null;
  }

  // src/shared/trakt.ts
  class TraktError extends Error {
    status;
    retryAt;
    constructor(status, retryAt = 0, message = `Trakt request failed with status ${status}.`) {
      super(message);
      this.status = status;
      this.retryAt = retryAt;
      this.name = "TraktError";
    }
  }
  var TRAKT_API = "https://api.trakt.tv";
  var MAX_HISTORY_ITEMS2 = 100;
  var TOKEN_REFRESH_WINDOW_MS = 60000;
  var DEFAULT_RETRY_MS = 60000;
  function apiHeaders(state) {
    return {
      Accept: "application/json",
      "Content-Type": "application/json",
      "trakt-api-key": state.clientId,
      "trakt-api-version": "2",
      ...state.tokens ? { Authorization: `Bearer ${state.tokens.accessToken}` } : {}
    };
  }
  function parseTraktState(value) {
    const item = getRecord4(parseJson(value));
    const tokens = getRecord4(item?.tokens);
    const accessToken = getString4(tokens?.accessToken);
    const refreshToken = getString4(tokens?.refreshToken);
    const expiresAt = getPositiveNumber2(tokens?.expiresAt);
    return {
      clientId: getString4(item?.clientId),
      clientSecret: getString4(item?.clientSecret),
      tokens: accessToken && refreshToken && expiresAt ? { accessToken, refreshToken, expiresAt } : null,
      reconnectRequired: item?.reconnectRequired === true,
      initialHistoryUploaded: item?.initialHistoryUploaded === true,
      lastSyncAt: getString4(item?.lastSyncAt),
      lastError: getString4(item?.lastError),
      retryAt: getNonNegativeNumber(item?.retryAt)
    };
  }
  function buildScrobblePayload(context, progress) {
    const value = Math.max(0, Math.min(100, progress));
    if (!context.episode) {
      return { movie: { ids: { imdb: context.media.imdbId } }, progress: value };
    }
    return {
      show: { ids: { imdb: context.media.imdbId } },
      episode: { season: context.episode.season, number: context.episode.episode },
      progress: value
    };
  }
  async function refreshTraktTokens(transport, state, now = Date.now()) {
    if (!state.tokens || state.tokens.expiresAt - now >= TOKEN_REFRESH_WINDOW_MS) {
      return state;
    }
    try {
      const data = await request(transport, state, "POST", "/oauth/token", {
        refresh_token: state.tokens.refreshToken,
        client_id: state.clientId,
        client_secret: state.clientSecret,
        redirect_uri: "urn:ietf:wg:oauth:2.0:oob",
        grant_type: "refresh_token"
      }, now);
      return {
        ...state,
        tokens: parseTokens(data),
        reconnectRequired: false,
        lastError: "",
        retryAt: 0
      };
    } catch (error) {
      if (isRefreshRejection(error))
        return reconnectState(state);
      throw error;
    }
  }
  async function scrobble(transport, state, action, context, progress, now = Date.now()) {
    if (!isImdbId(context.media.imdbId))
      return state;
    if (state.retryAt > now)
      return state;
    let current = state;
    try {
      current = await refreshTraktTokens(transport, current, now);
      if (!current.tokens) {
        return current.reconnectRequired ? current : { ...current, lastError: "Trakt is not connected." };
      }
      await request(transport, current, "POST", `/scrobble/${action}`, buildScrobblePayload(context, progress), now);
      return { ...current, lastError: "", retryAt: 0 };
    } catch (error) {
      if (isAuthenticationError(error))
        return reconnectState(current);
      return {
        ...current,
        lastError: error instanceof Error ? error.message : "Trakt request failed.",
        retryAt: error instanceof TraktError ? error.retryAt : 0
      };
    }
  }
  async function syncTraktHistory(transport, state, local, now = Date.now()) {
    if (state.retryAt > now)
      return { state, history: local };
    let current = state;
    try {
      current = await refreshTraktTokens(transport, state, now);
      if (!current.tokens) {
        return {
          state: current.reconnectRequired ? current : { ...current, lastError: "Trakt is not connected." },
          history: local
        };
      }
      const playback = await request(transport, current, "GET", "/sync/playback", null, now);
      const watched = await request(transport, current, "GET", "/sync/history?limit=100", null, now);
      const history = mergeWatchHistory(local, parseTraktHistory(playback, watched));
      if (!current.initialHistoryUploaded) {
        const remoteWatched = new Set(parseTraktHistory([], watched).map(historyKey));
        const pending = local.filter((entry) => entry.watched && isImdbId(entry.media.imdbId) && !remoteWatched.has(historyKey(entry)));
        if (pending.length > 0) {
          await request(transport, current, "POST", "/sync/history", historyUploadPayload(pending), now);
        }
      }
      return {
        state: {
          ...current,
          initialHistoryUploaded: true,
          lastSyncAt: new Date(now).toISOString(),
          lastError: "",
          retryAt: 0
        },
        history
      };
    } catch (error) {
      if (isAuthenticationError(error)) {
        return { state: reconnectState(current), history: local };
      }
      if (!(error instanceof TraktError) || error.status !== 429)
        throw error;
      return {
        state: { ...current, lastError: error.message, retryAt: error.retryAt },
        history: local
      };
    }
  }
  function isAuthenticationError(error) {
    return error instanceof TraktError && error.status === 401;
  }
  function isRefreshRejection(error) {
    return error instanceof TraktError && (error.status === 400 || error.status === 401);
  }
  function reconnectState(state) {
    return {
      ...state,
      tokens: null,
      reconnectRequired: true,
      lastError: "Trakt connection expired. Reconnect required.",
      retryAt: 0
    };
  }
  function parseTraktHistory(playback, watched) {
    const entries = [
      ...Array.isArray(playback) ? playback.flatMap((item) => parseRemote(item, false)) : [],
      ...Array.isArray(watched) ? watched.flatMap((item) => parseRemote(item, true)) : []
    ];
    return mergeWatchHistory([], entries);
  }
  function mergeWatchHistory(local, remote) {
    const entries = new Map;
    for (const entry of [...local, ...remote]) {
      const key = historyKey(entry);
      const existing = entries.get(key);
      entries.set(key, existing ? mergeEntry(existing, entry) : entry);
    }
    const unfinishedTitles = new Set;
    return [...entries.values()].sort((a, b) => timestamp(b.lastPlayedAt) - timestamp(a.lastPlayedAt)).filter((entry) => {
      if (entry.watched)
        return true;
      const id = historyTitleId(entry);
      if (unfinishedTitles.has(id))
        return false;
      unfinishedTitles.add(id);
      return true;
    }).slice(0, MAX_HISTORY_ITEMS2);
  }
  function parseRemote(value, watched) {
    const item = getRecord4(value);
    const playedAt = getString4(item?.[watched ? "watched_at" : "paused_at"]);
    if (!item || !playedAt)
      return [];
    const progress = watched ? 100 : clampProgress(item.progress);
    if (progress === null)
      return [];
    if (item.type === "movie") {
      const movie = getRecord4(item.movie);
      const imdbId2 = getString4(getRecord4(movie?.ids)?.imdb);
      const name = getString4(movie?.title);
      if (!imdbId2 || !name)
        return [];
      return [{
        id: imdbId2,
        media: remoteMedia(imdbId2, "movie", name, movie?.year),
        lastPlayedAt: playedAt,
        watched,
        progress
      }];
    }
    if (item.type !== "episode")
      return [];
    const show = getRecord4(item.show);
    const episode = getRecord4(item.episode);
    const imdbId = getString4(getRecord4(show?.ids)?.imdb);
    const showName = getString4(show?.title);
    const season = getFiniteNumber(episode?.season);
    const number = getFiniteNumber(episode?.number);
    if (!imdbId || !showName || season === null || number === null)
      return [];
    return [{
      id: `${imdbId}:${season}:${number}`,
      media: remoteMedia(imdbId, "series", showName, show?.year),
      episode: {
        id: `${imdbId}:${season}:${number}`,
        name: getString4(episode?.title) || `Episode ${season}x${number}`,
        season,
        episode: number,
        aired: getString4(episode?.first_aired),
        description: getString4(episode?.overview),
        thumbnail: ""
      },
      lastPlayedAt: playedAt,
      watched,
      progress
    }];
  }
  function mergeEntry(first, second) {
    const [older, newer] = timestamp(first.lastPlayedAt) > timestamp(second.lastPlayedAt) ? [second, first] : [first, second];
    return {
      ...newer,
      media: { ...newer.media, poster: older.media.poster || newer.media.poster },
      ...newer.episode || older.episode ? {
        episode: mergeEpisode(older.episode, newer.episode)
      } : {},
      watched: older.watched || newer.watched
    };
  }
  function mergeEpisode(older, newer) {
    if (!newer)
      return older;
    if (!older)
      return newer;
    return {
      ...newer,
      description: older.description || newer.description,
      thumbnail: older.thumbnail || newer.thumbnail
    };
  }
  async function request(transport, state, method, path, body, now) {
    const response = await transport(method, `${TRAKT_API}${path}`, body, apiHeaders(state));
    if (response.status >= 200 && response.status < 300)
      return response.data;
    throw responseError(response, now);
  }
  function responseError(response, now) {
    const retryAt = response.status === 429 ? now + (retryAfterMs(response.headers) ?? DEFAULT_RETRY_MS) : 0;
    return new TraktError(response.status, retryAt, response.status === 429 ? "Trakt rate limit exceeded." : `Trakt request failed with status ${response.status}.`);
  }
  function retryAfterMs(headers) {
    const value = Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
    const seconds = Number(value);
    return value !== undefined && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }
  function parseTokens(value) {
    const item = getRecord4(value);
    const accessToken = getString4(item?.access_token);
    const refreshToken = getString4(item?.refresh_token);
    const createdAt = getNonNegativeNumberOrNull(item?.created_at);
    const expiresIn = getPositiveNumber2(item?.expires_in);
    if (!accessToken || !refreshToken || createdAt === null || !expiresIn) {
      throw new Error("Invalid Trakt token response.");
    }
    return {
      accessToken,
      refreshToken,
      expiresAt: (createdAt + expiresIn) * 1000
    };
  }
  function historyUploadPayload(entries) {
    const episodes = entries.filter((entry) => entry.episode);
    return {
      movies: entries.flatMap((entry) => entry.episode ? [] : [{
        watched_at: entry.lastPlayedAt,
        ids: { imdb: entry.media.imdbId }
      }]),
      episodes: [],
      ...episodes.length > 0 ? {
        shows: episodes.map((entry) => ({
          ids: { imdb: entry.media.imdbId },
          seasons: [{
            number: entry.episode.season,
            episodes: [{
              number: entry.episode.episode,
              watched_at: entry.lastPlayedAt
            }]
          }]
        }))
      } : {}
    };
  }
  function remoteMedia(imdbId, type, name, year) {
    return {
      id: imdbId,
      imdbId,
      type,
      name,
      releaseInfo: typeof year === "number" || typeof year === "string" ? String(year) : "",
      poster: ""
    };
  }
  function timestamp(value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  function historyKey(entry) {
    return entry.episode ? `${historyTitleId(entry)}:${entry.episode.season}:${entry.episode.episode}` : historyTitleId(entry);
  }
  function parseJson(value) {
    if (typeof value !== "string")
      return value;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  function clampProgress(value) {
    const progress = getFiniteNumber(value);
    return progress === null ? null : Math.max(0, Math.min(100, progress));
  }
  function getRecord4(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  }
  function getString4(value) {
    return typeof value === "string" ? value : "";
  }
  function getFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  function getPositiveNumber2(value) {
    const number = getFiniteNumber(value);
    return number !== null && number > 0 ? number : null;
  }
  function getNonNegativeNumber(value) {
    const number = getFiniteNumber(value);
    return number !== null && number >= 0 ? number : 0;
  }
  function getNonNegativeNumberOrNull(value) {
    const number = getFiniteNumber(value);
    return number !== null && number >= 0 ? number : null;
  }
  // Info.json
  var Info_default = {
    name: "Popcorn for IINA",
    identifier: "xyz.brbc.popcorn",
    version: "2.10.1",
    ghRepo: "Justaway41/popcorn-iina",
    ghVersion: 34,
    description: "Discover media and play direct Stremio addon streams in IINA",
    author: {
      name: "Justaway41"
    },
    entry: "dist/main.js",
    globalEntry: "dist/global.js",
    sidebarTab: {
      name: "Popcorn"
    },
    preferencesPage: "ui/preferences.html",
    preferenceDefaults: {
      addonManifestUrl: "",
      addons: [],
      mediaType: "movie",
      episodeOrder: "oldest",
      preferredAudio: "",
      preferredSubtitle: "",
      watchHistory: [],
      episodeWatchState: { local: [], simkl: [], simklCours: [] },
      animeChains: {},
      popcornWindowOpen: false,
      trakt: {},
      skipSegments: true,
      simkl: {}
    },
    permissions: [
      "network-request",
      "show-osd",
      "show-alert",
      "video-overlay",
      "sidebar",
      "file-system"
    ],
    allowedDomains: [
      "*"
    ]
  };

  // src/shared/version.ts
  var CLIENT_VERSION = Info_default.version;
  // src/shared/constants.ts
  var DEBUG_LOGS = false;

  // src/plugin/constants.ts
  var SHOW_SIDEBAR_DELAY_MS = 300;
  var SPLASH_URL_MARKER = "assets/Popcorn";
  var PLAYBACK_TICK_INTERVAL_MS = 1000;
  var PROGRESS_SAVE_INTERVAL_MS = 30000;
  var HISTORY_SYNC_INTERVAL_MS = 300000;
  var HISTORY_SYNC_RETRY_MS = 30000;
  var SLEEP_CAFFEINATE_TIMEOUT_SEC = 30;
  var SLEEP_REFRESH_INTERVAL_SEC = 20;
  var PLUGINS_DIR = "~/Library/Application Support/com.colliderli.iina/plugins";
  var POPCORN_SPLASH_CANDIDATES = [
    `${PLUGINS_DIR}/xyz.brbc.popcorn.iinaplugin/assets/Popcorn.png`,
    `${PLUGINS_DIR}/xyz.brbc.popcorn.iinaplugin-dev/assets/Popcorn.png`,
    `${PLUGINS_DIR}/xyz.brbc.popcorn.iinaplugin/assets/Popcorn`,
    `${PLUGINS_DIR}/xyz.brbc.popcorn.iinaplugin-dev/assets/Popcorn`
  ];
  var POPCORN_PLAYER_LABEL = "popcorn";
  var POPCORN_WINDOW_OPEN = "popcornWindowOpen";

  // src/plugin/playback.ts
  function shouldOfferNextEpisode(isReplacingPlayback, reachedNaturalEof) {
    return !isReplacingPlayback && reachedNaturalEof;
  }
  function isCurrentRequest(expectedRevision, currentRevision) {
    return expectedRevision === currentRevision;
  }
  function shouldSaveProgress(nowMs, lastSavedAtMs, intervalMs) {
    return nowMs - lastSavedAtMs >= intervalMs;
  }
  function shouldSendWatchedStop(progress, stopSent) {
    return !stopSent && Number.isFinite(progress) && progress >= 90;
  }
  function isPrefetchFresh(prefetchedAtMs, nowMs, maxAgeMs) {
    return Number.isFinite(prefetchedAtMs) && nowMs - prefetchedAtMs >= 0 && nowMs - prefetchedAtMs < maxAgeMs;
  }
  var UNREAD_ENDING_SEC = 30;
  function isShortOfEnd(seconds, duration) {
    return seconds > 0 && Number.isFinite(duration) && duration - seconds > UNREAD_ENDING_SEC;
  }

  // src/shared/errors.ts
  function describeRejection(error) {
    if (error instanceof Error)
      return error.message;
    if (typeof error === "string")
      return error;
    const record = error && typeof error === "object" && !Array.isArray(error) ? error : null;
    if (!record)
      return String(error);
    const described = ["message", "error", "reason", "description", "localizedDescription"].map((key) => typeof record[key] === "string" ? record[key] : "").find((value) => value !== "");
    const status = finite(record.statusCode) ?? finite(record.status);
    const code = typeof record.code === "string" ? record.code : finite(record.code) ?? "";
    const parts = [
      described ?? "",
      status === null ? "" : `status ${status}`,
      code === "" ? "" : `code ${code}`
    ].filter((part) => part !== "");
    if (parts.length > 0)
      return parts.join(", ");
    try {
      const json = JSON.stringify(error);
      return json && json !== "{}" ? json.slice(0, 200) : "no reason given";
    } catch {
      return "no reason given";
    }
  }
  function finite(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  // src/plugin/utils.ts
  var { console } = iina;
  function getSplashUrl() {
    for (const candidate of POPCORN_SPLASH_CANDIDATES) {
      try {
        if (iina.file.exists(candidate))
          return candidate;
      } catch (error) {
        logDebug("Popcorn: Splash check failed:", error);
      }
    }
    return POPCORN_SPLASH_CANDIDATES[0];
  }
  function isHttpUrl2(value) {
    const normalized = value.trim().toLowerCase();
    return normalized.startsWith("https://") || normalized.startsWith("http://");
  }
  function sanitizeMediaTitle(title) {
    return String(title).replace(/[\n\r,=]/g, " ");
  }
  function formatError(error) {
    return describeRejection(error);
  }
  function logDebug(...args) {
    if (DEBUG_LOGS)
      console.log(...args);
  }

  // src/plugin/sleep.ts
  var CAFFEINATE_PATH = "/usr/bin/caffeinate";
  var ticksSinceSpawn = 0;
  var active = false;
  function spawnCaffeinate() {
    const { utils } = iina;
    try {
      utils.exec("/bin/sh", ["-c", `${CAFFEINATE_PATH} -d -t ${SLEEP_CAFFEINATE_TIMEOUT_SEC} >/dev/null 2>&1 &`]).then((result) => {
        if (result.status !== 0) {
          logDebug("Popcorn: caffeinate exited non-zero:", result.status, result.stderr);
        }
      }).catch((error) => {
        logDebug("Popcorn: caffeinate exec failed:", formatError(error));
      });
    } catch (error) {
      logDebug("Popcorn: caffeinate spawn failed:", formatError(error));
    }
  }
  function startKeepAwake() {
    active = true;
    ticksSinceSpawn = 0;
    spawnCaffeinate();
  }
  function keepAwakeTick(isPlaying) {
    if (!active || !isPlaying) {
      return;
    }
    ticksSinceSpawn += 1;
    if (ticksSinceSpawn >= SLEEP_REFRESH_INTERVAL_SEC) {
      ticksSinceSpawn = 0;
      spawnCaffeinate();
    }
  }
  function stopKeepAwake() {
    active = false;
    ticksSinceSpawn = 0;
  }

  // src/plugin/http.ts
  function safeJson(value) {
    if (typeof value !== "string")
      return value ?? null;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  function createJsonClient(http) {
    const read = (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`Request failed with HTTP ${response.statusCode}.`);
      }
      const data = safeJson(response.data ?? response.text);
      if (data === null)
        throw new Error("Response was not valid JSON.");
      return data;
    };
    return {
      async getJson(url) {
        return read(await http.get(url, {
          params: {},
          headers: { Accept: "application/json" },
          data: {}
        }));
      },
      async postJson(url, body) {
        return read(await http.post(url, {
          params: {},
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          data: body
        }));
      }
    };
  }
  var CURL_ARGS = [
    "-sLg",
    "-A",
    "libmpv",
    "-r",
    "0-0",
    "-o",
    "/dev/null",
    "--proto",
    "=http,https",
    "--proto-redir",
    "=http,https",
    "--connect-timeout",
    "4",
    "--max-time",
    "10",
    "--retry",
    "3",
    "--retry-delay",
    "1",
    "--retry-max-time",
    "12",
    "--retry-connrefused",
    "-w",
    "%{http_code} %{num_redirects} %{url_effective}"
  ];
  function followRedirects(utils, url, found) {
    try {
      utils.exec("/usr/bin/curl", [...CURL_ARGS, url]).then(({ status, stdout }) => {
        const address = status === 0 ? /^206 [1-9]\d* (https?:\/\/\S+)\s*$/i.exec(String(stdout ?? ""))?.[1] : null;
        found(address ?? url);
      }, () => found(url));
    } catch {
      found(url);
    }
  }

  // src/plugin/intro.ts
  var NEXT_EPISODE_TAIL_SEC = 60;
  var MIN_TAIL_DURATION_SEC = 300;
  var POST_CREDITS_MIN_SEC = 10;
  var INTRO_LEAD_SEC = 3;
  var CREDITS_OVERRUN_TOLERANCE_SEC = 60;
  var INTRO_CHAPTERS = [
    /^(?:opening|abertura|title\s+(?:credits|sequence))\b|^(?:nc)?op\s*\d*$/i,
    /^intro\b/i
  ];
  var CREDITS_CHAPTER = /^(?:ending|credits|outro|end\s*credits|encerramento)\b|^(?:nc)?ed\s*\d*$/i;
  var RECAP_CHAPTER = /^recap\b/i;
  function findChapterIntro(chapters) {
    const sorted = sortChapters(chapters);
    const names = INTRO_CHAPTERS.find((pattern) => sorted.some((chapter) => pattern.test(chapter.title.trim())));
    return names ? chapterInterval(sorted, sorted.findIndex((chapter) => names.test(chapter.title.trim()))) : null;
  }
  function findChapterRecap(chapters) {
    const sorted = sortChapters(chapters);
    return chapterInterval(sorted, sorted.findIndex((chapter) => RECAP_CHAPTER.test(chapter.title.trim())));
  }
  function findChapterCredits(chapters, duration) {
    const known = Number.isFinite(duration) && duration > 0;
    const sorted = sortChapters(chapters);
    const isCredits = (chapter) => Boolean(chapter && CREDITS_CHAPTER.test(chapter.title.trim()));
    const last = sorted.map(isCredits).lastIndexOf(true);
    let first = last;
    while (isCredits(sorted[first - 1]))
      first -= 1;
    if (last === -1)
      return null;
    const interval = chapterInterval(sorted, last, known ? duration : null);
    return interval && { start: sorted[first].start, end: interval.end };
  }
  function sortChapters(chapters) {
    return chapters.filter((chapter) => Number.isFinite(chapter.start)).sort((a, b) => a.start - b.start);
  }
  function chapterInterval(sorted, index, fallbackEnd = null) {
    if (index === -1)
      return null;
    const { start } = sorted[index];
    const end = sorted.slice(index + 1).find((chapter) => chapter.start > start)?.start ?? fallbackEnd;
    return end !== null && end > start ? { start, end } : null;
  }
  function parseKitsuMalId(value) {
    const data = record(value)?.data;
    if (!Array.isArray(data))
      return "";
    for (const entry of data) {
      const attributes = record(record(entry)?.attributes);
      if (attributes?.externalSite === "myanimelist/anime") {
        const id = stringValue(attributes.externalId);
        if (/^\d+$/.test(id))
          return id;
      }
    }
    return "";
  }
  var ANIME_SERIES_FORMATS = new Set(["TV", "TV_SHORT", "ONA"]);
  var SEASON_SNAP_TOLERANCE = 2;
  var RELEASE_LENGTH_TOLERANCE_SEC = 60;
  function normalizeTitle(value) {
    return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }
  function parseAnimeEntry(node) {
    if (!node || !ANIME_SERIES_FORMATS.has(stringValue(node.format)))
      return null;
    const anilistId = node.id;
    const malId = node.idMal;
    if (typeof anilistId !== "number" || !Number.isInteger(anilistId) || anilistId <= 0)
      return null;
    if (typeof malId !== "number" || !Number.isInteger(malId) || malId <= 0)
      return null;
    const episodes = numberValue(node.episodes);
    return { anilistId, malId: String(malId), episodes: episodes !== null && episodes > 0 ? episodes : null };
  }
  function startOrder(node) {
    const date = record(node?.startDate);
    return (numberValue(date?.year) ?? 9999) * 12 + (numberValue(date?.month) ?? 0);
  }
  function parseAniListRoot(value, name) {
    const wanted = normalizeTitle(name);
    const media = record(record(record(value)?.data)?.Page)?.media;
    if (!wanted || !Array.isArray(media))
      return null;
    let best = null;
    for (const item of media) {
      const node = record(item);
      const entry = parseAnimeEntry(node);
      if (!node || !entry)
        continue;
      const title = record(node.title);
      const synonyms = Array.isArray(node.synonyms) ? node.synonyms : [];
      const names = [title?.english, title?.romaji, ...synonyms].map((candidate) => normalizeTitle(stringValue(candidate))).filter(Boolean);
      const exact = names.includes(wanted);
      const leading = exact || names.some((candidate) => wanted.startsWith(`${candidate} `) || candidate.startsWith(`${wanted} `));
      if (!leading)
        continue;
      const order = startOrder(node);
      if (!best || exact && !best.exact || exact === best.exact && order < best.order) {
        best = { entry, exact, order };
      }
    }
    return best?.entry ?? null;
  }
  function parseAniListSequel(value) {
    const edges = record(record(record(record(value)?.data)?.Media)?.relations)?.edges;
    if (!Array.isArray(edges))
      return null;
    let best = null;
    for (const item of edges) {
      const edge = record(item);
      if (edge?.relationType !== "SEQUEL")
        continue;
      const node = record(edge.node);
      const entry = parseAnimeEntry(node);
      if (!entry)
        continue;
      const order = startOrder(node);
      if (!best || order < best.order)
        best = { entry, order };
    }
    return best?.entry ?? null;
  }
  function seasonEpisodeCounts(episodes) {
    const counts = new Map;
    for (const episode of episodes) {
      if (episode.season > 0)
        counts.set(episode.season, (counts.get(episode.season) ?? 0) + 1);
    }
    return [...counts.entries()].map(([season, count]) => ({ season, count })).sort((a, b) => a.season - b.season);
  }
  function mapAnimeEpisode(seasons, chain, season, episode) {
    for (const segment of courSegments(seasons, chain)) {
      if (segment.season !== season)
        continue;
      if (episode <= segment.seasonStart || episode > segment.seasonStart + segment.count)
        continue;
      return { malId: segment.malId, episode: segment.courStart + episode - segment.seasonStart };
    }
    return null;
  }
  function mapCourEpisode(seasons, chain, malId, episode) {
    for (const segment of courSegments(seasons, chain)) {
      if (segment.malId !== malId)
        continue;
      if (episode <= segment.courStart || episode > segment.courStart + segment.count)
        continue;
      return { season: segment.season, episode: segment.seasonStart + episode - segment.courStart };
    }
    return null;
  }
  function courSegments(seasons, chain) {
    const segments = [];
    let index = 0;
    let used = 0;
    for (const current of seasons) {
      let filled = 0;
      while (filled < current.count && index < chain.length) {
        const entry = chain[index];
        const total = entry.episodes ?? Number.POSITIVE_INFINITY;
        const snap = used === 0 && filled === 0 && Number.isFinite(total) && Math.abs(total - current.count) <= SEASON_SNAP_TOLERANCE;
        const take = snap ? current.count : Math.min(total - used, current.count - filled);
        if (take <= 0) {
          index += 1;
          used = 0;
          continue;
        }
        segments.push({
          season: current.season,
          malId: entry.malId,
          seasonStart: filled,
          courStart: used,
          count: take
        });
        filled += take;
        used += take;
        if (snap || used >= total) {
          index += 1;
          used = 0;
        }
      }
    }
    return segments;
  }
  function parseAniSkipInterval(value, skipType = "op", duration = 0) {
    const response = record(value);
    if (response?.found !== true || !Array.isArray(response.results))
      return null;
    let best = null;
    for (const result of response.results) {
      const item = record(result);
      if (item?.skipType !== skipType)
        continue;
      const interval = record(item.interval);
      const start = numberValue(interval?.startTime);
      const end = numberValue(interval?.endTime);
      if (start === null || end === null || start < 0 || start >= end)
        continue;
      const length = numberValue(item.episodeLength);
      const distance = duration > 0 && length !== null ? Math.abs(length - duration) : 0;
      if (distance > RELEASE_LENGTH_TOLERANCE_SEC)
        continue;
      if (!best || distance < best.distance)
        best = { interval: { start, end }, distance };
    }
    return best?.interval ?? null;
  }
  function parseIntroDbSegment(value, type) {
    const segment = record(record(value)?.[type]);
    const start = numberValue(segment?.start_sec);
    const end = numberValue(segment?.end_sec);
    return start !== null && end !== null && start >= 0 && start < end ? { start, end } : null;
  }
  function parseTheIntroDbSegments(value, duration) {
    const response = record(value);
    const known = Number.isFinite(duration) && duration > 0;
    const length = numberValue(response?.group_duration_ms);
    const otherEdit = known && length !== null && length > 0 && Math.abs(length / 1000 - duration) > RELEASE_LENGTH_TOLERANCE_SEC;
    const usable = (type) => {
      const segments = response?.[type];
      if (otherEdit || !Array.isArray(segments))
        return [];
      return segments.flatMap((item) => {
        const segment = record(item);
        if (!segment)
          return [];
        const start = segment.start_ms === null ? 0 : numberValue(segment.start_ms);
        const end = segment.end_ms === null ? known ? duration * 1000 : null : numberValue(segment.end_ms);
        return start !== null && end !== null && start >= 0 && start < end ? [{ start: start / 1000, end: end / 1000 }] : [];
      });
    };
    return {
      intro: usable("intro")[0] ?? null,
      recap: usable("recap")[0] ?? null,
      credits: usable("credits").sort((a, b) => b.start - a.start)[0] ?? null
    };
  }
  var TVDB_SEASONS = {
    tt14986406: { tvdbId: "74796", season: 17 }
  };
  function buildTheIntroDbQueries(media, current, episodes) {
    const { season, episode } = current;
    if (!/^tt\d+$/.test(media.imdbId) || !(season >= 1) || !(episode >= 1))
      return [];
    const known = TVDB_SEASONS[media.imdbId];
    if (known) {
      const before = seasonEpisodeCounts(episodes).reduce((total, entry) => entry.season < season ? total + entry.count : total, 0);
      return [`tvdb_id=${known.tvdbId}&season=${known.season}&episode=${before + episode}`];
    }
    const at = `season=${season}&episode=${episode}`;
    return [
      `imdb_id=${media.imdbId}&${at}`,
      ...media.tvdbId && /^\d+$/.test(media.tvdbId) ? [`tvdb_id=${media.tvdbId}&${at}`] : []
    ];
  }
  var SAME_SEGMENT_SEC = 10;
  var SAME_CREDITS_SEC = 15;
  function mergeSegments(chapters, databases) {
    const precise = databases[databases.length - 1];
    const pick = (type) => {
      const found = databases.flatMap((source) => source[type] ?? []);
      const same = (a, b) => type === "credits" ? Math.abs(a.start - b.start) <= SAME_CREDITS_SEC : Math.abs(a.start - b.start) <= SAME_SEGMENT_SEC && Math.abs(a.end - b.end) <= SAME_SEGMENT_SEC;
      const agreeing = found.map((interval) => found.filter((other) => same(interval, other))).reduce((best, group) => group.length > best.length ? group : best, []);
      return chapters[type] ?? agreeing.find((interval) => interval === precise?.[type]) ?? agreeing[0] ?? null;
    };
    return { intro: pick("intro"), recap: pick("recap"), credits: pick("credits") };
  }
  function isInsideIntro(time, interval) {
    return Boolean(interval && Number.isFinite(time) && time >= interval.start && time < interval.end);
  }
  function isInsideTail(time, duration) {
    if (!Number.isFinite(time) || !Number.isFinite(duration))
      return false;
    if (duration < MIN_TAIL_DURATION_SEC)
      return false;
    return time >= duration - NEXT_EPISODE_TAIL_SEC;
  }
  function getOverlayAction(time, segments, hasNext, duration = 0) {
    if (isInsideIntro(time, segments.recap))
      return "recap";
    const intro = segments.intro;
    if (intro && isInsideIntro(time, { start: intro.start - INTRO_LEAD_SEC, end: intro.end }))
      return "intro";
    const credits = segments.credits;
    if (credits && time < credits.start)
      return null;
    if (credits && isInsideIntro(time, credits)) {
      if (hasSceneAfter(credits, duration) && credits.end - credits.start <= MAX_SKIP_SEGMENT_SEC) {
        return "credits";
      }
      return hasNext && endsEpisode(credits, duration) ? "next" : null;
    }
    return hasNext && isInsideTail(time, duration) ? "next" : null;
  }
  function hasSceneAfter(credits, duration) {
    return Number.isFinite(duration) && duration - credits.end > POST_CREDITS_MIN_SEC;
  }
  function endsEpisode(credits, duration) {
    if (!Number.isFinite(duration) || duration <= 0)
      return true;
    return credits.end > duration - NEXT_EPISODE_TAIL_SEC;
  }
  function isNearEnd(time, credits, duration, leadSec) {
    if (!Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0)
      return false;
    return time >= Math.min(credits?.start ?? duration, duration - NEXT_EPISODE_TAIL_SEC) - leadSec;
  }
  function record(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
  }
  function stringValue(value) {
    return typeof value === "string" ? value.trim() : "";
  }
  function numberValue(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }
  var MAX_SKIP_SEGMENT_SEC = 300;
  function sanitizeSegments(found, duration) {
    const known = Number.isFinite(duration) && duration > 0;
    const inFile = (interval) => interval && (!known || interval.end <= duration) ? interval : null;
    const closing = (interval) => {
      if (!interval || !known)
        return interval;
      if (interval.start < duration / 2)
        return null;
      if (interval.start >= duration || interval.end > duration + CREDITS_OVERRUN_TOLERANCE_SEC)
        return null;
      return { start: interval.start, end: Math.min(interval.end, duration) };
    };
    const skippable = (interval) => {
      const inside = inFile(interval);
      if (!inside || inside.end - inside.start > MAX_SKIP_SEGMENT_SEC)
        return null;
      return !known || inside.end <= duration - NEXT_EPISODE_TAIL_SEC ? inside : null;
    };
    return { intro: skippable(found.intro), recap: skippable(found.recap), credits: closing(found.credits) };
  }

  // src/plugin/anime.ts
  var ANILIST_URL = "https://graphql.anilist.co";
  var ANILIST_ROOT_QUERY = "query ($search: String) { Page(perPage: 25) { media(search: $search, " + "type: ANIME, sort: SEARCH_MATCH) { id idMal format episodes startDate { year month } " + "synonyms title { romaji english } } } }";
  var ANILIST_SEQUEL_QUERY = "query ($id: Int) { Media(id: $id) { relations { edges { relationType " + "node { id idMal format episodes startDate { year month } } } } } }";
  var MAX_SEQUEL_HOPS = 12;
  var MAX_CHAIN_LOOKUPS_PER_PASS = 10;
  function parseStoredChains(value) {
    const record2 = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    const chains = {};
    for (const [name, stored] of Object.entries(record2)) {
      if (!Array.isArray(stored))
        continue;
      const chain = stored.flatMap((item) => {
        const entry = item && typeof item === "object" ? item : null;
        const anilistId = typeof entry?.anilistId === "number" ? entry.anilistId : null;
        const malId = typeof entry?.malId === "string" ? entry.malId : "";
        if (anilistId === null || !malId)
          return [];
        const episodes = typeof entry?.episodes === "number" ? entry.episodes : null;
        return [{ anilistId, malId, episodes }];
      });
      if (chain.length > 0)
        chains[name] = chain;
    }
    return chains;
  }
  function alignsWithSeasons(chain, seasons) {
    const first = chain[0]?.episodes;
    const season = seasons[0]?.count;
    if (first == null || season === undefined)
      return false;
    return Math.abs(first - season) <= SEASON_ALIGNMENT_TOLERANCE;
  }
  var SEASON_ALIGNMENT_TOLERANCE = 2;
  function showCandidate(media) {
    return { imdbId: media.imdbId, name: media.name, preview: media };
  }
  function courCandidate(cour) {
    return {
      imdbId: cour.imdbId,
      name: cour.name,
      preview: {
        id: cour.imdbId,
        imdbId: cour.imdbId,
        type: "series",
        name: cour.name,
        releaseInfo: cour.year,
        poster: ""
      }
    };
  }
  function isLater(candidate, current) {
    if (!current)
      return true;
    return candidate.season !== current.season ? candidate.season > current.season : candidate.episode > current.episode;
  }
  function isNewerCheckpoint(candidate, current) {
    if (!current)
      return true;
    const left = Date.parse(candidate.playedAt);
    const right = Date.parse(current.playedAt);
    if (Number.isFinite(left) && Number.isFinite(right))
      return left > right;
    if (Number.isFinite(left))
      return true;
    if (Number.isFinite(right))
      return false;
    return isLater(candidate.at, current.at);
  }
  function buildEntry(details, at, playedAt, watched, progress) {
    const id = `${details.media.imdbId}:${at.season}:${at.episode}`;
    const known = details.episodes.find((episode) => episode.season === at.season && episode.episode === at.episode);
    return {
      id,
      media: details.media,
      episode: known ?? {
        id,
        name: `Episode ${at.season}x${at.episode}`,
        season: at.season,
        episode: at.episode,
        aired: "",
        description: "",
        thumbnail: ""
      },
      lastPlayedAt: playedAt,
      watched,
      progress
    };
  }
  function createAnimeChainClient(http, preferences) {
    const json = createJsonClient(http);
    const chains = new Map(Object.entries(parseStoredChains(preferences.get("animeChains"))));
    const kitsuMalIds = new Map;
    const series = new Map;
    let lookupBudget = MAX_CHAIN_LOOKUPS_PER_PASS;
    async function loadChainWithinBudget(name) {
      if (chains.has(name))
        return chains.get(name) ?? null;
      if (lookupBudget <= 0)
        return null;
      lookupBudget -= 1;
      return loadChain(name);
    }
    async function loadChain(name) {
      if (chains.has(name))
        return chains.get(name) ?? null;
      const root = parseAniListRoot(await json.postJson(ANILIST_URL, {
        query: ANILIST_ROOT_QUERY,
        variables: { search: name }
      }), name);
      if (!root) {
        chains.set(name, null);
        return null;
      }
      const chain = [root];
      for (let hop = 0;hop < MAX_SEQUEL_HOPS; hop += 1) {
        const next = parseAniListSequel(await json.postJson(ANILIST_URL, {
          query: ANILIST_SEQUEL_QUERY,
          variables: { id: chain[chain.length - 1].anilistId }
        }));
        if (!next || chain.some((entry) => entry.anilistId === next.anilistId))
          break;
        chain.push(next);
      }
      chains.set(name, chain);
      saveChains();
      return chain;
    }
    function saveChains() {
      const stored = {};
      for (const [name, chain] of chains) {
        if (chain)
          stored[name] = chain;
      }
      preferences.set("animeChains", stored);
    }
    async function loadKitsuMalId(providerId) {
      const kitsuId = providerId.match(/^kitsu:(\d+)$/i)?.[1] || "";
      if (!kitsuId)
        return "";
      const cached = kitsuMalIds.get(kitsuId);
      if (cached !== undefined)
        return cached;
      const response = await http.get(`https://kitsu.io/api/edge/anime/${encodeURIComponent(kitsuId)}/mappings`, { params: {}, headers: { Accept: "application/vnd.api+json" }, data: {} });
      if (response.statusCode < 200 || response.statusCode >= 300)
        return "";
      const malId = parseKitsuMalId(response.data ?? safeJson(response.text));
      kitsuMalIds.set(kitsuId, malId);
      return malId;
    }
    async function loadSeries(candidate) {
      const cached = series.get(candidate.imdbId);
      if (cached !== undefined)
        return cached;
      const parsed = parseMediaMetadata(await json.getJson(buildCinemetaSeriesUrl(candidate.imdbId)), { manifestUrl: "" }, candidate.preview);
      const seasons = seasonEpisodeCounts(parsed.episodes);
      const details = seasons.length > 0 ? { media: parsed.media, episodes: parsed.episodes, seasons } : null;
      series.set(candidate.imdbId, details);
      return details;
    }
    async function indexCandidates(cours, history) {
      const named = new Set(cours.map((cour) => cour.imdbId).filter((id) => id));
      const known = history.flatMap((entry) => entry.media.type === "series" ? [showCandidate(entry.media)] : []);
      const candidates = [
        ...known.filter((candidate) => named.has(candidate.imdbId)),
        ...known.filter((candidate) => !named.has(candidate.imdbId)),
        ...cours.flatMap((cour) => cour.imdbId ? [courCandidate(cour)] : [])
      ];
      const owners = new Map;
      const seen = new Set;
      const scan = async (wanted) => {
        for (const candidate of candidates) {
          if (wanted.size === 0)
            break;
          if (!isImdbId(candidate.imdbId) || seen.has(candidate.imdbId))
            continue;
          seen.add(candidate.imdbId);
          try {
            const chain = await loadChainWithinBudget(candidate.name);
            if (!chain)
              continue;
            for (const cour of chain) {
              if (owners.has(cour.malId))
                continue;
              owners.set(cour.malId, candidate);
              wanted.delete(cour.malId);
            }
          } catch (error) {
            logDebug("Popcorn: Anime chain lookup failed:", formatError(error));
          }
        }
      };
      await scan(new Set(cours.filter((cour) => cour.ownership !== "owner" || !isImdbId(cour.imdbId)).map((cour) => cour.malId)));
      await scan(new Set(cours.map((cour) => cour.malId).filter((malId) => !owners.has(malId))));
      return owners;
    }
    return {
      async resolveEpisode(context, episode) {
        const providerId = context.media.providerId || context.media.id || "";
        const known = context.media.malId || (providerId.startsWith("kitsu:") ? await loadKitsuMalId(providerId) : "");
        if (known)
          return { malId: known, episode: episode.episode };
        const chain = await loadChain(context.media.name);
        if (!chain)
          return null;
        return mapAnimeEpisode(seasonEpisodeCounts(context.episodes), chain, episode.season, episode.episode);
      },
      async placeWatchedCours(cours, history, simklChains) {
        const placed = { patches: [], entries: [] };
        lookupBudget = MAX_CHAIN_LOOKUPS_PER_PASS;
        if (cours.length === 0)
          return placed;
        const fromSimkl = new Map;
        for (const simklChain of simklChains) {
          const chain = simklChain.entries.map((entry, index) => ({
            anilistId: index,
            malId: entry.malId,
            episodes: entry.episodes
          }));
          const named = history.find((entry) => entry.media.imdbId === simklChain.imdbId);
          const candidate = named ? showCandidate(named.media) : null;
          for (const entry of chain)
            fromSimkl.set(entry.malId, { candidate, chain });
        }
        const remaining = cours.filter((cour) => !fromSimkl.get(cour.malId)?.candidate);
        const owners = await indexCandidates(remaining, history);
        const shows = new Map;
        for (const cour of cours) {
          try {
            const known = fromSimkl.get(cour.malId);
            const owner = known?.candidate ?? owners.get(cour.malId);
            let candidate = owner ?? null;
            let details = owner ? await loadSeries(owner) : null;
            let chain = null;
            if (owner && details) {
              const name = owner.name || details.media.name;
              chain = known && alignsWithSeasons(known.chain, details.seasons) ? known.chain : name ? await loadChainWithinBudget(name) : null;
            }
            if (!details && cour.ownership === "owner" && isImdbId(cour.imdbId)) {
              candidate = courCandidate(cour);
              details = await loadSeries(candidate);
              chain = null;
            }
            if (!candidate || !details)
              continue;
            const direct = cour.ownership === "owner" && candidate.imdbId === cour.imdbId;
            const show = shows.get(candidate.imdbId) ?? { details, episodes: new Set };
            shows.set(candidate.imdbId, show);
            const place = (number) => {
              const at = chain ? mapCourEpisode(details.seasons, chain, cour.malId, number) : null;
              if (at || chain)
                return at;
              if (!direct)
                return null;
              const first = details.seasons[0];
              if (!first)
                return { season: 1, episode: number };
              return number <= first.count ? { season: first.season, episode: number } : null;
            };
            for (const number of cour.episodes) {
              const at = place(number);
              if (!at)
                continue;
              show.episodes.add(`${at.season}:${at.episode}`);
              if (isLater(at, show.watched?.at)) {
                show.watched = { at, playedAt: cour.lastWatchedAt };
              }
            }
            const session = cour.paused;
            const pausedAt = session ? place(session.episode) : null;
            if (session && pausedAt) {
              const checkpoint = {
                at: pausedAt,
                playedAt: session.at,
                progress: session.progress
              };
              if (isNewerCheckpoint(checkpoint, show.paused))
                show.paused = checkpoint;
            }
          } catch (error) {
            logDebug("Popcorn: Anime cour placement failed:", formatError(error));
          }
        }
        for (const [imdbId, show] of shows) {
          if (show.episodes.size > 0) {
            placed.patches.push({ id: imdbId, episodes: [...show.episodes] });
          }
          if (show.watched) {
            placed.entries.push(buildEntry(show.details, show.watched.at, show.watched.playedAt, true, 100));
          }
          if (show.paused && show.episodes.has(`${show.paused.at.season}:${show.paused.at.episode}`)) {
            show.paused = undefined;
          }
          if (show.paused) {
            placed.entries.push(buildEntry(show.details, show.paused.at, show.paused.playedAt, false, show.paused.progress));
          }
        }
        return placed;
      },
      async uploadEpisodes(media, coordinates) {
        if (coordinates.length === 0)
          return [];
        if (media.malId) {
          return coordinates.map((at) => ({
            malId: media.malId,
            title: media.name,
            season: 1,
            episode: at.episode
          }));
        }
        if (!isImdbId(media.imdbId))
          return [];
        try {
          if (!chains.has(media.name) && lookupBudget <= 0)
            return [];
          const chain = await loadChainWithinBudget(media.name);
          if (!chain) {
            return coordinates.map((at) => ({
              imdbId: media.imdbId,
              title: media.name,
              season: at.season,
              episode: at.episode
            }));
          }
          const details = await loadSeries(showCandidate(media));
          if (!details)
            return [];
          return coordinates.flatMap((at) => {
            const cour = mapAnimeEpisode(details.seasons, chain, at.season, at.episode);
            return cour ? [{ malId: cour.malId, title: media.name, season: 1, episode: cour.episode }] : [];
          });
        } catch (error) {
          logDebug("Popcorn: Anime upload mapping failed:", formatError(error));
          return [];
        }
      }
    };
  }

  // src/shared/simkl.ts
  var FULL_PULL_VERSION = 3;

  class SimklError extends Error {
    status;
    retryAt;
    constructor(status, retryAt = 0, message = `Simkl request failed with status ${status}.`) {
      super(message);
      this.status = status;
      this.retryAt = retryAt;
      this.name = "SimklError";
    }
  }
  var SIMKL_API = "https://api.simkl.com";
  var DEFAULT_RETRY_MS2 = 60000;
  function parseSimklState(value) {
    const item = getRecord4(parseJson(value));
    return {
      clientId: getString4(item?.clientId),
      accessToken: getString4(item?.accessToken),
      lastError: getString4(item?.lastError),
      retryAt: getNonNegativeNumber(item?.retryAt),
      lastActivityAt: getString4(item?.lastActivityAt),
      lastSyncAt: getString4(item?.lastSyncAt),
      lastUploadKey: getString4(item?.lastUploadKey),
      lastResumeKey: getString4(item?.lastResumeKey),
      fullPullVersion: getFiniteNumber(item?.fullPullVersion) ?? (item?.repairedCours === true ? 1 : 0)
    };
  }
  function isSimklConnected(state) {
    return state.clientId !== "" && state.accessToken !== "";
  }
  function buildSimklScrobblePayload(context, progress, cour) {
    if (!cour)
      return buildScrobblePayload(context, progress);
    return {
      progress: Math.max(0, Math.min(100, progress)),
      anime: { ids: { mal: cour.malId } },
      episode: { season: 1, number: cour.episode }
    };
  }
  async function simklScrobble(transport, state, action, context, progress, cour = null, now = Date.now()) {
    if (!isSimklConnected(state))
      return state;
    if (!cour && !isImdbId(context.media.imdbId))
      return state;
    if (state.retryAt > now)
      return state;
    try {
      await request2(transport, state, "POST", `/scrobble/${action}`, buildSimklScrobblePayload(context, progress, cour), now);
      return { ...state, lastError: "", retryAt: 0 };
    } catch (error) {
      if (error instanceof SimklError && error.status === 401) {
        return {
          ...state,
          accessToken: "",
          lastError: "Simkl connection was rejected. Reconnect required.",
          retryAt: 0
        };
      }
      return {
        ...state,
        lastError: error instanceof Error ? error.message : "Simkl request failed.",
        retryAt: error instanceof SimklError ? error.retryAt : 0
      };
    }
  }
  function buildHistoryUpload(episodes) {
    const shows = new Map;
    for (const episode of episodes) {
      const key = episode.malId ? `mal:${episode.malId}` : `imdb:${episode.imdbId ?? ""}`;
      if (key === "imdb:")
        continue;
      const show = shows.get(key) ?? {
        title: episode.title,
        ids: episode.malId ? { mal: episode.malId } : { imdb: episode.imdbId ?? "" },
        seasons: new Map
      };
      shows.set(key, show);
      const season = show.seasons.get(episode.season) ?? new Set;
      season.add(episode.episode);
      show.seasons.set(episode.season, season);
    }
    return {
      shows: [...shows.values()].map((show) => ({
        title: show.title,
        ids: show.ids,
        seasons: [...show.seasons.entries()].sort((a, b) => a[0] - b[0]).map(([number, episodes2]) => ({
          number,
          episodes: [...episodes2].sort((a, b) => a - b).map((number2) => ({ number: number2 }))
        }))
      }))
    };
  }
  async function uploadSimklHistory(transport, state, episodes, now = Date.now()) {
    if (!isSimklConnected(state) || state.retryAt > now || episodes.length === 0)
      return state;
    const key = uploadKey(episodes);
    if (key === state.lastUploadKey)
      return state;
    try {
      const result = await request2(transport, state, "POST", "/sync/history", buildHistoryUpload(episodes), now);
      return {
        ...state,
        lastUploadKey: hasUnmatchedUploads(result) ? state.lastUploadKey : key,
        lastError: "",
        retryAt: 0
      };
    } catch (error) {
      return {
        ...state,
        lastError: error instanceof Error ? error.message : "Simkl request failed.",
        retryAt: error instanceof SimklError ? error.retryAt : 0
      };
    }
  }
  function hasUnmatchedUploads(result) {
    const notFound = getRecord4(getRecord4(result)?.not_found);
    if (!notFound)
      return false;
    return Object.values(notFound).some((value) => Array.isArray(value) && value.length > 0);
  }
  function uploadKey(episodes) {
    return episodes.map((episode) => `${episode.malId ?? episode.imdbId ?? ""}:${episode.season}:${episode.episode}`).sort().join(",");
  }
  function resumePointKey(point) {
    const episode = point.context.episode;
    const id = point.cour?.malId || point.context.media.imdbId;
    const at = episode ? `${episode.season}:${episode.episode}` : "";
    return `${id}:${at}:${Math.round(point.progress)}`;
  }
  var MAX_TRACKED_RESUME_KEYS = 64;
  async function uploadSimklResume(transport, state, points, now = Date.now()) {
    if (!isSimklConnected(state) || state.retryAt > now || points.length === 0)
      return state;
    const delivered = state.lastResumeKey ? state.lastResumeKey.split(",") : [];
    const sent = new Set(delivered);
    const pending = points.filter((point) => !sent.has(resumePointKey(point)));
    if (pending.length === 0)
      return state;
    let failure = null;
    const carried = [];
    for (const point of pending.slice(0, MAX_RESUME_UPLOADS)) {
      try {
        await request2(transport, state, "POST", "/scrobble/pause", buildSimklScrobblePayload(point.context, point.progress, point.cour), now);
        carried.push(resumePointKey(point));
      } catch (error) {
        failure = error;
      }
    }
    const lastResumeKey = [...new Set([...carried, ...delivered])].slice(0, MAX_TRACKED_RESUME_KEYS).join(",");
    if (!failure)
      return { ...state, lastResumeKey, lastError: "", retryAt: 0 };
    return {
      ...state,
      lastResumeKey,
      lastError: failure instanceof Error ? failure.message : "Simkl request failed.",
      retryAt: failure instanceof SimklError ? failure.retryAt : 0
    };
  }
  var MAX_RESUME_UPLOADS = 8;
  async function resolveSimklCourChains(transport, state, cours, nodes, now = Date.now()) {
    if (!isSimklConnected(state) || state.retryAt > now)
      return [];
    const read = async (simklId) => {
      const cached = nodes.get(simklId);
      if (cached !== undefined)
        return cached;
      let node = null;
      try {
        node = parseAnimeNode(await request2(transport, state, "GET", `/anime/${encodeURIComponent(simklId)}?extended=full`, null, now));
      } catch {
        return null;
      }
      nodes.set(simklId, node);
      return node;
    };
    const chains = [];
    const roots = new Set;
    for (const cour of cours) {
      if (cour.ownership === "owner" || !cour.simklId)
        continue;
      let root = await read(cour.simklId);
      if (!root)
        continue;
      for (let hop = 0;hop < MAX_COUR_HOPS && root.prequel; hop += 1) {
        const previous = await read(root.prequel);
        if (!previous || previous.simklId === root.simklId)
          break;
        root = previous;
      }
      if (!isImdbId(root.imdbId) || roots.has(root.simklId))
        continue;
      roots.add(root.simklId);
      const entries = [{ malId: root.malId, episodes: root.episodes }];
      let current = root;
      for (let hop = 0;hop < MAX_COUR_HOPS && current.sequel; hop += 1) {
        const next = await read(current.sequel);
        if (!next || entries.some((entry) => entry.malId === next.malId))
          break;
        entries.push({ malId: next.malId, episodes: next.episodes });
        current = next;
      }
      if (entries.length > 1)
        chains.push({ imdbId: root.imdbId, entries });
    }
    return chains;
  }
  var MAX_COUR_HOPS = 16;
  function parseAnimeNode(value) {
    const item = getRecord4(value);
    const ids = getRecord4(item?.ids);
    const simklId = String(ids?.simkl ?? "");
    const malId = getString4(ids?.mal);
    if (!simklId || !malId)
      return null;
    const relations = Array.isArray(item?.relations) ? item.relations : [];
    const direct = (type) => {
      for (const value2 of relations) {
        const relation = getRecord4(value2);
        if (relation?.is_direct !== true)
          continue;
        if (getString4(relation.relation_type) !== type)
          continue;
        const id = String(getRecord4(relation.ids)?.simkl ?? "");
        if (id)
          return id;
      }
      return "";
    };
    return {
      simklId,
      malId,
      imdbId: getString4(ids?.imdb),
      episodes: getFiniteNumber(item?.total_episodes),
      prequel: direct("prequel"),
      sequel: direct("sequel")
    };
  }
  async function syncSimklHistory(transport, state, local, now = Date.now()) {
    if (!isSimklConnected(state) || state.retryAt > now) {
      return {
        state,
        history: local,
        remoteHistory: [],
        fullPull: false,
        watchedPatches: [],
        watchedCours: []
      };
    }
    try {
      const activities = getRecord4(await request2(transport, state, "GET", "/sync/activities", null, now));
      const activityAt = getString4(activities?.all);
      if (activityAt && activityAt === state.lastActivityAt && state.fullPullVersion >= FULL_PULL_VERSION) {
        return {
          state: { ...state, lastSyncAt: new Date(now).toISOString(), lastError: "", retryAt: 0 },
          history: local,
          remoteHistory: [],
          fullPull: false,
          watchedPatches: [],
          watchedCours: []
        };
      }
      const from = state.fullPullVersion >= FULL_PULL_VERSION ? state.lastActivityAt : "";
      const cursor = from ? `?date_from=${encodeURIComponent(from)}` : "";
      const query = [
        "extended=full_anime_seasons",
        "episode_watched_at=yes",
        "include_all_episodes=yes",
        ...from ? [`date_from=${encodeURIComponent(from)}`] : []
      ].join("&");
      const items = await request2(transport, state, "GET", `/sync/all-items/?${query}`, null, now);
      const playback = await request2(transport, state, "GET", `/sync/playback${cursor}`, null, now);
      const watchedCours = parseSimklWatchedCours(items, playback);
      await markCourOwnership(transport, state, watchedCours, now);
      const remoteHistory = parseSimklHistory(items, playback);
      return {
        state: {
          ...state,
          lastActivityAt: activityAt || state.lastActivityAt,
          lastSyncAt: new Date(now).toISOString(),
          fullPullVersion: FULL_PULL_VERSION,
          lastError: "",
          retryAt: 0
        },
        history: mergeWatchHistory(local, remoteHistory),
        remoteHistory,
        fullPull: from === "",
        watchedPatches: parseSimklWatchedPatches(items),
        watchedCours
      };
    } catch (error) {
      if (error instanceof SimklError && error.status === 401) {
        return {
          state: {
            ...state,
            accessToken: "",
            lastError: "Simkl connection was rejected. Reconnect required.",
            retryAt: 0
          },
          history: local,
          remoteHistory: [],
          fullPull: false,
          watchedPatches: [],
          watchedCours: []
        };
      }
      return {
        state: {
          ...state,
          lastError: error instanceof Error ? error.message : "Simkl request failed.",
          retryAt: error instanceof SimklError ? error.retryAt : 0
        },
        history: local,
        remoteHistory: [],
        fullPull: false,
        watchedPatches: [],
        watchedCours: []
      };
    }
  }
  function parseSimklWatchedPatches(items) {
    return watchedShowPatches(getRecord4(items)?.shows);
  }
  async function markCourOwnership(transport, state, cours, now) {
    const byImdb = new Map;
    for (const cour of cours) {
      if (!isImdbId(cour.imdbId))
        continue;
      const group = byImdb.get(cour.imdbId) ?? [];
      group.push(cour);
      byImdb.set(cour.imdbId, group);
    }
    for (const [imdbId, group] of byImdb) {
      try {
        const found = await request2(transport, state, "GET", `/search/id?imdb=${encodeURIComponent(imdbId)}&type=anime`, null, now);
        const first = Array.isArray(found) ? getRecord4(found[0]) : null;
        const simklId = String(getRecord4(first?.ids)?.simkl ?? "");
        if (!simklId)
          continue;
        for (const cour of group) {
          if (cour.simklId)
            cour.ownership = cour.simklId === simklId ? "owner" : "other";
        }
      } catch {}
    }
  }
  function parseSimklWatchedCours(items, playback) {
    const list = getRecord4(items)?.anime;
    const paused = parsePausedCours(playback);
    const cours = new Map;
    for (const value of Array.isArray(list) ? list : []) {
      const item = getRecord4(value);
      const show = getRecord4(item?.show);
      const malId = getString4(getRecord4(show?.ids)?.mal);
      const seasons = item?.seasons;
      if (!malId || !Array.isArray(seasons))
        continue;
      const episodes = [...new Set(seasons.flatMap(courEpisodeNumbers))];
      if (episodes.length === 0)
        continue;
      cours.set(malId, {
        malId,
        imdbId: getString4(getRecord4(show?.ids)?.imdb),
        name: getString4(show?.title),
        year: String(show?.year ?? ""),
        ownership: "unknown",
        simklId: String(getRecord4(show?.ids)?.simkl ?? ""),
        episodes,
        lastWatchedAt: getString4(item?.last_watched_at)
      });
    }
    for (const [malId, session] of paused) {
      const existing = cours.get(malId);
      if (existing) {
        existing.paused = session.paused;
        continue;
      }
      cours.set(malId, session);
    }
    return [...cours.values()];
  }
  function parsePausedCours(playback) {
    const sessions = new Map;
    for (const value of Array.isArray(playback) ? playback : []) {
      const item = getRecord4(value);
      const show = getRecord4(item?.anime);
      const episode = getRecord4(item?.episode);
      const malId = getString4(getRecord4(show?.ids)?.mal);
      const number = episodeNumber(getFiniteNumber(episode?.number) ?? -1);
      const progress = clampProgress(item?.progress);
      if (!malId || number === null || number === 0 || progress === null)
        continue;
      sessions.set(malId, {
        malId,
        imdbId: getString4(getRecord4(show?.ids)?.imdb),
        name: getString4(show?.title),
        year: String(show?.year ?? ""),
        ownership: "unknown",
        simklId: String(getRecord4(show?.ids)?.simkl ?? ""),
        episodes: [],
        lastWatchedAt: "",
        paused: { episode: number, at: getString4(item?.paused_at), progress }
      });
    }
    return sessions;
  }
  function courEpisodeNumbers(value) {
    const season = getRecord4(value);
    if (!Array.isArray(season?.episodes))
      return [];
    return season.episodes.flatMap((value2) => {
      const episode = getRecord4(value2);
      if (!episode || !getString4(episode.watched_at))
        return [];
      const number = episodeNumber(episode.number);
      return number === null || number === 0 ? [] : [number];
    });
  }
  function watchedShowPatches(value) {
    if (!Array.isArray(value))
      return [];
    return value.flatMap((value2) => {
      const item = getRecord4(value2);
      const imdbId = getString4(getRecord4(getRecord4(item?.show)?.ids)?.imdb);
      const list = item?.seasons;
      if (!isImdbId(imdbId) || !Array.isArray(list))
        return [];
      if (list.length === 0)
        return [{ id: imdbId, episodes: [] }];
      const episodes = list.flatMap(parseWatchedSeason);
      if (episodes.length === 0)
        return [];
      return [{ id: imdbId, episodes: [...new Set(episodes)] }];
    });
  }
  function parseWatchedSeason(value) {
    const season = getRecord4(value);
    const seasonNumber = episodeNumber(season?.number);
    if (!Array.isArray(season?.episodes) || seasonNumber === null)
      return [];
    return season.episodes.flatMap((value2) => {
      const episode = getRecord4(value2);
      if (!episode || !getString4(episode.watched_at))
        return [];
      const number = episodeNumber(episode.number);
      return number === null ? [] : [`${seasonNumber}:${number}`];
    });
  }
  function episodeNumber(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
  }
  function parseSimklHistory(items, playback) {
    const lists = getRecord4(items);
    const entries = [
      ...listEntries(lists?.shows),
      ...listEntries(lists?.movies),
      ...Array.isArray(playback) ? playback.flatMap(parsePlayback) : []
    ];
    return mergeWatchHistory([], entries);
  }
  function listEntries(value) {
    return Array.isArray(value) ? value.flatMap(parseListItem) : [];
  }
  function parseListItem(value) {
    const item = getRecord4(value);
    const playedAt = getString4(item?.last_watched_at);
    if (!item || !playedAt)
      return [];
    const movie = getRecord4(item.movie);
    if (movie) {
      const imdbId2 = getString4(getRecord4(movie.ids)?.imdb);
      const name2 = getString4(movie.title);
      if (!isImdbId(imdbId2) || !name2)
        return [];
      return [{
        id: imdbId2,
        media: remoteMedia(imdbId2, "movie", name2, movie.year),
        lastPlayedAt: playedAt,
        watched: true,
        progress: 100
      }];
    }
    const show = getRecord4(item.show);
    const imdbId = getString4(getRecord4(show?.ids)?.imdb);
    const name = getString4(show?.title);
    const position = parseLastWatched(item.last_watched);
    if (!isImdbId(imdbId) || !name || !position)
      return [];
    return [seriesEntry(imdbId, name, show?.year, position, "", playedAt, true, 100)];
  }
  function parseLastWatched(value) {
    const match = /^(?:S(\d+))?E(\d+)$/i.exec(getString4(value).trim());
    if (!match)
      return null;
    return { season: match[1] ? Number(match[1]) : 1, episode: Number(match[2]) };
  }
  function parsePlayback(value) {
    const item = getRecord4(value);
    const playedAt = getString4(item?.paused_at);
    const progress = clampProgress(item?.progress);
    if (!item || !playedAt || progress === null)
      return [];
    const movie = getRecord4(item.movie);
    if (movie) {
      const imdbId2 = getString4(getRecord4(movie.ids)?.imdb);
      const name2 = getString4(movie.title);
      if (!isImdbId(imdbId2) || !name2)
        return [];
      return [{
        id: imdbId2,
        media: remoteMedia(imdbId2, "movie", name2, movie.year),
        lastPlayedAt: playedAt,
        watched: false,
        progress
      }];
    }
    const show = getRecord4(item.show);
    const episode = getRecord4(item.episode);
    const imdbId = getString4(getRecord4(show?.ids)?.imdb);
    const name = getString4(show?.title);
    const season = getFiniteNumber(episode?.season);
    const number = getFiniteNumber(episode?.number) ?? getFiniteNumber(episode?.episode);
    if (!isImdbId(imdbId) || !name || season === null || number === null)
      return [];
    return [seriesEntry(imdbId, name, show?.year, { season, episode: number }, getString4(episode?.title), playedAt, false, progress)];
  }
  function seriesEntry(imdbId, name, year, position, episodeName, playedAt, watched, progress) {
    const id = `${imdbId}:${position.season}:${position.episode}`;
    return {
      id,
      media: remoteMedia(imdbId, "series", name, year),
      episode: {
        id,
        name: episodeName || `Episode ${position.season}x${position.episode}`,
        season: position.season,
        episode: position.episode,
        aired: "",
        description: "",
        thumbnail: ""
      },
      lastPlayedAt: playedAt,
      watched,
      progress
    };
  }
  function apiHeaders2(state) {
    return {
      Accept: "application/json",
      "Content-Type": "application/json",
      "simkl-api-key": state.clientId,
      ...state.accessToken ? { Authorization: `Bearer ${state.accessToken}` } : {}
    };
  }
  async function request2(transport, state, method, path, body, now) {
    const response = await transport(method, `${SIMKL_API}${path}`, body, apiHeaders2(state)).catch((error) => {
      throw transportError(error);
    });
    if (response.status >= 200 && response.status < 300)
      return response.data;
    throw responseError2(response, now);
  }
  function transportError(error) {
    const reason = describeRejection(error).replace(/https?:\/\/\S*/gi, "").replace(/\s+/g, " ").trim();
    return new Error(reason ? `Simkl request failed: ${reason}` : "Simkl request failed.");
  }
  function responseError2(response, now) {
    const retryAt = response.status === 429 ? now + (retryAfterMs2(response.headers) ?? DEFAULT_RETRY_MS2) : 0;
    return new SimklError(response.status, retryAt, response.status === 429 ? "Simkl rate limit exceeded." : `Simkl request failed with status ${response.status}.`);
  }
  function retryAfterMs2(headers) {
    const value = Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
    const seconds = Number(value);
    return value !== undefined && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  // src/plugin/trakt.ts
  function createIinaTransport(http) {
    return async (method, url, body, headers) => {
      const options = { params: {}, headers, data: body };
      const response = method === "GET" ? await http.get(url, options) : await http.post(url, options);
      return {
        status: response.statusCode,
        data: response.data ?? safeJson2(response.text),
        headers: {}
      };
    };
  }
  function safeJson2(value) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  function createIinaTraktClient(http, preferences, onError) {
    const transport = createIinaTransport(http);
    const read = () => parseTraktState(preferences.get("trakt"));
    const save = (state) => {
      preferences.set("trakt", state);
      preferences.sync();
    };
    const saveIfCurrent = (input, output) => {
      if (sameConnection(read(), input))
        save(output);
    };
    let pending = Promise.resolve();
    const enqueue = (operation) => {
      const result = pending.then(operation);
      pending = result.then(() => {}, () => {});
      return result;
    };
    return {
      sendPlayback(action, context, progress) {
        return enqueue(async () => {
          const state = read();
          if (!state.tokens)
            return;
          try {
            saveIfCurrent(state, await scrobble(transport, state, action, context, progress));
          } catch (error) {
            onError(error);
          }
        });
      },
      sync(history) {
        return enqueue(async () => {
          const state = read();
          if (!state.tokens)
            return history;
          try {
            const result = await syncTraktHistory(transport, state, history);
            saveIfCurrent(state, result.state);
            return result.history;
          } catch (error) {
            onError(error);
            return history;
          }
        });
      }
    };
  }
  function sameConnection(current, input) {
    return current.clientId === input.clientId && current.clientSecret === input.clientSecret && current.tokens?.accessToken === input.tokens?.accessToken && current.tokens?.refreshToken === input.tokens?.refreshToken && current.tokens?.expiresAt === input.tokens?.expiresAt;
  }

  // src/plugin/simkl.ts
  function createIinaSimklClient(http, preferences, onError) {
    const transport = createIinaTransport(http);
    const read = () => parseSimklState(preferences.get("simkl"));
    const saveIfCurrent = (input, output) => {
      if (!sameConnection2(read(), input))
        return false;
      preferences.set("simkl", output);
      preferences.sync();
      return true;
    };
    const animeNodes = new Map;
    let pending = Promise.resolve();
    const enqueue = (operation) => {
      const result = pending.then(operation);
      pending = result.then(() => {}, () => {});
      return result;
    };
    return {
      sendPlayback(action, context, progress, cour) {
        return enqueue(async () => {
          const state = read();
          if (!state.accessToken)
            return;
          try {
            saveIfCurrent(state, await simklScrobble(transport, state, action, context, progress, cour));
          } catch (error) {
            onError(error);
          }
        });
      },
      upload(episodes) {
        return enqueue(async () => {
          const state = read();
          if (!state.accessToken)
            return;
          try {
            saveIfCurrent(state, await uploadSimklHistory(transport, state, episodes));
          } catch (error) {
            onError(error);
          }
        });
      },
      uploadResume(points) {
        return enqueue(async () => {
          const state = read();
          if (!state.accessToken)
            return;
          try {
            saveIfCurrent(state, await uploadSimklResume(transport, state, points));
          } catch (error) {
            onError(error);
          }
        });
      },
      courChains(cours) {
        return enqueue(async () => {
          const state = read();
          if (!state.accessToken)
            return [];
          try {
            return await resolveSimklCourChains(transport, state, cours, animeNodes);
          } catch (error) {
            onError(error);
            return [];
          }
        });
      },
      sync(history) {
        return enqueue(async () => {
          const state = read();
          const empty = {
            history,
            remoteHistory: [],
            fullPull: false,
            watchedPatches: [],
            watchedCours: [],
            commit: () => {}
          };
          if (!state.accessToken)
            return empty;
          try {
            const result = await syncSimklHistory(transport, state, history);
            if (result.state.lastError || !result.state.accessToken) {
              saveIfCurrent(state, result.state);
              return empty;
            }
            if (!sameConnection2(read(), state))
              return empty;
            return {
              history: result.history,
              remoteHistory: result.remoteHistory,
              fullPull: result.fullPull,
              watchedPatches: result.watchedPatches,
              watchedCours: result.watchedCours,
              commit: () => {
                const current = read();
                if (!sameConnection2(current, state))
                  return;
                preferences.set("simkl", {
                  ...current,
                  lastActivityAt: result.state.lastActivityAt,
                  lastSyncAt: result.state.lastSyncAt,
                  fullPullVersion: result.state.fullPullVersion,
                  lastError: "",
                  retryAt: 0
                });
              }
            };
          } catch (error) {
            onError(error);
            return empty;
          }
        });
      }
    };
  }
  function sameConnection2(current, input) {
    return current.clientId === input.clientId && current.accessToken === input.accessToken;
  }

  // src/plugin/preferences.ts
  var UNWRITABLE = Symbol("unwritable");
  function plistSafe(value) {
    if (value === null || typeof value === "undefined")
      return UNWRITABLE;
    if (Array.isArray(value)) {
      return value.map(plistSafe).filter((item) => item !== UNWRITABLE);
    }
    if (typeof value === "object") {
      const safe = {};
      for (const [key, item] of Object.entries(value)) {
        const cleaned = plistSafe(item);
        if (cleaned !== UNWRITABLE)
          safe[key] = cleaned;
      }
      return safe;
    }
    if (typeof value === "number" && !Number.isFinite(value))
      return UNWRITABLE;
    return value;
  }
  function createPlistSafeStore(preferences) {
    return {
      get(key) {
        return preferences.get(key);
      },
      set(key, value) {
        const safe = plistSafe(value);
        if (safe !== UNWRITABLE)
          preferences.set(key, safe);
      },
      sync() {
        preferences.sync();
      }
    };
  }
  function migrateStructuredPreferences(preferences) {
    const storedAddons = preferences.get("addons");
    const addons = parseAddons(storedAddons, preferences.get("addonManifestUrl"));
    let changed = false;
    if (typeof storedAddons === "string" || addons.length > parseAddons(storedAddons).length) {
      preferences.set("addons", addons);
      changed = true;
    }
    const watchHistory = preferences.get("watchHistory");
    if (typeof watchHistory === "string") {
      preferences.set("watchHistory", plistSafe(parseWatchHistory(watchHistory)));
      changed = true;
    }
    const trakt = preferences.get("trakt");
    if (typeof trakt === "string") {
      preferences.set("trakt", parseTraktState(trakt));
      changed = true;
    }
    if (changed)
      preferences.sync();
  }
  function parseLanguagePreference(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  // src/plugin/subtitle-sync.ts
  var TIMING = /^(\d{1,3}:\d\d:\d\d[,.]\d{3})\s*-->\s*(\d{1,3}:\d\d:\d\d[,.]\d{3})/gm;
  function milliseconds(time) {
    const [hours, minutes, seconds, fraction] = time.split(/[:,.]/).map(Number);
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + fraction;
  }
  function timestamp2(ms) {
    const whole = Math.floor(ms / 1000);
    return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60].map((n) => String(n).padStart(2, "0")).join(":") + "," + String(ms % 1000).padStart(3, "0");
  }
  function shiftSrt(text, offset) {
    return text.replace(/\r\n?/g, `
`).split(/\n[ \t]*\n+/).flatMap((block) => {
      let keep = false;
      const shifted = block.replace(TIMING, (_, from, to) => {
        const start = milliseconds(from) - offset;
        const end = milliseconds(to) - offset;
        keep = end > 0 && end > start;
        return timestamp2(Math.max(0, start)) + " --> " + timestamp2(Math.max(0, end));
      });
      return keep ? [shifted] : [];
    }).join(`

`) + `
`;
  }
  function createCueMatcher(text, duration) {
    const cues = [];
    let last = 0;
    for (const match of text.matchAll(TIMING)) {
      const start = milliseconds(match[1]);
      const end = milliseconds(match[2]);
      if (end <= start)
        continue;
      cues.push({ start, end });
      last = Math.max(last, end);
    }
    const excess = last - Math.round(duration * 1000);
    if (cues.length < 20 || excess <= 5000 || excess > Math.min(120000, duration * 1000 * 0.05))
      return null;
    let previous = [];
    let lastStart = -1;
    return (start, end, current) => {
      if (start === lastStart || end - start < 500)
        return;
      if (start < lastStart || start - lastStart > 15000)
        previous = [];
      lastStart = start;
      const possible = cues.filter((cue) => Math.abs(cue.start - start - (current ?? excess)) <= (current === undefined ? 15000 : 5000) && Math.abs(cue.end - cue.start - (end - start)) <= 3).map((cue) => cue.start - start);
      const repeated = possible.filter((delta) => previous.some((old) => Math.abs(old - delta) <= 5));
      if (possible.length)
        previous = possible;
      if (repeated.length === 1)
        return repeated[0];
      if (current === undefined && end - start >= 1500 && possible.length === 1 && Math.abs(possible[0] - excess) <= 2000)
        return possible[0];
    };
  }
  function currentCue(secondary) {
    const prefix = secondary ? "secondary-sub-" : "sub-";
    const start = Math.round(iina.mpv.getNumber(prefix + "start") * 1000);
    const end = Math.round(iina.mpv.getNumber(prefix + "end") * 1000);
    return end > start ? { start, end } : null;
  }
  function secondaryAvailable() {
    const secondary = iina.mpv.getString("secondary-sid");
    return secondary === "no" || secondary === "auto";
  }
  function hideReference(reference) {
    const { mpv } = iina;
    if (!secondaryAvailable() || mpv.getString("sid") === reference)
      return;
    const secondary = mpv.getString("secondary-sid");
    const active2 = () => mpv.getString("secondary-sid") === reference && !mpv.getFlag("secondary-sub-visibility");
    const visible = mpv.getFlag("secondary-sub-visibility");
    const dispose = () => {
      if (mpv.getString("secondary-sid") === reference)
        mpv.command("set", ["secondary-sid", secondary]);
      if (visible && !mpv.getFlag("secondary-sub-visibility"))
        mpv.set("secondary-sub-visibility", true);
    };
    try {
      mpv.set("secondary-sub-visibility", false);
      mpv.command("set", ["secondary-sid", reference]);
      if (active2())
        return { active: active2, dispose };
    } catch {}
    dispose();
  }
  function followReference(reference, match, offset, replace) {
    const { mpv } = iina;
    let id = mpv.getString("sid");
    return {
      update() {
        if (mpv.getString("sid") !== id)
          return false;
        const cue = currentCue(true);
        if (!cue)
          return true;
        const delta = match(cue.start, cue.end, offset);
        if (delta !== undefined && Math.abs(delta - offset) > 100) {
          replace(delta);
          const next = mpv.getString("sid") || "";
          if (!/^\d+$/.test(next) || next === id || next === reference)
            return false;
          mpv.command("sub-remove", [id]);
          id = next;
          offset = delta;
        }
        return true;
      }
    };
  }

  // src/plugin/subtitles.ts
  var languages = {
    en: "eng",
    ja: "jpn",
    hi: "hin",
    es: "spa",
    fr: "fra",
    de: "deu",
    ko: "kor",
    zh: "zho",
    it: "ita",
    pt: "por",
    ru: "rus",
    ta: "tam",
    te: "tel",
    ar: "ara"
  };
  function subtitleLanguage(tag) {
    const code = tag.trim().toLowerCase().split(/[-_]/)[0];
    return normalizeLanguage(code.length === 2 ? languages[code] || code : code);
  }
  function trackLabel(value) {
    if (/[\x00-\x1f\x7f/\\?#@=]|%[a-f\d]{2}/i.test(value))
      return "";
    const label = value.trim().replace(/\.(srt|ass|ssa|vtt|mkv|mp4)$/i, "");
    return label.length > 68 ? label.slice(0, 29) + "…" + label.slice(-36) : label;
  }
  function stem(value) {
    return value.toLowerCase().replace(/\.(srt|ass|ssa|vtt)$/, "").replace(/[._ -](en|eng|english|sdh|hi)$/, "").replace(/\.(mkv|mp4|avi|m4v)$/, "").replace(/[^\p{L}\d]/gu, "");
  }
  function source(name) {
    return name.toUpperCase().replace(/[ ._-]/g, "").match(/WEBDL|WEBRIP|BLURAY|UHDTV|HDTV|DVDRIP|BDRIP/)?.[0] || "";
  }
  function edition(name) {
    return name.toLowerCase().replace(/[ ._’-]/g, "").match(/extended|directorscut|theatrical|uncut|remastered/)?.[0] || "";
  }
  function episodeOf(name) {
    const match = /(?:^|[^a-z0-9])(?:s(\d{1,3})[ ._-]*e|(\d{1,2})x)(\d{1,4})(?!\d)/i.exec(name);
    return match ? { season: Number(match[1] || match[2]), episode: Number(match[3]) } : null;
  }
  function subtitleCandidates(data, provider, language, release, fps, episode = episodeOf(release)) {
    if (!data || typeof data !== "object" || !("subtitles" in data) || !Array.isArray(data.subtitles))
      return [];
    const origin = source(release);
    const cut = edition(release);
    const filename = stem(release);
    const tokens = new Set(release.toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean));
    return data.subtitles.flatMap((item) => {
      if (typeof item?.lang !== "string" || subtitleLanguage(item.lang) !== language || typeof item.url !== "string" || !isSubtitleUrl(item.url))
        return [];
      const names = [item.movieReleaseName, item.subtitleFileName, item.filename, item.name, item.release].filter((name2) => typeof name2 === "string");
      if (episode) {
        if (Number(item.season) > 0 && Number(item.season) !== episode.season || Number(item.episode) > 0 && Number(item.episode) !== episode.episode)
          return [];
        for (const name2 of names) {
          const found = episodeOf(name2);
          if (found && (found.season !== episode.season || found.episode !== episode.episode))
            return [];
        }
      }
      const name = names.join(" ");
      const words = new Set(name.toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean));
      let shared = 0;
      for (const word of words)
        if (tokens.has(word))
          shared++;
      const overlap = shared / Math.max(tokens.size, words.size, 1);
      const exact = Boolean(filename) && names.some((value) => stem(value) === filename);
      const other = source(name);
      const rate = Number(item.fpsMilli) / 1000 || Number(item.fps);
      const compareRate = fps > 0 && rate > 0;
      const otherCut = edition(name);
      const conflict = origin && other && origin !== other || compareRate && Math.abs(rate - fps) >= 0.05 || otherCut !== cut && Boolean(otherCut || other);
      const match = conflict ? "Different release" : exact ? "Filename match" : other || "Unverified";
      const score = (conflict ? -20 : 0) + (exact ? 10 : 0) + (origin && origin === other ? 3 : 0) + (compareRate ? 1 : 0) + overlap;
      const label = [item.subtitleFileName, item.filename, item.movieReleaseName, item.release, item.name].filter((value) => typeof value === "string").map(trackLabel).find((value) => value && subtitleLanguage(value) !== language) || "";
      return [{
        url: item.url,
        provider: trackLabel(provider) || "Addon",
        release: label,
        score,
        match,
        automatic: !conflict
      }];
    });
  }
  function subtitleFormat(text) {
    if (!text || text.length > 5000000 || /\x00|<html\b|<!doctype/i.test(text))
      return "";
    if (/^Dialogue:\s*[^,]*,\d+:\d\d:\d\d\.\d+/im.test(text))
      return "ass";
    if (/^\s*(?:\d+:)?\d\d:\d\d[.,]\d+\s*-->\s*(?:\d+:)?\d\d:\d\d[.,]\d+/m.test(text)) {
      return text.trimStart().startsWith("WEBVTT") ? "vtt" : "srt";
    }
    return "";
  }
  function exceedsDuration(text, duration) {
    if (!(duration > 0))
      return false;
    const end = /(?:-->\s*|^Dialogue:[^,]*,[^,]*,)(?:(\d+):)?(\d\d):(\d\d)[.,]/gim;
    for (const match of text.matchAll(end)) {
      if (Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) > duration + 5)
        return true;
    }
    return false;
  }
  function hasLanguage(language) {
    const { mpv } = iina;
    const count = mpv.getNumber("track-list/count");
    for (let i = 0;i < count; i++) {
      const key = `track-list/${i}`;
      if (mpv.getString(key + "/type") !== "sub")
        continue;
      const tag = mpv.getString(key + "/lang") || "";
      if (subtitleLanguage(tag) === language)
        return true;
      if (!tag || tag === "und") {
        const title = mpv.getString(key + "/title") || "";
        if (title.split(/[^a-z]+/i).some((word) => subtitleLanguage(word) === language))
          return true;
      }
    }
    return false;
  }
  function startSubtitleSearch(context, preference, release, addons, manifest, json, tracks) {
    const language = subtitleLanguage(preference);
    const code = Object.values(languages).find((tag) => normalizeLanguage(tag) === language) || "";
    if (!code || hasLanguage(language))
      return null;
    const { mpv } = iina;
    const id = historyContextId(context);
    const type = context.media.type;
    const fps = mpv.getNumber("container-fps");
    const episode = context.episode || episodeOf(release);
    const initial = mpv.getString("sid");
    const visible = mpv.getFlag("sub-visibility");
    const started = Date.now();
    const candidates = subtitleCandidates({ subtitles: tracks }, "Stream", language, release, fps, episode);
    for (const candidate of candidates)
      candidate.score += 2;
    const files = [];
    const queried = new Set;
    let pending = 0;
    let closed = false;
    let downloadStarted;
    let lastTick = started;
    let elapsed = 0;
    let paused = mpv.getFlag("pause");
    let selected = false;
    let downloadComplete = false;
    let original;
    let ready;
    const recovery = [];
    const reference = initial && /^\d+$/.test(initial) && !mpv.getFlag("current-tracks/sub/external") ? initial : "";
    let hidden;
    let following;
    function releaseReference() {
      hidden?.dispose();
      hidden = undefined;
      following = undefined;
    }
    let searching = true;
    const cues = [];
    let lastPosition;
    async function lookup(provider, url) {
      if (closed || queried.has(url))
        return;
      queried.add(url);
      const data = await json.getJson(url);
      if (closed)
        return;
      for (const item of subtitleCandidates(data, provider, language, release, fps, episode))
        candidates.push(item);
    }
    function collect(request3) {
      pending++;
      request3.catch(() => {}).finally(() => {
        pending--;
      });
    }
    for (const addon of addons) {
      if (!addon.enabled)
        continue;
      collect(manifest(addon).then((info) => {
        if (!info.subtitleScopes?.some(({ types, idPrefixes }) => (!types.length || types.includes(type)) && (!idPrefixes.length || idPrefixes.some((prefix) => id.startsWith(prefix)))))
          return;
        return lookup(info.name, buildStremioResourceUrl(addon.manifestUrl, "subtitles", type, id));
      }));
    }
    if (isCompatibleSubtitleId(id))
      collect(lookup("OpenSubtitles", buildOpenSubtitlesUrl(type, id)));
    const attempted = new Set;
    const triedProviders = new Set;
    const labels = new Map;
    function trackId(path) {
      const filename = iina.utils.resolvePath(path);
      const count = mpv.getNumber("track-list/count");
      for (let i = 0;i < count; i++) {
        const key = `track-list/${i}`;
        if (mpv.getString(key + "/type") === "sub" && mpv.getString(key + "/external-filename") === filename) {
          return mpv.getString(key + "/id") || "";
        }
      }
      return "";
    }
    function attach(download, sync) {
      const { text, format, candidate } = download;
      if (!files.length && hasLanguage(language)) {
        closed = true;
        return;
      }
      const aligned = typeof sync === "object";
      const select = !selected && (sync === "original" ? secondaryAvailable() : aligned || candidate.automatic);
      const path = `@tmp/popcorn-${started}-${Math.random().toString(36).slice(2)}.${format}`;
      const detail = aligned ? "Aligned" : sync === "original" ? "Original timing" : candidate.automatic && candidate.release ? "" : candidate.match;
      const label = [candidate.provider, candidate.release, detail].filter(Boolean).join(" · ");
      const index = (labels.get(label) || 0) + 1;
      labels.set(label, index);
      const title = index === 1 ? label : `${label} (${index})`;
      const load = (delta) => {
        iina.file.write(path, delta === undefined ? text : shiftSrt(text, delta));
        mpv.command("sub-add", [iina.utils.resolvePath(path), select ? "select" : "auto", title, code]);
      };
      files.push(path);
      load(aligned ? sync.offset : undefined);
      const id2 = trackId(path);
      if (!id2) {
        files.pop();
        try {
          iina.file.delete(path);
        } catch {}
        return;
      }
      if (sync === "original")
        original = { path, id: id2 };
      if (!downloadComplete) {
        downloadComplete = true;
        iina.core.osd(`${language} subtitles downloaded`);
      }
      if (!select || mpv.getString("sid") !== id2)
        return;
      if (sync === "original") {
        hidden = hideReference(reference);
        if (!hidden)
          mpv.command("set", ["sid", reference]);
        return;
      }
      selected = true;
      if (original && trackId(original.path) === original.id && mpv.getString("secondary-sid") !== original.id) {
        mpv.command("sub-remove", [original.id]);
        files.splice(files.indexOf(original.path), 1);
        try {
          iina.file.delete(original.path);
        } catch {}
        original = undefined;
      }
      if (aligned) {
        hidden ??= hideReference(reference);
        if (hidden)
          following = followReference(reference, sync.match, sync.offset, load);
      } else {
        releaseReference();
      }
    }
    function update() {
      if (hidden && (!hidden.active() || following && !following.update())) {
        releaseReference();
        closed = true;
      }
      if (closed)
        return;
      if (searching) {
        const now = Date.now();
        if (!paused)
          elapsed += Math.max(0, Math.min(1000, now - lastTick));
        lastTick = now;
        paused = mpv.getFlag("pause");
      }
      const expected = hidden ? original?.id : initial;
      if (!selected && (mpv.getString("sid") !== expected || mpv.getFlag("sub-visibility") !== visible)) {
        releaseReference();
        closed = true;
        return;
      }
      if (reference && !selected) {
        const position = mpv.getNumber("time-pos");
        if (lastPosition !== undefined && Math.abs(position - lastPosition) > 2)
          cues.length = 0;
        lastPosition = position;
        const cue = currentCue(Boolean(hidden));
        if (cue && cue.start !== cues[cues.length - 1]?.start && cue.start <= position * 1000 + 250 && cue.end >= position * 1000 - 250) {
          cues.push(cue);
          if (cues.length > 12)
            cues.shift();
        }
      }
      if (ready) {
        const duration = mpv.getNumber("duration");
        if (!exceedsDuration(ready.text, duration)) {
          attach(ready);
        } else if (reference && !selected && ready.format === "srt" && recovery.length < 3) {
          const match = createCueMatcher(ready.text, duration);
          if (match) {
            recovery.push({ download: ready, match });
            if (!original)
              attach(ready, "original");
          }
        }
        ready = undefined;
      }
      if (elapsed >= 15000)
        searching = false;
      if (searching)
        search(elapsed);
      if (searching || closed)
        return;
      if (!selected && recovery.length) {
        if (!cues.length)
          return;
        for (const { download, match } of recovery) {
          let offset;
          for (const cue of cues)
            offset = match(cue.start, cue.end) ?? offset;
          if (offset === undefined)
            continue;
          attach(download, { match, offset });
          closed = true;
          break;
        }
        cues.length = 0;
        if (!closed)
          return;
      }
      recovery.length = 0;
      closed = true;
    }
    function search(elapsed2) {
      if (downloadStarted !== undefined && elapsed2 - downloadStarted < 4000)
        return;
      if (files.length >= 3 || attempted.size >= 5) {
        searching = false;
        return;
      }
      if (pending && elapsed2 < 3000)
        return;
      const available = candidates.filter((item) => !attempted.has(item.url)).sort((a, b) => b.score - a.score);
      const best = available.find((item) => item.automatic && (item.match === "Filename match" || !triedProviders.has(item.provider))) || available[0];
      if (!best) {
        if (!pending)
          searching = false;
        return;
      }
      if (!attempted.size) {
        iina.core.osd(`Downloading ${language} subtitles…`);
      }
      attempted.add(best.url);
      triedProviders.add(best.provider);
      downloadStarted = elapsed2;
      const attempt = attempted.size;
      iina.http.get(best.url, { headers: {}, params: {}, data: {} }).then((response) => {
        if (closed || !searching || attempt !== attempted.size || response.statusCode !== 200 || typeof response.text !== "string")
          return;
        const format = subtitleFormat(response.text);
        if (!format)
          return;
        ready = { text: response.text, format, candidate: best };
      }).catch(() => {}).finally(() => {
        if (attempt === attempted.size)
          downloadStarted = undefined;
      });
    }
    return {
      update,
      dispose() {
        closed = true;
        releaseReference();
        for (const path of files) {
          try {
            iina.file.delete(path);
          } catch {}
        }
      }
    };
  }

  // src/plugin/overlay-input.ts
  var layout = {
    right: [12, 6, 120],
    bottom: [64, 12, 120],
    width: [128, 27, 210],
    height: [32, 6, 50]
  };
  var OVERLAY_BUTTON_LAYOUT = Object.entries(layout).map(([property, [min, vmin, max]]) => `${property}: clamp(${min}px, ${vmin}vmin, ${max}px);`).join(`
`);
  function contains(point, { frame }) {
    if (![point.x, point.y, frame.width, frame.height].every(Number.isFinite) || frame.width <= 0 || frame.height <= 0)
      return false;
    const unit = Math.min(frame.width, frame.height) / 100;
    const size = ([min, vmin, max]) => Math.max(min, Math.min(vmin * unit, max));
    const right = frame.width - size(layout.right);
    const bottom = size(layout.bottom);
    return point.x >= right - size(layout.width) && point.x <= right && point.y >= bottom && point.y <= bottom + size(layout.height);
  }
  function createOverlayInput(current, activate) {
    let pressed = null;
    return {
      down(point) {
        pressed = null;
        const button = current();
        if (!button || !contains(point, button))
          return false;
        pressed = { button, point, cancelled: false };
        return true;
      },
      up(point) {
        const start = pressed;
        pressed = null;
        if (!start)
          return false;
        const button = current();
        if (!start.cancelled && button && button.action === start.button.action && button.revision === start.button.revision && button.frame.width === start.button.frame.width && button.frame.height === start.button.frame.height && Math.hypot(point.x - start.point.x, point.y - start.point.y) <= 6 && contains(point, button)) {
          activate(button.action);
        }
        return true;
      },
      cancel() {
        if (pressed)
          pressed.cancelled = true;
        return false;
      }
    };
  }

  // src/plugin/credits.ts
  var CREDITS_SEARCH_SEC = 240;
  var FRAME_INTERVAL_SEC = 4;
  var CONFIRM_INTERVAL_SEC = 1.5;
  var CONFIRM_WITHIN_SEC = 30;
  var MAX_FAILURES = 3;
  var MAX_OUTRO_SEC = 300;
  var CREDIT = new RegExp([
    "\\b(directed|written|created|produced|edited|developed|designed|story|teleplay|screenplay|music|score|casting|cinematography|costumes?) by\\b",
    "\\b(co-?|co-?executive |executive |associate |consulting |supervising |line )producers?\\b",
    "\\bbased (up)?on\\b",
    "\\bdirector of photography\\b",
    "\\b(production|costume) design(er)?\\b",
    "\\bproduction manager\\b",
    "\\bassistant director\\b",
    "\\bvisual effects superv",
    "\\b(music|casting) (supervisor|director)s?\\b",
    "\\b(co-?|guest )starring\\b|\\bguest stars?\\b"
  ].join("|"), "i");
  function isCreditText(text) {
    return CREDIT.test(text.replace(/\s+/g, " "));
  }
  function lastSpoken(srt, known) {
    let last = 0;
    for (const block of srt.replace(/\r\n?/g, `
`).split(/\n[ \t]*\n/)) {
      const cue = /(\d+):(\d\d):(\d\d)[,.]\d+\s*-->\s*(\d+):(\d\d):(\d\d)[^\n]*\n([\s\S]*)/.exec(block);
      if (!cue)
        continue;
      const [from, to] = [1, 4].map((at) => Number(cue[at]) * 3600 + Number(cue[at + 1]) * 60 + Number(cue[at + 2]));
      const spoken = cue[7].replace(/<[^>]*>|\[[^\]]*\]|\([^)]*\)|♪[^\n]*/g, "");
      if (from < known - 1 && /\p{L}/u.test(spoken))
        last = Math.max(last, to);
    }
    return last;
  }
  function extendCredits(known, start, duration) {
    const end = known?.end ?? duration;
    const earliest = duration - end > 10 ? end - MAX_OUTRO_SEC : 0;
    return { start: Math.max(start, earliest), end };
  }
  var READ_TEXT = `function run(args) {
    ObjC.import("Vision");
    const files = $.NSFileManager.defaultManager, url = $.NSURL.fileURLWithPath(args[0]);
    let size = -1;
    for (let i = 0; i < 40; i++) {
        const now = files.fileExistsAtPath(args[0]) ? Number(ObjC.unwrap(files.attributesOfItemAtPathError(args[0], null).fileSize)) : 0;
        if (now > 0 && now === size) break;
        size = now;
        delay(0.05);
    }
    const request = $.VNRecognizeTextRequest.alloc.init;
    request.usesLanguageCorrection = false;
    $.VNImageRequestHandler.alloc.initWithURLOptions(url, $()).performRequestsError($([request]), null);
    files.removeItemAtPathError(args[0], null);
    const found = request.results, lines = [];
    for (let i = 0; i < found.count; i++) lines.push(ObjC.unwrap(found.objectAtIndex(i).topCandidates(1).objectAtIndex(0).string));
    return lines.join("\\n");
}`;
  function startCreditsSearch(loadSpeech, onError) {
    const { mpv, utils } = iina;
    let disposed = false;
    let reading = false;
    let failures = 0;
    let lastFrameAt = Number.NEGATIVE_INFINITY;
    let card = null;
    let found = null;
    let speech = null;
    let speechRequested = false;
    let quiet = null;
    const store = (time, text) => {
      if (!isCreditText(text))
        return;
      if (card && card.text !== text && Math.abs(time - card.time) <= CONFIRM_WITHIN_SEC) {
        found = Math.min(time, card.time, found ?? time);
      }
      if (!card || card.text !== text)
        card = { time, text };
    };
    return {
      update(time, from, known) {
        if (disposed || reading || failures >= MAX_FAILURES)
          return;
        if (time < from || time >= Math.min(known, found ?? known))
          return;
        if (!speechRequested) {
          speechRequested = true;
          loadSpeech().catch(() => "").then((srt) => {
            speech = srt;
          });
        }
        if (speech === null)
          return;
        if (quiet?.known !== known)
          quiet = { known, from: lastSpoken(speech, known) };
        if (time < quiet.from)
          return;
        const confirming = card !== null && Math.abs(time - card.time) <= CONFIRM_WITHIN_SEC;
        if (Math.abs(time - lastFrameAt) < (confirming ? CONFIRM_INTERVAL_SEC : FRAME_INTERVAL_SEC))
          return;
        lastFrameAt = time;
        reading = true;
        const file = utils.resolvePath(`@tmp/popcorn-frame-${Math.random().toString(36).slice(2)}.jpg`);
        try {
          mpv.command("async", ["no-osd", "screenshot-to-file", file, "video"]);
          utils.exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", READ_TEXT, file]).then(({ status, stdout }) => {
            if (status !== 0)
              throw new Error(`Exit ${status}`);
            failures = 0;
            if (!disposed)
              store(time, String(stdout ?? "").trim());
          }).catch((error) => {
            failures += 1;
            onError(error);
          }).then(() => {
            reading = false;
          });
        } catch (error) {
          failures += 1;
          reading = false;
          onError(error);
        }
      },
      start(known) {
        return found !== null && found < known ? found : null;
      },
      dispose() {
        disposed = true;
      }
    };
  }

  // src/plugin/main.ts
  var { core, event, global, http, input, mpv, overlay, sidebar, utils } = iina;
  var preferences = createPlistSafeStore(iina.preferences);
  var json = createJsonClient(http);
  var anime = createAnimeChainClient(http, preferences);
  var trakt = createIinaTraktClient(http, preferences, (error) => {
    logDebug("Popcorn: Trakt request failed:", formatError(error));
  });
  var simkl = createIinaSimklClient(http, preferences, (error) => {
    logDebug("Popcorn: Simkl request failed:", formatError(error));
  });
  var windowReady = false;
  var pendingShowSidebar = false;
  var sidebarVisible = false;
  var searchFocused = false;
  var searchFocusRevision = 0;
  var lastPlaybackTickAt = 0;
  var savedImageDisplayDuration = null;
  var savedPositionOnQuitFlag = null;
  var activePlaybackContext = null;
  var pendingResumePercent = null;
  var lastProgressSavedAt = 0;
  var isReplacingPlayback = false;
  var reachedNaturalEof = false;
  var scrobbleStopSent = false;
  var activeStreamUrl = "";
  var activeStreamRelease = "";
  var activeSubtitleTracks;
  var lastHistorySyncAt = 0;
  var historySyncInFlight = false;
  var watchHistory = parseWatchHistory(preferences.get("watchHistory"));
  var episodeWatchState = parseEpisodeWatchState(preferences.get("episodeWatchState"), watchHistory);
  var introInterval = null;
  var recapInterval = null;
  var creditsInterval = null;
  var creditsSearch = null;
  var playbackRevision = 0;
  var subtitles = null;
  var activeCour = Promise.resolve(null);
  var overlayAction = null;
  var overlayVisible = false;
  var overlayLabel = "";
  var overlayHandlerRegistered = false;
  var nextEpisode = null;
  var prefetchedNextEpisode = null;
  var prefetchedNextEpisodeAt = 0;
  var nextFetchStartedAt = Number.NEGATIVE_INFINITY;
  var nextFetchInFlight = false;
  var nextRequestedAt = null;
  var PREFETCH_FRESH_MS = 30 * 60000;
  var PREFETCH_LEAD_SEC = 300;
  var NEXT_REQUEST_WAIT_MS = 1e4;
  var deadStream = null;
  var lastPosition = null;
  var lastPaused = false;
  var reopenedAt = null;
  var pauseWhenReopened = false;
  var REOPEN_PROGRESS_SEC = 10;
  var REOPEN_EVENT = "popcorn-stream-ready";
  var START_EVENT = "popcorn-address-ready";
  var RETRY_OPTIONS = ["network-timeout=30", "stream-lavf-o=reconnect_on_network_error=1"];
  var pendingStart = null;
  var isFollowingRedirects = false;
  var MIN_CREDITS_SEARCH_DURATION_SEC = 600;
  var addonManifests = new Map;
  function setPlayerUIHidden(hidden) {
    const label = global.getLabel();
    if (label && label !== POPCORN_PLAYER_LABEL)
      return;
    const api = core;
    api.setUIVisibility?.(hidden);
  }
  function showSidebar() {
    sidebar.show();
    sidebarVisible = true;
    syncRemoteHistory();
  }
  function showSidebarWithDelay() {
    setTimeout(showSidebar, SHOW_SIDEBAR_DELAY_MS);
  }
  function hideSidebar() {
    sidebar.hide();
    sidebarVisible = false;
  }
  function isSidebarVisible() {
    const api = sidebar;
    if (api.isVisible)
      return api.isVisible();
    try {
      const current = core.window.sidebar;
      if (typeof current === "string")
        return current.includes("popcorn");
    } catch (error) {
      logDebug("Popcorn: Could not read sidebar state:", formatError(error));
    }
    return sidebarVisible;
  }
  function toggleSidebar() {
    if (!windowReady)
      pendingShowSidebar = true;
    else if (isSidebarVisible())
      hideSidebar();
    else
      showSidebarWithDelay();
  }
  function setWindowTitle(title) {
    const safeTitle = sanitizeMediaTitle(title);
    const api = mpv;
    if (api.setString)
      api.setString("force-media-title", safeTitle);
    else
      mpv.set("force-media-title", safeTitle);
  }
  function startPlaybackMonitoring() {
    stopPlaybackMonitoring();
    lastPlaybackTickAt = 0;
    startKeepAwake();
  }
  function updatePlaybackMonitoring() {
    const now = Date.now();
    if (now - lastPlaybackTickAt < PLAYBACK_TICK_INTERVAL_MS)
      return;
    lastPlaybackTickAt = now;
    const playing = !mpv.getFlag("pause");
    keepAwakeTick(playing);
    const percent = mpv.getNumber("percent-pos");
    if (playing && shouldSendWatchedStop(percent, scrobbleStopSent)) {
      sendScrobble("stop", percent);
    }
    if (playing && shouldSaveProgress(now, lastProgressSavedAt, PROGRESS_SAVE_INTERVAL_MS)) {
      savePlaybackProgress();
    }
  }
  function playbackPercent() {
    if (!deadStream)
      return mpv.getNumber("percent-pos");
    return deadStream.position / mpv.getNumber("duration") * 100;
  }
  function savePlaybackProgress(percent = playbackPercent()) {
    const context = activePlaybackContext;
    if (!context || !Number.isFinite(percent))
      return;
    const storedHistory = parseWatchHistory(preferences.get("watchHistory"));
    watchHistory = recordPlayback(storedHistory, context, percent, new Date().toISOString());
    episodeWatchState = parseEpisodeWatchState(preferences.get("episodeWatchState"), storedHistory);
    if (context.episode && getHistoryEntry(watchHistory, context)?.watched) {
      episodeWatchState = markEpisodeWatched(episodeWatchState, context);
    }
    preferences.set("watchHistory", watchHistory);
    preferences.set("episodeWatchState", episodeWatchState);
    preferences.sync();
    sidebar.postMessage(MESSAGE_NAMES.HistoryUpdated, { history: watchHistory, episodeWatchState });
    lastProgressSavedAt = Date.now();
  }
  function sendScrobble(action, percent) {
    const context = activePlaybackContext;
    if (!context || !Number.isFinite(percent) || scrobbleStopSent)
      return;
    if (action === "stop")
      scrobbleStopSent = true;
    trakt.sendPlayback(action, context, percent);
    activeCour.then((cour) => simkl.sendPlayback(action, context, percent, cour));
  }
  async function resolveActiveCour(revision) {
    const context = activePlaybackContext;
    const episode = context?.episode;
    if (!context || !episode)
      return null;
    try {
      const target = await anime.resolveEpisode(context, episode);
      return isCurrentRequest(revision, playbackRevision) ? target : null;
    } catch (error) {
      logDebug("Popcorn: Anime cour lookup failed:", formatError(error));
      return null;
    }
  }
  function checkpointPlayback(forceStop = false) {
    const context = activePlaybackContext;
    if (!context)
      return;
    const percent = forceStop ? 100 : playbackPercent();
    if (!Number.isFinite(percent))
      return;
    savePlaybackProgress(percent);
    sendScrobble(forceStop || percent >= 90 ? "stop" : "pause", percent);
  }
  function stopPlaybackMonitoring() {
    lastPlaybackTickAt = 0;
    stopKeepAwake();
  }
  function prepareSplash() {
    try {
      if (savedImageDisplayDuration === null)
        savedImageDisplayDuration = mpv.getString("image-display-duration") || "1";
      mpv.set("image-display-duration", "inf");
      if (savedPositionOnQuitFlag === null)
        savedPositionOnQuitFlag = mpv.getFlag("save-position-on-quit");
      mpv.set("save-position-on-quit", false);
    } catch (error) {
      logDebug("Popcorn: Splash setup failed:", formatError(error));
    }
  }
  function restorePlayerOptions() {
    try {
      if (savedImageDisplayDuration !== null) {
        mpv.set("image-display-duration", savedImageDisplayDuration);
        savedImageDisplayDuration = null;
      }
      if (savedPositionOnQuitFlag !== null) {
        mpv.set("save-position-on-quit", savedPositionOnQuitFlag);
        savedPositionOnQuitFlag = null;
      }
    } catch (error) {
      logDebug("Popcorn: Player option restore failed:", formatError(error));
    }
  }
  function playItem(payload) {
    startStream(payload);
  }
  function startStream(payload, reopen = null) {
    const url = String(payload?.url || "");
    if (!isHttpUrl2(url)) {
      utils.ask("Popcorn can only play direct http:// or https:// streams.");
      return;
    }
    if (pendingStart?.payload.url === url)
      return;
    const start = { payload, reopen, address: null };
    pendingStart = start;
    core.osd("Loading stream...");
    if (isFollowingRedirects) {
      start.address = url;
      openPendingStart();
      return;
    }
    isFollowingRedirects = true;
    followRedirects(utils, url, (address) => {
      isFollowingRedirects = false;
      start.address = address;
      if (start === pendingStart)
        mpv.command("script-message", [START_EVENT]);
    });
  }
  function openPendingStart() {
    if (!pendingStart?.address)
      return;
    const { payload, reopen, address } = pendingStart;
    pendingStart = null;
    if (reopen && reopen.dead !== deadStream)
      return;
    if (reopen)
      reopen.dead.settled = true;
    const url = String(payload.url);
    const title = sanitizeMediaTitle(payload.title || "Popcorn");
    checkpointPlayback();
    const previousContext = activePlaybackContext;
    const previousStreamUrl = activeStreamUrl;
    const previousStreamRelease = activeStreamRelease;
    const previousSubtitleTracks = activeSubtitleTracks;
    const previousScrobbleStopSent = scrobbleStopSent;
    activePlaybackContext = payload.playbackContext || null;
    activeStreamUrl = url;
    activeStreamRelease = String(payload?.releaseName || "");
    activeSubtitleTracks = payload.subtitleTracks;
    if (!reopen)
      scrobbleStopSent = false;
    pendingResumePercent = typeof payload.resumePercent === "number" && Number.isFinite(payload.resumePercent) && payload.resumePercent >= 0 && payload.resumePercent <= 100 ? payload.resumePercent : null;
    isReplacingPlayback = true;
    reachedNaturalEof = false;
    clearIntro();
    try {
      const options = [
        ...reopen ? [`start=${reopen.dead.position}`, ...reopen.tracks] : [],
        ...RETRY_OPTIONS,
        `force-media-title=${title}`
      ];
      mpv.command("loadfile", [address, "replace", "-1", options.join(",")]);
      pauseWhenReopened = reopen?.dead.paused === true;
      if (reopen && !reopen.dead.paused)
        mpv.set("pause", false);
      reopenedAt = reopen?.dead.position ?? null;
      deadStream = null;
      lastPosition = null;
    } catch (error) {
      activePlaybackContext = previousContext;
      activeStreamUrl = previousStreamUrl;
      activeStreamRelease = previousStreamRelease;
      activeSubtitleTracks = previousSubtitleTracks;
      scrobbleStopSent = previousScrobbleStopSent;
      pendingResumePercent = null;
      isReplacingPlayback = false;
      logDebug("Popcorn: Failed to start stream:", formatError(error));
      utils.ask("Popcorn could not start this stream.");
    }
  }
  function postNowPlaying() {
    if (!windowReady)
      return;
    sidebar.postMessage(MESSAGE_NAMES.NowPlaying, nowPlayingState());
  }
  function nowPlayingState() {
    return {
      videoId: activePlaybackContext ? historyContextId(activePlaybackContext) : "",
      url: activePlaybackContext ? activeStreamUrl : "",
      releaseName: activePlaybackContext ? activeStreamRelease : ""
    };
  }
  function handleEndFile() {
    stopPlaybackMonitoring();
    clearIntro();
    const offerNextEpisode = shouldOfferNextEpisode(isReplacingPlayback, reachedNaturalEof);
    const naturalEof = reachedNaturalEof && !deadStream;
    reachedNaturalEof = false;
    if (isReplacingPlayback) {
      return;
    }
    checkpointPlayback(naturalEof);
    deadStream = null;
    const context = activePlaybackContext;
    activePlaybackContext = null;
    activeStreamUrl = "";
    activeStreamRelease = "";
    activeSubtitleTracks = undefined;
    postNowPlaying();
    if (!offerNextEpisode || !context?.episode) {
      return;
    }
    const next = findNextEpisode(context.episodes, context.episode);
    if (next)
      openEpisodeList(context, next);
  }
  function postEpisodeList(context, episode) {
    sidebar.postMessage(MESSAGE_NAMES.ShowNextEpisode, {
      media: context.media,
      episode,
      episodes: context.episodes,
      resolution: context.resolution
    });
  }
  function openEpisodeList(context, episode) {
    showSidebar();
    postEpisodeList(context, episode);
  }
  function clearIntro() {
    overlayInput.cancel();
    playbackRevision += 1;
    subtitles?.dispose();
    subtitles = null;
    activeCour = Promise.resolve(null);
    introInterval = null;
    recapInterval = null;
    creditsInterval = null;
    creditsSearch?.dispose();
    creditsSearch = null;
    nextEpisode = null;
    prefetchedNextEpisode = null;
    prefetchedNextEpisodeAt = 0;
    nextFetchStartedAt = Number.NEGATIVE_INFINITY;
    nextFetchInFlight = false;
    nextRequestedAt = null;
    overlayAction = null;
    overlayVisible = true;
    applyOverlayState();
  }
  var OVERLAY_LABELS = {
    recap: "Skip Recap",
    intro: "Skip Intro",
    credits: "Skip Outro",
    next: "Next Episode"
  };
  var OVERLAY_STYLE = `
    .skip-overlay {
        position: fixed;
        ${OVERLAY_BUTTON_LAYOUT}
        z-index: 1000;
    }
    .skip-button {
        width: 100%;
        height: 100%;
        padding: 0;
        border: none;
        border-radius: 999px;
        background: #ffffff;
        color: #000000;
        font: 600 clamp(12px, 2.6vmin, 20px) -apple-system, BlinkMacSystemFont, sans-serif;
        white-space: nowrap;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
        cursor: pointer;
    }
    .skip-button:active { transform: scale(0.98); }
`;
  function renderOverlayButton(action, label) {
    return `<div class="skip-overlay">` + `<button class="skip-button" type="button" ` + `onclick="iina.postMessage('overlayAction', { action: '${action}' })">${label}</button>` + `</div>`;
  }
  function handleOverlayAction(data) {
    const requested = data?.action || overlayAction;
    if (requested === "recap" && recapInterval) {
      const end = recapInterval.end;
      overlayAction = null;
      applyOverlayState();
      seekToSeconds(end);
      return;
    }
    if (requested === "intro" && introInterval) {
      const end = introInterval.end;
      overlayAction = null;
      applyOverlayState();
      seekToSeconds(end);
      return;
    }
    if (requested === "credits" && creditsInterval) {
      const end = creditsInterval.end;
      overlayAction = null;
      applyOverlayState();
      seekToSeconds(end);
      return;
    }
    if (requested === "next" && nextEpisode) {
      if (!nextFetchInFlight && hasFreshNextEpisode()) {
        playNextEpisode();
        return;
      }
      nextRequestedAt = Date.now();
      core.osd("Getting the next episode...");
      if (!nextFetchInFlight)
        prefetchNextEpisode(playbackRevision);
      if (mpv.getFlag("pause"))
        mpv.set("pause", false);
      updateIntroOverlay();
    }
  }
  function hasFreshNextEpisode() {
    return prefetchedNextEpisode !== null && isPrefetchFresh(prefetchedNextEpisodeAt, Date.now(), PREFETCH_FRESH_MS);
  }
  function playNextEpisode() {
    const next = prefetchedNextEpisode;
    if (!next)
      return;
    if (next.playbackContext.episode)
      postEpisodeList(next.playbackContext, next.playbackContext.episode);
    playItem(next);
  }
  function updateNextEpisode() {
    const context = activePlaybackContext;
    if (!windowReady || isReplacingPlayback || !context || !nextEpisode)
      return;
    const now = Date.now();
    if (nextRequestedAt !== null) {
      if (nextFetchInFlight && now - nextRequestedAt < NEXT_REQUEST_WAIT_MS)
        return;
      nextRequestedAt = null;
      if (hasFreshNextEpisode()) {
        playNextEpisode();
      } else {
        core.osd("Pick a stream for the next episode.");
        openEpisodeList(context, nextEpisode);
      }
      return;
    }
    if (!nextFetchInFlight && now - nextFetchStartedAt >= PREFETCH_FRESH_MS && isNearEnd(mpv.getNumber("time-pos"), creditsInterval, mpv.getNumber("duration"), PREFETCH_LEAD_SEC)) {
      prefetchNextEpisode(playbackRevision);
    }
  }
  function updateDeadStream() {
    const context = activePlaybackContext;
    if (!context || isReplacingPlayback)
      return false;
    const position = mpv.getNumber("time-pos");
    const duration = mpv.getNumber("duration");
    const ended = mpv.getFlag("eof-reached");
    const read = mpv.getNumber("demuxer-cache-time");
    if ((!ended || lastPosition === null) && isShortOfEnd(position, duration))
      lastPosition = position;
    if (ended && lastPosition === null && !read)
      lastPosition = 0;
    const brokenOff = lastPosition !== null && isShortOfEnd(read || lastPosition || 1, duration);
    if (deadStream && !deadStream.settled && (ended || !(read >= position))) {
      deadStream.position = lastPosition ?? deadStream.position;
      return true;
    }
    if (!ended) {
      if (brokenOff && !isShortOfEnd(position, duration) && position > 0)
        return true;
      lastPaused = mpv.getFlag("pause");
      deadStream = null;
      return false;
    }
    if (deadStream)
      return true;
    if (lastPosition === null || !brokenOff)
      return false;
    deadStream = { position: lastPosition, paused: lastPaused, streams: [], loaded: false, settled: false };
    overlayAction = null;
    applyOverlayState();
    savePlaybackProgress();
    if (reopenedAt !== null && Math.abs(lastPosition - reopenedAt) < REOPEN_PROGRESS_SEC) {
      offerOtherStreams(deadStream, context);
    } else {
      core.osd("Stream stopped. Getting a new link...");
      loadReplacement(deadStream, context);
    }
    return true;
  }
  async function loadReplacement(dead, context) {
    const store = (streams, loaded) => {
      dead.streams = streams;
      dead.loaded = loaded;
      if (dead === deadStream)
        mpv.command("script-message", [REOPEN_EVENT]);
    };
    try {
      const id = historyContextId(context);
      store(await loadStreams(context, id, (streams) => store(streams, false)), true);
    } catch (error) {
      logDebug("Popcorn: Replacement link failed:", formatError(error));
      store([], true);
    }
  }
  function reopenDeadStream() {
    const dead = deadStream;
    const context = activePlaybackContext;
    if (!dead || dead.settled || !context || isReplacingPlayback || pendingStart)
      return;
    const same = dead.streams.filter((stream2) => stream2.rawTitle === activeStreamRelease);
    const exact = same.find((stream2) => stream2.cached === true) ?? same[0];
    if (!exact && !dead.loaded)
      return;
    const stream = exact ?? pickNextStream(context, dead.streams);
    if (!stream) {
      offerOtherStreams(dead, context);
      return;
    }
    startStream({
      url: stream.url,
      releaseName: stream.rawTitle,
      ...stream.subtitleTracks ? { subtitleTracks: stream.subtitleTracks } : {},
      title: mpv.getString("media-title") || context.media.name,
      playbackContext: { ...context, resolution: stream.resolution }
    }, {
      dead,
      tracks: exact ? selectedTracks() : []
    });
  }
  function selectedTracks() {
    const external = mpv.getFlag("current-tracks/sub/external");
    return ["aid", ...external ? [] : ["sid"]].flatMap((name) => {
      const value = mpv.getString(name) || "";
      return /^(\d+|no)$/.test(value) ? [`${name}=${value}`] : [];
    });
  }
  function offerOtherStreams(dead, context) {
    dead.settled = true;
    core.osd("This stream stopped. Pick another one.");
    if (context.episode)
      openEpisodeList(context, context.episode);
    else
      showSidebar();
  }
  function ensureOverlayInitialized() {
    if (overlayHandlerRegistered)
      return;
    overlay.simpleMode();
    overlay.setStyle(OVERLAY_STYLE);
    overlay.onMessage("overlayAction", handleOverlayAction);
    overlayHandlerRegistered = true;
  }
  function applyOverlayState() {
    if (!windowReady)
      return;
    if (!overlayAction) {
      overlayInput.cancel();
      if (!overlayVisible)
        return;
      overlay.hide();
      overlay.setClickable(false);
      overlayVisible = false;
      overlayLabel = "";
      return;
    }
    const label = OVERLAY_LABELS[overlayAction];
    if (label !== overlayLabel) {
      overlay.setContent(renderOverlayButton(overlayAction, label));
      overlayLabel = label;
    }
    if (overlayVisible)
      return;
    overlay.show();
    overlayVisible = true;
  }
  function updateIntroOverlay() {
    if (!windowReady)
      return;
    const time = mpv.getNumber("time-pos");
    const duration = mpv.getNumber("duration");
    const action = getOverlayAction(time, { intro: introInterval, recap: recapInterval, credits: findCredits(time, duration) }, nextEpisode !== null && nextRequestedAt === null, duration);
    if (action === overlayAction)
      return;
    overlayAction = action;
    applyOverlayState();
  }
  function findCredits(time, duration) {
    if (!creditsSearch || !(duration > MIN_CREDITS_SEARCH_DURATION_SEC))
      return creditsInterval;
    const known = creditsInterval?.start ?? duration;
    creditsSearch.update(time, Math.min(known, duration - NEXT_EPISODE_TAIL_SEC) - CREDITS_SEARCH_SEC, known);
    const start = creditsSearch.start(known);
    return start === null ? creditsInterval : extendCredits(creditsInterval, start, duration);
  }
  async function loadSpeech(episode, release) {
    if (!isCompatibleSubtitleId(episode.id))
      return "";
    const found = subtitleCandidates(await json.getJson(buildOpenSubtitlesUrl("series", episode.id)), "OpenSubtitles", subtitleLanguage("English"), release, mpv.getNumber("container-fps"), episode).sort((a, b) => b.score - a.score);
    if (!found[0])
      return "";
    const reply = await http.get(found[0].url, { params: {}, headers: {}, data: {} });
    return reply.statusCode === 200 ? String(reply.text ?? "") : "";
  }
  function updateSubtitles() {
    if (!subtitles || !windowReady || isReplacingPlayback)
      return;
    try {
      subtitles.update();
    } catch {
      subtitles.dispose();
      subtitles = null;
    }
  }
  function handleTimePositionChanged() {
    if (updateDeadStream())
      return;
    updateSubtitles();
    updateNextEpisode();
    updateIntroOverlay();
    updatePlaybackMonitoring();
  }
  async function resolvePlaybackIntervals(revision) {
    const duration = mpv.getNumber("duration");
    const chapters = core.getChapters();
    const inFile = sanitizeSegments({
      intro: findChapterIntro(chapters),
      recap: findChapterRecap(chapters),
      credits: findChapterCredits(chapters, duration)
    }, duration);
    if (!isCurrentRequest(revision, playbackRevision))
      return;
    applySegments(inFile);
    updateIntroOverlay();
    if (inFile.intro && inFile.recap && inFile.credits)
      return;
    const context = activePlaybackContext;
    const episode = context?.episode;
    if (!context || !episode)
      return;
    if (!parseSkipSegments(preferences.get("skipSegments")))
      return;
    const none = { intro: null, recap: null, credits: null };
    const databases = [none, none, none];
    const store = (rank) => (part) => {
      if (!part || !isCurrentRequest(revision, playbackRevision))
        return;
      databases[rank] = sanitizeSegments(part, duration);
      applySegments(mergeSegments(inFile, databases));
    };
    await Promise.all([
      inFile.intro && inFile.credits ? null : loadAniSkipSegments(revision, context, episode, duration).then(store(0)),
      loadIntroDbSegments(revision, context.media.imdbId, episode).then(store(1)),
      loadTheIntroDbSegments(revision, context, episode, duration).then(store(2))
    ]);
  }
  function seekToSeconds(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0)
      return;
    const target = seconds + 0.5;
    try {
      mpv.set("time-pos", target);
      if (isShortOfEnd(target, mpv.getNumber("duration")))
        lastPosition = target;
    } catch (error) {
      logDebug("Popcorn: Seek failed:", formatError(error));
    }
  }
  function applySegments(found) {
    introInterval = found.intro;
    recapInterval = found.recap;
    creditsInterval = found.credits;
  }
  async function loadAniSkipSegments(revision, context, episode, duration) {
    try {
      const target = await anime.resolveEpisode(context, episode);
      if (!target || !isCurrentRequest(revision, playbackRevision))
        return null;
      const response = await http.get(`https://api.aniskip.com/v2/skip-times/${encodeURIComponent(target.malId)}/${target.episode}` + "?types=op&types=ed&episodeLength=0", { params: {}, headers: { Accept: "application/json" }, data: {} });
      if (response.statusCode < 200 || response.statusCode >= 300)
        return null;
      const data = safeJson(response.data ?? response.text);
      const runtime = Number.isFinite(duration) && duration > 0 ? duration : 0;
      return {
        intro: parseAniSkipInterval(data, "op", runtime),
        recap: null,
        credits: parseAniSkipInterval(data, "ed", runtime)
      };
    } catch (error) {
      logDebug("Popcorn: Skip interval lookup failed:", formatError(error));
      return null;
    }
  }
  async function loadIntroDbSegments(revision, imdbId, episode) {
    if (!isImdbId(imdbId) || !(episode.season >= 1) || !(episode.episode >= 1))
      return null;
    try {
      const data = await json.getJson(`https://api.introdb.app/segments?imdb_id=${encodeURIComponent(imdbId)}` + `&season=${encodeURIComponent(String(episode.season))}` + `&episode=${encodeURIComponent(String(episode.episode))}`);
      if (!isCurrentRequest(revision, playbackRevision))
        return null;
      return {
        intro: parseIntroDbSegment(data, "intro"),
        recap: parseIntroDbSegment(data, "recap"),
        credits: parseIntroDbSegment(data, "outro")
      };
    } catch (error) {
      logDebug("Popcorn: Segment lookup failed:", formatError(error));
      return null;
    }
  }
  async function loadTheIntroDbSegments(revision, context, episode, duration) {
    const runtime = Number.isFinite(duration) && duration > 0 ? duration : 0;
    const cut = runtime > 0 ? `&duration_ms=${Math.round(runtime * 1000)}` : "";
    try {
      for (const query of buildTheIntroDbQueries(context.media, episode, context.episodes)) {
        const response = await http.get(`https://api.theintrodb.org/v4/media?${query}${cut}&details=true`, { params: {}, headers: { Accept: "application/json" }, data: {} }).catch((error) => {
          if (typeof error?.statusCode === "number") {
            return error;
          }
          throw error;
        });
        if (!isCurrentRequest(revision, playbackRevision))
          return null;
        const data = safeJson(response.data ?? response.text);
        if (response.statusCode >= 200 && response.statusCode < 300) {
          return parseTheIntroDbSegments(data, runtime);
        }
        const unplaced = response.statusCode >= 500 || response.statusCode === 404 && data?.code === "no_submissions";
        if (!unplaced)
          return null;
      }
      return null;
    } catch (error) {
      logDebug("Popcorn: Segment lookup failed:", formatError(error));
      return null;
    }
  }
  function playingReleaseName() {
    try {
      return mpv.getString("filename") || "";
    } catch (error) {
      logDebug("Popcorn: Filename lookup failed:", formatError(error));
      return "";
    }
  }
  function playingTrackLanguage(track) {
    try {
      const tag = (mpv.getString(`current-tracks/${track}/lang`) || "").trim();
      return /^(und|undetermined|unknown)$/i.test(tag) ? "" : normalizeLanguage(tag);
    } catch (error) {
      logDebug("Popcorn: Track language lookup failed:", formatError(error));
      return "";
    }
  }
  async function loadStreams(context, id, onProgress) {
    const result = await loadEnabledAddonStreams(parseAddons(preferences.get("addons"), preferences.get("addonManifestUrl")), loadAddonManifest, async (addon) => parsePlayableStreams(await json.getJson(buildStremioStreamUrl(addon.manifestUrl, context.media.type, id))), { onProgress: (partial) => onProgress(partial.streams) });
    return result.streams;
  }
  async function prefetchNextEpisode(revision) {
    const context = activePlaybackContext;
    const next = nextEpisode;
    if (!context || !next)
      return;
    nextFetchInFlight = true;
    nextFetchStartedAt = Date.now();
    const store = (streams) => {
      if (!isCurrentRequest(revision, playbackRevision))
        return;
      const stream = pickNextStream(context, streams);
      if (!stream)
        return;
      prefetchedNextEpisode = buildNextEpisodeItem(context, next, stream);
      prefetchedNextEpisodeAt = Date.now();
    };
    try {
      store(await loadStreams(context, next.id, store));
    } catch (error) {
      logDebug("Popcorn: Next episode prefetch failed:", formatError(error));
    } finally {
      if (isCurrentRequest(revision, playbackRevision))
        nextFetchInFlight = false;
    }
  }
  function pickNextStream(context, streams) {
    return pickNextEpisodeStream(streams, {
      previousResolution: context.resolution || "",
      previousRelease: playingReleaseName(),
      showTitle: context.media.name,
      preferredAudio: playingTrackLanguage("audio") || parseLanguagePreference(preferences.get("preferredAudio")),
      preferredSubtitle: playingTrackLanguage("sub") || parseLanguagePreference(preferences.get("preferredSubtitle"))
    });
  }
  function buildNextEpisodeItem(context, next, stream) {
    return {
      url: stream.url,
      releaseName: stream.rawTitle,
      ...stream.subtitleTracks ? { subtitleTracks: stream.subtitleTracks } : {},
      title: `${context.media.name} · S${String(next.season).padStart(2, "0")}` + `E${String(next.episode).padStart(2, "0")} · ${next.name}`,
      playbackContext: {
        media: context.media,
        episode: next,
        episodes: context.episodes,
        resolution: stream.resolution
      }
    };
  }
  async function loadAddonManifest(addon) {
    const cached = addonManifests.get(addon.manifestUrl);
    if (cached)
      return cached;
    const manifest = json.getJson(addon.manifestUrl).then(parseAddonManifest).catch((error) => {
      addonManifests.delete(addon.manifestUrl);
      throw error;
    });
    addonManifests.set(addon.manifestUrl, manifest);
    return manifest;
  }
  async function uploadLocalHistory(state, history, remote) {
    const pending = pendingSimklUploads(state);
    const episodes = [];
    for (const show of pending) {
      const media = history.find((entry) => historyTitleId(entry) === show.id)?.media;
      if (!media)
        continue;
      const coordinates = show.episodes.flatMap((episode) => {
        const [season, number] = episode.split(":").map(Number);
        return Number.isInteger(season) && Number.isInteger(number) ? [{ season, episode: number }] : [];
      });
      episodes.push(...await anime.uploadEpisodes(media, coordinates));
    }
    if (episodes.length > 0)
      await simkl.upload(episodes);
    await uploadLocalResume(history, remote);
  }
  async function uploadLocalResume(history, remote) {
    const known = new Set(remote.filter((entry) => !entry.watched).map((entry) => `${entry.id}:${Math.round(entry.progress ?? 0)}`));
    const points = [];
    for (const entry of history) {
      const progress = getResumePercent(entry.progress, entry.watched);
      if (progress === null)
        continue;
      if (known.has(`${entry.id}:${Math.round(progress)}`))
        continue;
      const cour = entry.episode ? (await anime.uploadEpisodes(entry.media, [entry.episode])).flatMap((episode) => episode.malId ? [{ malId: episode.malId, episode: episode.episode }] : [])[0] ?? null : null;
      if (!cour && !isImdbId(entry.media.imdbId))
        continue;
      points.push({
        context: { media: entry.media, episode: entry.episode, episodes: [] },
        progress,
        cour
      });
    }
    await simkl.uploadResume(points);
  }
  function syncRemoteHistory() {
    const now = Date.now();
    if (historySyncInFlight || now - lastHistorySyncAt < HISTORY_SYNC_INTERVAL_MS)
      return;
    historySyncInFlight = true;
    lastHistorySyncAt = now;
    trakt.sync(watchHistory).then((synced) => simkl.sync(synced)).then(async (synced) => {
      const latestHistory = parseWatchHistory(preferences.get("watchHistory"));
      const merged = mergeWatchHistory(latestHistory, synced.history);
      const held = parseEpisodeWatchState(preferences.get("episodeWatchState"), merged);
      const stored = mergeSimklCours(applySimklWatchedPatches(synced.fullPull ? clearSimklWatched(held) : held, synced.watchedPatches), synced.watchedCours);
      const simklChains = await simkl.courChains(stored.simklCours);
      const placed = await anime.placeWatchedCours(stored.simklCours, merged, simklChains);
      const watchedState = addSimklWatchedEpisodes(stored, placed.patches);
      const history = applyWatchedMarks(mergeWatchHistory(merged, placed.entries), watchedState);
      watchHistory = history;
      episodeWatchState = watchedState;
      preferences.set("watchHistory", history);
      preferences.set("episodeWatchState", watchedState);
      synced.commit();
      preferences.sync();
      sidebar.postMessage(MESSAGE_NAMES.HistoryUpdated, {
        history,
        episodeWatchState: watchedState
      });
      await uploadLocalHistory(watchedState, history, [
        ...synced.remoteHistory,
        ...placed.entries
      ]);
    }).catch((error) => logDebug(`History sync failed: ${formatError(error)}`)).then(() => {
      historySyncInFlight = false;
      if (parseSimklState(preferences.get("simkl")).lastError) {
        lastHistorySyncAt = Date.now() - HISTORY_SYNC_INTERVAL_MS + HISTORY_SYNC_RETRY_MS;
      }
    });
  }
  function markPopcornWindowOpen(open) {
    if (global.getLabel() !== POPCORN_PLAYER_LABEL)
      return;
    preferences.set(POPCORN_WINDOW_OPEN, open);
    preferences.sync();
  }
  var overlayInput = createOverlayInput(() => {
    if (!windowReady || !overlayVisible || !overlayAction || !activePlaybackContext || isReplacingPlayback)
      return null;
    return { action: overlayAction, revision: playbackRevision, frame: core.window.frame };
  }, (action) => handleOverlayAction({ action }));
  input.onMouseDown(input.MOUSE, overlayInput.down, input.PRIORITY_HIGH);
  input.onMouseUp(input.MOUSE, overlayInput.up, input.PRIORITY_HIGH);
  input.onMouseDrag(input.MOUSE, overlayInput.cancel);
  prepareSplash();
  global.onMessage("showPopcornSidebar", toggleSidebar);
  event.on("iina.window-loaded", () => {
    sidebar.loadFile("ui/sidebar.html");
    ensureOverlayInitialized();
    overlay.setClickable(false);
    overlay.hide();
    sidebar.onMessage(MESSAGE_NAMES.PlayItem, playItem);
    sidebar.onMessage(MESSAGE_NAMES.SearchFocusChanged, (data) => {
      searchFocused = data?.focused === true;
      searchFocusRevision++;
    });
    sidebar.onMessage(MESSAGE_NAMES.SetMediaType, (data) => {
      const mediaType = parseMediaTypePreference(data?.mediaType);
      preferences.set("mediaType", mediaType);
      preferences.sync();
    });
    sidebar.onMessage(MESSAGE_NAMES.SetEpisodeOrder, (data) => {
      preferences.set("episodeOrder", parseEpisodeOrder(data?.episodeOrder));
      preferences.sync();
    });
    sidebar.onMessage(MESSAGE_NAMES.RemoveHistoryEntry, (data) => {
      const id = data?.id;
      if (typeof id !== "string" || !id)
        return;
      const storedHistory = parseWatchHistory(preferences.get("watchHistory"));
      episodeWatchState = parseEpisodeWatchState(preferences.get("episodeWatchState"), storedHistory);
      watchHistory = removeHistoryEntry(storedHistory, id);
      preferences.set("watchHistory", watchHistory);
      preferences.set("episodeWatchState", episodeWatchState);
      preferences.sync();
      sidebar.postMessage(MESSAGE_NAMES.HistoryUpdated, { history: watchHistory, episodeWatchState });
    });
    sidebar.onMessage(MESSAGE_NAMES.RequestConfiguration, () => {
      watchHistory = parseWatchHistory(preferences.get("watchHistory"));
      episodeWatchState = parseEpisodeWatchState(preferences.get("episodeWatchState"), watchHistory);
      sidebar.postMessage(MESSAGE_NAMES.Configuration, {
        addons: parseAddons(preferences.get("addons"), preferences.get("addonManifestUrl")),
        mediaType: parseMediaTypePreference(preferences.get("mediaType")),
        episodeOrder: parseEpisodeOrder(preferences.get("episodeOrder")),
        history: watchHistory,
        episodeWatchState,
        nowPlaying: nowPlayingState()
      });
      syncRemoteHistory();
    });
    windowReady = true;
    markPopcornWindowOpen(true);
    syncRemoteHistory();
    if (pendingShowSidebar) {
      pendingShowSidebar = false;
      showSidebarWithDelay();
    }
  });
  event.on("iina.window-main.changed", () => {
    if (windowReady)
      syncRemoteHistory();
  });
  event.on("mpv.file-loaded", () => {
    const path = mpv.getString("path") || "";
    isReplacingPlayback = false;
    reachedNaturalEof = false;
    deadStream = null;
    lastPosition = reopenedAt;
    if (path.includes(SPLASH_URL_MARKER)) {
      clearIntro();
      stopPlaybackMonitoring();
      activePlaybackContext = null;
      scrobbleStopSent = false;
      pendingResumePercent = null;
      setPlayerUIHidden(true);
      setWindowTitle("Popcorn");
      postNowPlaying();
      showSidebar();
      return;
    }
    clearIntro();
    postNowPlaying();
    restorePlayerOptions();
    setPlayerUIHidden(false);
    hideSidebar();
    startPlaybackMonitoring();
    if (pendingResumePercent !== null) {
      mpv.command("seek", [String(pendingResumePercent), "absolute-percent+exact"]);
      lastPosition = pendingResumePercent / 100 * mpv.getNumber("duration");
      pendingResumePercent = null;
    }
    activeCour = resolveActiveCour(playbackRevision);
    sendScrobble("start", mpv.getNumber("percent-pos"));
    const revision = playbackRevision;
    if (!activePlaybackContext)
      return;
    const { episode, episodes } = activePlaybackContext;
    nextEpisode = episode ? findNextEpisode(episodes, episode) : null;
    resolvePlaybackIntervals(revision);
    if (episode && parseSkipSegments(preferences.get("skipSegments"))) {
      const release = activeStreamRelease || playingReleaseName();
      creditsSearch = startCreditsSearch(() => loadSpeech(episode, release), (error) => logDebug("Popcorn: Could not read the picture:", formatError(error)));
    }
    const language = parseLanguagePreference(preferences.get("preferredSubtitle"));
    if (language) {
      try {
        subtitles = startSubtitleSearch(activePlaybackContext, language, activeStreamRelease || playingReleaseName(), parseAddons(preferences.get("addons"), preferences.get("addonManifestUrl")), loadAddonManifest, json, activeSubtitleTracks);
      } catch {
        logDebug("Popcorn: Subtitle lookup unavailable.");
      }
    }
  });
  event.on("mpv.pause.changed", () => {
    if (isReplacingPlayback || updateDeadStream())
      return;
    updateSubtitles();
    updateNextEpisode();
    updateIntroOverlay();
    if (mpv.getFlag("pause"))
      checkpointPlayback();
    else
      sendScrobble("start", mpv.getNumber("percent-pos"));
  });
  event.on("mpv.eof-reached.changed", () => {
    if (mpv.getFlag("eof-reached"))
      reachedNaturalEof = true;
  });
  event.on("mpv.time-pos.changed", handleTimePositionChanged);
  event.on("mpv.client-message", () => {
    openPendingStart();
    reopenDeadStream();
  });
  event.on("mpv.playback-restart", () => {
    if (!pauseWhenReopened || isReplacingPlayback)
      return;
    pauseWhenReopened = false;
    mpv.set("pause", true);
  });
  event.on("mpv.end-file", handleEndFile);
  event.on("iina.window-will-close", () => {
    stopPlaybackMonitoring();
    clearIntro();
    checkpointPlayback();
    deadStream = null;
    pendingStart = null;
    windowReady = false;
    sidebarVisible = false;
    searchFocused = false;
    searchFocusRevision++;
    activePlaybackContext = null;
    activeStreamUrl = "";
    activeStreamRelease = "";
    activeSubtitleTracks = undefined;
    scrobbleStopSent = false;
    pendingResumePercent = null;
    isReplacingPlayback = false;
    reachedNaturalEof = false;
    markPopcornWindowOpen(false);
  });
  logDebug("Popcorn: Main entry loaded");
  input.onKeyDown("Meta+v", () => {
    if (!windowReady || !isSidebarVisible() || !searchFocused)
      return false;
    const revision = searchFocusRevision;
    utils.exec("/usr/bin/pbpaste", []).then(({ status, stdout }) => {
      if (status !== 0 || typeof stdout !== "string" || !windowReady || !isSidebarVisible() || !searchFocused || revision !== searchFocusRevision)
        return;
      sidebar.postMessage(MESSAGE_NAMES.PasteSearchText, { text: stdout });
    }).catch(() => logDebug("Popcorn: Could not read clipboard for paste."));
    return true;
  }, input.PRIORITY_HIGH);
})();
