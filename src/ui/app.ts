import type { ConfigurationPayload, HistoryPayload, NowPlaying, ShowNextEpisodePayload } from "../shared/messages";
import type { AddonStreamLoadResult, AddonManifest, AddonStream, StremioAddon } from "../shared/addons";
import type { EpisodeWatchState, WatchHistoryEntry } from "../shared/history";
import type { Episode, EpisodeOrder, Media, MediaType, SizeOrder } from "../shared/stremio";

import { loadEnabledAddonStreams, parseAddonManifest, parseAddons } from "../shared/addons";
import {
    getResumePercent,
    historyTitleId,
    isEpisodeWatched,
    latestPerTitle,
    parseEpisodeWatchState,
    parseWatchHistory
} from "../shared/history";
import { MESSAGE_NAMES } from "../shared/messages";
import { filterStreamsToShow } from "../shared/stream-choice";
import { CLIENT_VERSION } from "../shared/version";
import {
    buildCinemetaPosterUrl,
    buildCinemetaSearchUrl,
    buildCinemetaSeriesUrl,
    buildCinemetaTrendingUrl,
    buildOpenSubtitlesUrl,
    buildStremioStreamUrl,
    buildStremioResourceUrl,
    getSearchableCatalogs,
    isCompatibleSubtitleId,
    isImdbId,
    isEpisodeAvailable,
    parseEnglishSubtitleAvailability,
    parseEpisodeOrder,
    parseMediaResponse,
    parseMediaMetadata,
    parseMediaTypePreference,
    parsePlayableStreams,
    serialEpisodes,
    sortEpisodes,
    uniqueEpisodes,
    sortStreamsForPlayback,
    groupStreamsByResolution,
    mergeMediaResults
} from "../shared/stremio";

type View =
    | { kind: "home"; query: string }
    | { kind: "history" }
    | { kind: "episodes"; media: Media; episodes: Episode[]; selectedSeason?: number }
    | { kind: "streams"; media: Media; episode?: Episode; episodes: Episode[] };

interface Elements {
    back: HTMLButtonElement;
    content: HTMLDivElement;
    error: HTMLDivElement;
    errorMessage: HTMLParagraphElement;
    loading: HTMLDivElement;
    movies: HTMLButtonElement;
    retry: HTMLButtonElement;
    searchClear: HTMLButtonElement;
    searchForm: HTMLFormElement;
    searchInput: HTMLInputElement;
    title: HTMLHeadingElement;
    tv: HTMLButtonElement;
}

let ui: Elements;
let blurredSearchSelection: Pick<HTMLInputElement, "value" | "selectionStart" | "selectionEnd"> | null = null;
let mediaType: MediaType = "movie";
/** A type switch not yet echoed back by the plugin; incoming configuration must not undo it. */
let pendingMediaType: MediaType | null = null;
let episodeOrder: EpisodeOrder = "oldest";
let addons: StremioAddon[] = [];
let nowPlaying: NowPlaying = { videoId: "", url: "", releaseName: "" };
let watchHistory: WatchHistoryEntry[] = [];
let episodeWatchState: EpisodeWatchState = parseEpisodeWatchState(null);
const seriesEpisodes = new Map<string, {
    at: number;
    details: Promise<{ media: Media; episodes: Episode[] } | null>;
}>();
/**
 * An episode list does not move often, but it does move: an episode airing today, or a date an
 * addon has since corrected, could not reach navigation until the sidebar was reloaded.
 */
const SERIES_EPISODES_TTL_MS = 10 * 60 * 1000;
let homeQuery = "";
let view: View = { kind: "home", query: "" };
let retryAction: (() => Promise<void>) | null = null;
let pendingConfigurationResolvers: Array<() => void> = [];
let activeRequest: AbortController | null = null;
const addonManifests = new Map<string, AddonManifest>();
/**
 * Lives outside the render so a repaint carrying a late addon keeps the sort the user chose.
 * Opening a stream list resets it.
 */
let streamSizeOrder: SizeOrder = "largest";

/**
 * Results paint as each addon answers, so this is only the point where a host counts as hung
 * rather than slow. It has to clear the worst honest case by a wide margin: an aggregating addon
 * fanning out to many providers for a single episode routinely runs past half a minute, and a
 * budget that cuts those off turned "slow" into "no streams at all" with a Retry that just
 * repeated the same failure.
 */
const STREAM_ADDON_TIMEOUT_MS = 45_000;
/** A manifest is one small document and is prefetched, so it gets a much tighter clock. */
const STREAM_MANIFEST_TIMEOUT_MS = 10_000;
/** Availability changes, so a revisit reuses stream results only this long. */
const STREAM_CACHE_TTL_MS = 60_000;
const STREAM_CACHE_CAPACITY = 20;

/**
 * Session cache for per-title addon stream results, oldest entry evicted first once full.
 * The clock is injectable so freshness and eviction are testable without waiting.
 */
export function createStreamCache(
    ttlMs: number,
    capacity: number,
    now: () => number
): {
    get(key: string): AddonStreamLoadResult | null;
    set(key: string, result: AddonStreamLoadResult): void;
    clear(): void;
} {
    const entries = new Map<string, { at: number; result: AddonStreamLoadResult }>();
    return {
        get(key: string): AddonStreamLoadResult | null {
            const entry = entries.get(key);
            if (!entry) return null;
            if (now() - entry.at >= ttlMs) {
                entries.delete(key);
                return null;
            }
            return entry.result;
        },
        set(key: string, result: AddonStreamLoadResult): void {
            entries.delete(key);
            entries.set(key, { at: now(), result });
            while (entries.size > capacity) {
                const oldest = entries.keys().next().value;
                if (oldest === undefined) break;
                entries.delete(oldest);
            }
        },
        clear(): void {
            entries.clear();
        }
    };
}

const streamCache = createStreamCache(STREAM_CACHE_TTL_MS, STREAM_CACHE_CAPACITY, Date.now);
let addonsSignature = "";

export function replaceRequest(previous: AbortController | null): AbortController {
    previous?.abort();
    return new AbortController();
}

export function mergeSettledCatalogResults(
    results: PromiseSettledResult<Media[]>[]
): { items: Media[]; failedSources: number; successfulSources: number } {
    const groups = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    return {
        items: mergeMediaResults(groups),
        failedSources: results.length - groups.length,
        successfulSources: groups.length
    };
}

export function getProgressDisplay(
    progress: number | null,
    watched: boolean
): { percent: number; label: string } | null {
    if (watched || progress === null || progress < 5 || progress >= 90) return null;
    const percent = Math.round(progress);
    return { percent, label: `${percent}% watched` };
}

export function getEpisodeOrderLabel(order: EpisodeOrder): string {
    return order === "newest" ? "Newest First" : "Oldest First";
}

export function getEpisodeOrderButtonId(order: EpisodeOrder): string {
    return `episode-order-${order}`;
}

export function getSizeSortControl(
    order: SizeOrder
): { label: string; next: SizeOrder } {
    return order === "largest"
        ? { label: "Largest File", next: "smallest" }
        : { label: "Smallest File", next: "largest" };
}

/** Zero answers means either nothing enabled or everything unreachable; those need different words. */
export function streamLoadErrorMessage(enabledCount = addons.filter((addon) => addon.enabled).length): string {
    return enabledCount === 0
        ? "Enable a stream addon in IINA Settings → Plugins → Popcorn for IINA."
        : "No stream addon answered in time. They can be slow; try again.";
}

export function initApp(): void {
    iina.onMessage(MESSAGE_NAMES.Configuration, (data) => {
        applyConfiguration(data);
        const resolvers = pendingConfigurationResolvers;
        pendingConfigurationResolvers = [];
        resolvers.forEach((resolve) => resolve());
    });
    iina.onMessage(MESSAGE_NAMES.HistoryUpdated, (data) => {
        const payload = data as HistoryPayload;
        watchHistory = parseWatchHistory(payload?.history);
        episodeWatchState = parseEpisodeWatchState(payload?.episodeWatchState, watchHistory);
        if (view.kind === "history") renderHistory();
        else if (view.kind === "episodes") {
            const current = view;
            const scrollTop = ui.content.scrollTop;
            renderEpisodes(current.media, current.episodes, undefined, current.selectedSeason);
            ui.content.scrollTop = scrollTop;
        } else refreshHomeStrip();
    });
    iina.onMessage(MESSAGE_NAMES.NowPlaying, (data) => {
        nowPlaying = parseNowPlaying(data);
        // Playback starting is what the press was waiting for.
        settlePendingPlayback();
        // Repaint the marks in place. Rebuilding the list would throw away the tier the viewer
        // has open and the position they are scrolled to, for a one-class change.
        applyPlayingMarks();
    });
    iina.onMessage(MESSAGE_NAMES.PasteSearchText, (data) => {
        const selection = blurredSearchSelection;
        blurredSearchSelection = null;
        if (ui) pasteSearchText(ui.searchInput, (data as { text?: unknown })?.text, selection ?? undefined);
    });
    iina.onMessage(MESSAGE_NAMES.ShowNextEpisode, (data) => {
        const payload = data as ShowNextEpisodePayload;
        if (!payload?.media || !payload?.episode || !Array.isArray(payload?.episodes)) {
            return;
        }
        void loadStreams(payload.media, payload.episode, payload.episodes);
    });

    document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.dataset.version = CLIENT_VERSION;
        ui = {
            back: element("back-btn"),
            content: element("content"),
            error: element("error-state"),
            errorMessage: element("error-message"),
            loading: element("loading"),
            movies: element("movies-btn"),
            retry: element("retry-btn"),
            searchClear: element("search-clear"),
            searchForm: element("search-form"),
            searchInput: element("search-input"),
            title: element("section-title"),
            tv: element("tv-btn")
        };

        ui.searchForm.addEventListener("submit", (event) => {
            event.preventDefault();
            void loadHome(ui.searchInput.value.trim());
        });
        ui.searchInput.addEventListener("input", updateSearchClear);
        const reportSearchFocus = () => iina.postMessage(MESSAGE_NAMES.SearchFocusChanged, {
            focused: document.activeElement === ui.searchInput
        });
        const rememberSearchSelection = () => {
            const input = ui.searchInput;
            if (document.hasFocus() && document.activeElement === input) {
                blurredSearchSelection = {
                    value: input.value, selectionStart: input.selectionStart, selectionEnd: input.selectionEnd
                };
            }
        };
        // Capture while the editor is active: by window blur WebKit can already report range 0.
        ui.searchInput.addEventListener("select", rememberSearchSelection);
        ui.searchInput.addEventListener("input", rememberSearchSelection);
        ui.searchInput.addEventListener("keyup", rememberSearchSelection);
        ui.searchInput.addEventListener("click", rememberSearchSelection);
        ui.searchInput.addEventListener("focus", reportSearchFocus);
        ui.searchInput.addEventListener("blur", () => {
            // WebKit also reports native window blur here, with this input still active.
            if (document.activeElement !== ui.searchInput) blurredSearchSelection = null;
            reportSearchFocus();
        });
        // A native focus loss (e.g. Raycast's panel) leaves DOM focus on the search input.
        window.addEventListener("blur", reportSearchFocus);
        // A real user click/focus return invalidates the old selection.
        window.addEventListener("focus", () => { blurredSearchSelection = null; });
        ui.searchClear.addEventListener("click", () => {
            ui.searchInput.value = "";
            updateSearchClear();
            ui.searchInput.focus();
            // Only reload when a search was actually showing; typing then clearing without
            // submitting should not throw away the browse results already on screen.
            if (homeQuery) void loadHome("");
        });
        ui.movies.addEventListener("click", () => switchType("movie"));
        ui.tv.addEventListener("click", () => switchType("series"));
        ui.back.addEventListener("click", () => void goBack());
        ui.retry.addEventListener("click", () => retryAction && void retryAction());

        updateTypeButtons();
        void refreshConfiguration().then(() => loadHome(""));
    });
}

/** DOM focus survives IINA's native responder reset; a plain focus() is therefore a no-op. */
export function restoreSearchFocus(input: HTMLInputElement): void {
    if (input.ownerDocument.activeElement !== input) return;
    const { selectionStart, selectionEnd, selectionDirection } = input;
    input.blur();
    input.focus({ preventScroll: true });
    if (selectionStart !== null && selectionEnd !== null) {
        input.setSelectionRange(selectionStart, selectionEnd, selectionDirection ?? undefined);
    }
}

export function pasteSearchText(
    input: HTMLInputElement,
    text: unknown,
    selection?: Pick<HTMLInputElement, "value" | "selectionStart" | "selectionEnd">
): void {
    if (typeof text !== "string" || input.ownerDocument.activeElement !== input) return;
    restoreSearchFocus(input);
    // The key-window reset can collapse the DOM range to zero. Use the range captured before
    // Raycast opened, but only while the same text/control is still selected.
    if (selection?.value === input.value && selection.selectionStart !== null && selection.selectionEnd !== null) {
        input.setSelectionRange(selection.selectionStart, selection.selectionEnd);
    }
    input.setRangeText(text, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
}

function applyConfiguration(data: unknown): void {
    const payload = data as ConfigurationPayload;
    addons = parseAddons(payload?.addons);
    // A changed addon set can surface different streams, so results the old set produced must
    // not be served; an unchanged set keeps the cache, since configuration refreshes often.
    const signature = JSON.stringify(addons.map((addon) => [addon.manifestUrl, addon.enabled]));
    if (signature !== addonsSignature) {
        addonsSignature = signature;
        streamCache.clear();
        // Warm the manifest cache while the user browses, so opening a title never waits on a
        // manifest round trip before the stream request can even start. Failures stay
        // uncached and simply retry when a stream list actually needs the manifest.
        for (const addon of addons) {
            if (!addon.enabled) continue;
            void loadAddonManifest(addon, new AbortController().signal).catch(() => {});
        }
    }
    // Setting the type and requesting configuration are separate messages, so a reply can arrive
    // still carrying the old type. Hold the local choice until the plugin reports it back, or
    // switching type during a search would silently flip straight back.
    const incoming = parseMediaTypePreference(payload?.mediaType);
    if (pendingMediaType === null || incoming === pendingMediaType) {
        pendingMediaType = null;
        mediaType = incoming;
    }
    episodeOrder = parseEpisodeOrder(payload?.episodeOrder);
    watchHistory = parseWatchHistory(payload?.history);
    episodeWatchState = parseEpisodeWatchState(payload?.episodeWatchState, watchHistory);
    nowPlaying = parseNowPlaying(payload?.nowPlaying);
    updateTypeButtons();
}

/** The player is a separate process; treat what it reports like any other untrusted input. */
export function parseNowPlaying(value: unknown): NowPlaying {
    const item = value as Partial<NowPlaying> | undefined;
    return {
        videoId: typeof item?.videoId === "string" ? item.videoId : "",
        url: typeof item?.url === "string" ? item.url : "",
        releaseName: typeof item?.releaseName === "string" ? item.releaseName : ""
    };
}

/** What to mark in a stream list, all empty unless the player is on this very episode. */
export function playingStream(playing: NowPlaying, videoId: string): NowPlaying {
    return videoId !== "" && playing.videoId === videoId
        ? playing
        : { videoId: "", url: "", releaseName: "" };
}

/**
 * A debrid addon mints a new URL for the same file on every request, so a list loaded after
 * playback started matches on the release name instead.
 */
export function isPlayingStream(
    stream: { url: string; rawTitle: string },
    playing: NowPlaying
): boolean {
    if (playing.videoId === "") return false;
    return (playing.url !== "" && stream.url === playing.url) ||
        (playing.releaseName !== "" && stream.rawTitle === playing.releaseName);
}

/** Video id of the list on screen, empty when the view is not a stream list. */
function viewVideoId(): string {
    return view.kind === "streams"
        ? view.episode?.id || mediaIdentity(view.media)
        : "";
}

/**
 * Rows carry only their release name, never their URL: a stream URL can hold private debrid
 * credentials and has no business sitting in the DOM.
 */
/**
 * A press that has been sent to the player but has not started playing yet. A debrid link has to
 * be minted and the file opened before the first frame, which is seconds of a list that looks
 * like nothing happened - and an impatient second press starts the whole thing again.
 */
export interface PendingPlayback {
    /** What was sent. Never written into the DOM: a debrid URL carries private credentials. */
    url: string;
    releaseName: string;
    startedAt: number;
}

/** Long enough for a debrid link and a slow open, short enough not to spin forever. */
export const PLAYBACK_START_TIMEOUT_MS = 60_000;

/**
 * Whether a press is still waiting. It stops waiting when the player reports it playing, when it
 * reports something else entirely - a press the viewer replaced, or playback they started
 * elsewhere - and when it has waited longer than a start can reasonably take.
 */
export function getPendingPlayback(
    pending: PendingPlayback | null,
    nowPlayingUrl: string,
    now: number
): PendingPlayback | null {
    if (!pending) return null;
    if (nowPlayingUrl !== "" && nowPlayingUrl === pending.url) return null;
    if (nowPlayingUrl !== "" && nowPlayingUrl !== pending.url) return null;
    return now - pending.startedAt >= PLAYBACK_START_TIMEOUT_MS ? null : pending;
}

/** The row a press is waiting on, matched the way the playing mark is: by release name. */
export function isPendingStream(
    stream: { url: string; rawTitle: string },
    pending: PendingPlayback | null
): boolean {
    if (!pending) return false;
    return stream.url === pending.url ||
        (pending.releaseName !== "" && stream.rawTitle === pending.releaseName);
}

let pendingPlayback: PendingPlayback | null = null;
let pendingPlaybackTimer = 0;

function beginPendingPlayback(stream: { url: string; rawTitle: string }): void {
    pendingPlayback = {
        url: stream.url,
        releaseName: stream.rawTitle,
        startedAt: Date.now()
    };
    window.clearTimeout(pendingPlaybackTimer);
    // One shot, cleared the moment playback is reported; a start that never happens must not
    // leave the row waiting for the rest of the session.
    pendingPlaybackTimer = window.setTimeout(settlePendingPlayback, PLAYBACK_START_TIMEOUT_MS);
    applyPendingMarks();
}

function settlePendingPlayback(): void {
    const next = getPendingPlayback(pendingPlayback, nowPlaying.url, Date.now());
    if (next === pendingPlayback) return;
    pendingPlayback = next;
    window.clearTimeout(pendingPlaybackTimer);
    applyPendingMarks();
}

function applyPendingMarks(): void {
    for (const row of ui.content.querySelectorAll<HTMLElement>(".srow")) {
        const release = row.dataset.release || "";
        const waiting = pendingPlayback !== null &&
            pendingPlayback.releaseName !== "" &&
            release === pendingPlayback.releaseName;
        row.classList.toggle("srow--starting", waiting);
        if (waiting) row.setAttribute("aria-busy", "true");
        else row.removeAttribute("aria-busy");
    }
}

function applyPlayingMarks(): void {
    const playing = playingStream(nowPlaying, viewVideoId());
    for (const row of ui.content.querySelectorAll<HTMLElement>(".srow")) {
        const release = row.dataset.release || "";
        const isPlaying = playing.releaseName !== "" && release === playing.releaseName;
        row.classList.toggle("srow--playing", isPlaying);
        if (isPlaying) row.setAttribute("aria-current", "true");
        else row.removeAttribute("aria-current");
    }
}

function refreshConfiguration(): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timeout);
            pendingConfigurationResolvers = pendingConfigurationResolvers.filter((item) => item !== finish);
            resolve();
        };
        const timeout = window.setTimeout(finish, 1000);
        pendingConfigurationResolvers.push(finish);
        iina.postMessage(MESSAGE_NAMES.RequestConfiguration, {});
    });
}

function element<T extends HTMLElement>(id: string): T {
    const value = document.getElementById(id);
    if (!value) throw new Error(`Missing element: ${id}`);
    return value as T;
}

function switchType(type: MediaType): void {
    if (mediaType === type && view.kind === "home") return;
    mediaType = type;
    pendingMediaType = type;
    updateTypeButtons();
    iina.postMessage(MESSAGE_NAMES.SetMediaType, { mediaType });
    // Keep whatever was searched: switching type is usually "same title, other kind",
    // so re-run the query against the new type rather than throwing it away.
    void loadHome(ui.searchInput.value.trim());
}

function updateTypeButtons(): void {
    ui.movies.classList.toggle("active", mediaType === "movie");
    ui.tv.classList.toggle("active", mediaType === "series");
}

function updateSearchClear(): void {
    ui.searchClear.classList.toggle("hidden", ui.searchInput.value.length === 0);
}

async function loadHome(query: string): Promise<void> {
    const request = replaceRequest(activeRequest);
    activeRequest = request;
    homeQuery = query;
    view = { kind: "home", query };
    ui.searchInput.value = query;
    updateSearchClear();
    ui.back.classList.add("hidden");
    ui.title.textContent = query ? "Search Results" : watchHistory.length > 0 ? "Browse" : "Trending";
    setLoading("grid");
    retryAction = () => loadHome(query);

    try {
        if (!query) {
            const items = parseMediaResponse(await fetchJson(
                buildCinemetaTrendingUrl(mediaType),
                request.signal
            ));
            if (request.signal.aborted) return;
            renderMedia(items, query);
            return;
        }
        const result = await searchCatalogs(query, request.signal);
        if (request.signal.aborted) return;
        if (result.successfulSources === 0) {
            throw new Error("Could not search any catalog.");
        }
        renderMedia(result.items, query, result.failedSources);
    } catch (error) {
        if (!request.signal.aborted) showError(readError(error, "Could not load Cinemeta."));
    }
}

async function searchCatalogs(
    query: string,
    signal: AbortSignal
): Promise<{ items: Media[]; failedSources: number; successfulSources: number }> {
    await refreshConfiguration();
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const enabledAddons = addons.filter((addon) => addon.enabled);
    const [cinemetaResults, manifestResults] = await Promise.all([
        Promise.allSettled([
            fetchJson(buildCinemetaSearchUrl(mediaType, query), signal).then(parseMediaResponse)
        ]),
        Promise.allSettled(enabledAddons.map(async (addon) => ({
            addon,
            manifest: await loadAddonManifest(addon, signal)
        })))
    ]);
    const sources = manifestResults.flatMap((result) => result.status === "fulfilled"
        ? getSearchableCatalogs(result.value.manifest, mediaType).map((catalog) => ({
            addon: result.value.addon,
            catalog
        }))
        : []
    );
    const catalogResults = await Promise.allSettled(sources.map(({ addon, catalog }) => (
        fetchJson(buildStremioResourceUrl(
            addon.manifestUrl,
            "catalog",
            catalog.type,
            catalog.id,
            { search: query }
        ), signal).then((value) => parseMediaResponse(value, { manifestUrl: addon.manifestUrl }))
    )));
    const result = mergeSettledCatalogResults([...cinemetaResults, ...catalogResults]);
    return {
        ...result,
        failedSources: result.failedSources + manifestResults.filter((item) => item.status === "rejected").length
    };
}

async function loadAddonManifest(addon: StremioAddon, signal: AbortSignal): Promise<AddonManifest> {
    const cached = addonManifests.get(addon.manifestUrl);
    if (cached) return cached;
    const manifest = parseAddonManifest(await fetchJson(addon.manifestUrl, signal));
    addonManifests.set(addon.manifestUrl, manifest);
    return manifest;
}

async function loadMediaDetails(
    media: Media,
    signal: AbortSignal
): Promise<{ media: Media; episodes: Episode[]; metadataAvailable: boolean }> {
    const sourceUrl = media.sourceManifestUrl || "";
    const providerId = media.providerId || media.id;
    const providerType = media.providerType || media.type;
    if (!sourceUrl || sourceUrl.includes("v3-cinemeta.strem.io")) {
        if (media.type === "movie") return { media, episodes: [], metadataAvailable: true };
        const value = await fetchJson(buildCinemetaSeriesUrl(media.imdbId || providerId), signal);
        const details = parseMediaMetadata(value, { manifestUrl: sourceUrl }, media);
        return { ...details, metadataAvailable: true };
    }

    const addon = addons.find((item) => item.manifestUrl === sourceUrl) || {
        name: media.name,
        manifestUrl: sourceUrl,
        enabled: true
    };
    const manifest = await loadAddonManifest(addon, signal);
    if (manifest.resources.includes("meta")) {
        const value = await fetchJson(buildStremioResourceUrl(
            sourceUrl,
            "meta",
            providerType,
            providerId
        ), signal);
        const details = parseMediaMetadata(value, { manifestUrl: sourceUrl }, media);
        return { ...details, metadataAvailable: true };
    }
    if (media.type === "movie") return { media, episodes: [], metadataAvailable: true };
    if (!isImdbId(media.imdbId)) return { media, episodes: [], metadataAvailable: false };
    const value = await fetchJson(buildCinemetaSeriesUrl(media.imdbId), signal);
    const details = parseMediaMetadata(value, { manifestUrl: sourceUrl }, media);
    return { ...details, metadataAvailable: true };
}

async function loadEpisodes(media: Media, season?: number): Promise<void> {
    const request = replaceRequest(activeRequest);
    activeRequest = request;
    ui.back.classList.remove("hidden");
    ui.title.textContent = media.name;
    setLoading("episodes");
    retryAction = () => loadEpisodes(media, season);

    try {
        const details = await loadMediaDetails(media, request.signal);
        if (request.signal.aborted) return;
        if (!details.metadataAvailable) {
            renderEmpty("Episode metadata unavailable.");
            return;
        }
        renderEpisodes(details.media, details.episodes, undefined, season);
    } catch (error) {
        if (!request.signal.aborted) showError(readError(error, "Could not load episodes."));
    }
}

async function loadMovie(media: Media): Promise<void> {
    const request = replaceRequest(activeRequest);
    activeRequest = request;
    ui.back.classList.remove("hidden");
    ui.title.textContent = media.name;
    setLoading();
    retryAction = () => loadMovie(media);
    try {
        const details = await loadMediaDetails(media, request.signal);
        if (!request.signal.aborted) await loadStreams(details.media);
    } catch (error) {
        if (!request.signal.aborted) showError(readError(error, "Could not load metadata."));
    }
}

async function loadStreams(
    media: Media,
    episode?: Episode,
    episodes: Episode[] = []
): Promise<void> {
    const request = replaceRequest(activeRequest);
    activeRequest = request;
    view = { kind: "streams", media, episode, episodes };
    ui.back.classList.remove("hidden");
    ui.title.textContent = episode ? formatEpisodeTitle(media, episode) : media.name;
    setLoading("rows");
    retryAction = () => loadStreams(media, episode, episodes);

    try {
        await refreshConfiguration();
        if (request.signal.aborted) return;
        const videoId = episode?.id || media.imdbId || media.providerId || media.id;
        const cacheKey = `${media.type}:${videoId}`;
        const cached = streamCache.get(cacheKey);
        // Subtitles only feed the summary badge, so they load beside the streams instead of
        // ahead of them; the list must not wait on a second provider.
        const subtitlesPending = isCompatibleSubtitleId(videoId)
            ? fetchJson(buildOpenSubtitlesUrl(media.type, videoId), request.signal)
                .then(parseEnglishSubtitleAvailability)
                .catch(() => null)
            : null;
        streamSizeOrder = "largest";
        const result: AddonStreamLoadResult = cached ?? await loadEnabledAddonStreams(
            addons,
            (addon) => loadAddonManifest(addon, request.signal),
            async (addon) => parsePlayableStreams(await fetchJson(
                buildStremioStreamUrl(addon.manifestUrl, media.type, videoId),
                request.signal
            )),
            {
                timeoutMs: STREAM_ADDON_TIMEOUT_MS,
                manifestTimeoutMs: STREAM_MANIFEST_TIMEOUT_MS,
                // Whatever has answered goes on screen now; the rest fills in behind it. An empty
                // tick is skipped so a first addon that fails cannot flash "no streams" over a
                // list that is still arriving.
                onProgress: (partial) => {
                    if (request.signal.aborted || partial.streams.length === 0) return;
                    renderStreams(
                        media,
                        episode,
                        episodes,
                        partial.streams,
                        partial.failedAddons,
                        subtitlesPending
                    );
                }
            }
        ).then((loaded) => {
            // A total failure stays uncached so Retry actually retries.
            if (loaded.successfulAddons > 0) streamCache.set(cacheKey, loaded);
            return loaded;
        });
        if (request.signal.aborted) return;
        if (result.successfulAddons === 0) {
            throw new Error(streamLoadErrorMessage());
        }
        renderStreams(
            media,
            episode,
            episodes,
            result.streams,
            result.failedAddons,
            subtitlesPending
        );
    } catch (error) {
        if (!request.signal.aborted) showError(readError(error, "Could not load streams."));
    }
}

async function goBack(): Promise<void> {
    if (view.kind === "episodes") {
        await loadHome(homeQuery);
    } else if (view.kind === "streams" && view.episode) {
        // The episode that was opened names the season to return to, so going back does not
        // snap to whichever season the default would have picked.
        await loadEpisodes(view.media, view.episode.season);
    } else if (view.kind === "streams") {
        await loadHome(homeQuery);
    } else if (view.kind === "history") {
        await loadHome(homeQuery);
    }
}

function renderMedia(items: Media[], query: string, failedSources = 0): void {
    if (items.length === 0) {
        renderEmpty("No titles found.");
        return;
    }
    const fragment = document.createDocumentFragment();
    if (failedSources > 0) fragment.appendChild(addonWarning(failedSources, "catalog"));
    if (!query && watchHistory.length > 0) {
        // Like the strip, only there while history is.
        const history = historySection(continueWatching(), true);
        const heading = contentHeading("Trending");
        heading.dataset.historyChrome = "";
        fragment.append(history, heading);
    }
    fragment.appendChild(mediaGrid(items.map((media) => mediaCard(
        media,
        media.name,
        media.releaseInfo,
        () => {
            if (media.type === "series") void loadEpisodes(media);
            else void loadMovie(media);
        },
        isWatched(mediaIdentity(media)),
        null
    ))));
    showContent(fragment);
}

function renderHistory(): void {
    view = { kind: "history" };
    ui.back.classList.remove("hidden");
    ui.title.textContent = "Recently Watched";
    retryAction = null;
    if (watchHistory.length === 0) {
        renderEmpty("Nothing watched yet.");
        return;
    }
    showContent(historySection(latestPerTitle(watchHistory), false));
}

/**
 * One card per title, each with something left to do: an episode or film part way through, or a
 * show whose last episode is finished and whose next one is still ahead. A finished film has
 * nothing to continue, so it waits in See all.
 */
function continueWatching(): WatchHistoryEntry[] {
    return latestPerTitle(watchHistory).filter((entry) =>
        Boolean(entry.episode) || getResumePercent(entry.progress, entry.watched) !== null);
}

/**
 * The episode list is not in history, so a finished show cannot name its next episode here
 * without a lookup per card. Opening the show does it instead: the episode view already lands
 * on the first unwatched episode.
 */
function isUpNext(entry: WatchHistoryEntry): boolean {
    return Boolean(entry.episode) && getResumePercent(entry.progress, entry.watched) === null;
}

/** How many cards the home strip holds. See all carries the rest. */
const HOME_HISTORY_CARDS = 6;

interface HomeStrip {
    section: HTMLElement;
    key: string;
    fill(): void;
}

/** The live Continue Watching strip, if the home view is currently showing one. */
let homeStrip: HomeStrip | null = null;

function historySection(entries: WatchHistoryEntry[], home: boolean): HTMLElement {
    const section = document.createElement("section");
    section.className = "history-section";
    if (!home) {
        section.appendChild(mediaGrid(entries.map((entry) => historySlot(entry, false))));
        return section;
    }
    section.appendChild(contentHeading("Continue Watching", renderHistory));
    const grid = mediaGrid([]);
    section.appendChild(grid);

    let next = 0;
    // A card whose show turns out to have nothing airing leaves, and the title behind it takes
    // the free space, so the strip stays six wide as long as there are titles to fill it.
    const fill = (): void => {
        while (grid.childElementCount < HOME_HISTORY_CARDS && next < entries.length) {
            const entry = entries[next];
            next += 1;
            // A title removed since this snapshot was taken must not come back from it.
            if (!watchHistory.some((item) => item.id === entry.id)) continue;
            const upNext = isUpNext(entry);
            const slot = historySlot(entry, upNext);
            grid.appendChild(slot);
            if (upNext) void resolveUpNext(entry, slot).then(fill);
        }
    };
    fill();
    // Only exists because history is non-empty, so it goes when the last entry is removed.
    section.dataset.historyChrome = "";
    homeStrip = { section, key: homeStripKey(entries, episodeWatchState), fill };
    return section;
}

function historySlot(entry: WatchHistoryEntry, upNext: boolean): HTMLElement {
    // See all is a record of what was watched, so the watched mark stays there; the home strip
    // is a list of things to do, where it would only read as already handled.
    const episode = entry.episode;
    return removableSlot(entry, mediaCard(
        entry.media,
        entry.media.name,
        !episode
            ? entry.media.releaseInfo
            : upNext
                ? `After S${pad(episode.season)}E${pad(episode.episode)}`
                : `S${pad(episode.season)}E${pad(episode.episode)} · ${episode.name}`,
        () => upNext ? void loadEpisodes(entry.media) : void openHistoryEntry(entry),
        upNext ? false : entry.watched,
        upNext ? null : entry.progress
    ));
}

/**
 * What a Continue Watching card should offer. An unfinished checkpoint resumes its own episode;
 * otherwise the target is the first available episode the watched set does not hold, which is
 * the boundary the episode view already lands on. Asking for "the episode after the one history
 * happens to carry" instead moved the card backwards when an older episode was rewatched, and
 * answered E4 for a title watched up to E3 with E2 still missing.
 */
export function resolveUpNextEpisode(
    entry: WatchHistoryEntry,
    episodes: Episode[],
    watched: (episode: Episode) => boolean,
    available: (episode: Episode) => boolean = isEpisodeAvailable
): { episode: Episode; resume: boolean } | null {
    const current = entry.episode;
    if (!current) return null;
    const ordered = uniqueEpisodes(serialEpisodes(episodes, current));
    if (getResumePercent(entry.progress, entry.watched) !== null) {
        const same = ordered.find(
            (episode) => episode.season === current.season && episode.episode === current.episode
        );
        if (same && !watched(same)) return { episode: same, resume: true };
    }
    const next = ordered.find((episode) => available(episode) && !watched(episode));
    return next ? { episode: next, resume: false } : null;
}

/**
 * A card offering the next episode has to mean it, and history carries no episode list to check
 * against. So the strip paints first, then each up-next card names the episode that actually
 * exists and has aired - or drops out, because the show has nothing left to watch right now.
 * A lookup that fails leaves the card as it was rather than removing something watchable.
 */
async function resolveUpNext(entry: WatchHistoryEntry, slot: HTMLElement): Promise<void> {
    const current = entry.episode;
    if (!current) return;
    const details = await loadSeriesEpisodes(entry.media);
    // A lookup that failed says nothing about the show, so the card stays as it is.
    if (!details || !slot.isConnected) return;
    // An answer with no episodes in it does say something: there is no such series to continue.
    // A cour once placed as its own show left a card on an id the metadata has never had -
    // no poster, no episodes, and a label that could never resolve to anything playable.
    if (details.episodes.length === 0) {
        slot.remove();
        refillHomeStrip();
        return;
    }
    const target = resolveUpNextEpisode(entry, details.episodes, (episode) => isEpisodeWatched(
        episodeWatchState,
        details.media,
        episode,
        watchHistory
    ));
    if (!target) {
        slot.remove();
        refillHomeStrip();
        return;
    }
    const next = target.episode;
    slot.replaceWith(removableSlot(entry, mediaCard(
        entry.media,
        entry.media.name,
        `${target.resume ? "Resume" : "Next"} · S${pad(next.season)}E${pad(next.episode)} · ${next.name}`,
        () => void loadStreams(details.media, next, details.episodes),
        false,
        target.resume ? entry.progress : null
    )));
}

/** The strip rebuilds on every return to home, and an episode list does not move that often. */
function loadSeriesEpisodes(media: Media): Promise<{ media: Media; episodes: Episode[] } | null> {
    const key = mediaIdentity(media);
    const cached = seriesEpisodes.get(key);
    if (cached && Date.now() - cached.at < SERIES_EPISODES_TTL_MS) return cached.details;
    const details = loadMediaDetails(media, new AbortController().signal)
        .then((loaded) => ({ media: loaded.media, episodes: loaded.episodes }))
        .catch(() => {
            // Forget the failure so the next render tries again instead of inheriting it.
            seriesEpisodes.delete(key);
            return null;
        });
    seriesEpisodes.set(key, { at: Date.now(), details });
    return details;
}

/**
 * The card itself is a button, so the remove control cannot nest inside it; it rides alongside
 * in a positioned slot instead.
 */
function removableSlot(entry: WatchHistoryEntry, card: HTMLButtonElement): HTMLElement {
    const slot = document.createElement("div");
    slot.className = "card-slot";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "card-remove";
    remove.textContent = "×";
    remove.title = `Remove ${entry.media.name} from Recently Watched`;
    remove.setAttribute("aria-label", remove.title);
    remove.setAttribute("data-clickable", "");
    remove.addEventListener("click", () => removeFromHistory(entry, slot));
    slot.append(card, remove);
    return slot;
}

function removeFromHistory(entry: WatchHistoryEntry, slot: HTMLElement): void {
    // The card stands for the whole title, so every episode of it goes with the one shown.
    watchHistory = watchHistory.filter((item) => historyTitleId(item) !== historyTitleId(entry));
    iina.postMessage(MESSAGE_NAMES.RemoveHistoryEntry, { id: entry.id });
    // Drop the one node rather than re-rendering, so the view keeps its loaded catalogs.
    slot.remove();
    if (view.kind !== "home") {
        if (view.kind === "history" && watchHistory.length === 0) {
            renderEmpty("Nothing watched yet.");
        }
        return;
    }
    refillHomeStrip();
}

/**
 * A removal or an up-next dropout frees a card space, so the title behind it takes it while any
 * remain. Once nothing is left to continue, the strip leaves the home view looking exactly as it
 * would have rendered that way in the first place.
 */
function refillHomeStrip(): void {
    const strip = homeStrip;
    if (!strip || !strip.section.isConnected) return;
    strip.fill();
    if (continueWatching().length > 0) return;
    strip.section.remove();
    homeStrip = null;
    if (homeQuery) return;
    if (watchHistory.length === 0) {
        // The Trending heading exists only because history does, so it goes too.
        ui.content.querySelectorAll("[data-history-chrome]").forEach((node) => node.remove());
    }
    ui.title.textContent = watchHistory.length > 0 ? "Browse" : "Trending";
}

/** Everything a Continue Watching card is drawn from. */
export function homeStripKey(entries: WatchHistoryEntry[], state: EpisodeWatchState): string {
    return JSON.stringify([entries.map((entry) => [entry.id, entry.progress, entry.watched]), state]);
}

/**
 * A pull usually lands after the home view is already on screen. Only the strip is replaced, so
 * the catalog and scroll position stay, and only when it would look different: progress saves send
 * the same message every half minute.
 */
function refreshHomeStrip(): void {
    // A view still loading reads the new history when it renders.
    if (view.kind !== "home" || homeQuery || !ui.loading.classList.contains("hidden")) return;
    const entries = continueWatching();
    const strip = homeStrip;
    if (!strip?.section.isConnected) {
        if (entries.length > 0) void loadHome("");
        return;
    }
    if (strip.key === homeStripKey(entries, episodeWatchState)) return;
    strip.section.replaceWith(historySection(entries, true));
    refillHomeStrip();
}

function contentHeading(title: string, action?: () => void): HTMLElement {
    const heading = document.createElement("div");
    heading.className = "content-heading";
    const label = document.createElement("h3");
    label.textContent = title;
    heading.appendChild(label);
    if (action) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "See all";
        button.setAttribute("data-clickable", "");
        button.addEventListener("click", action);
        heading.appendChild(button);
    }
    return heading;
}

function mediaGrid(cards: HTMLElement[]): HTMLElement {
    const grid = document.createElement("div");
    grid.className = "media-grid";
    grid.append(...cards);
    return grid;
}

function mediaCard(
    media: Media,
    title: string,
    subtitle: string,
    action: () => void,
    watched: boolean,
    progress: number | null = null
): HTMLButtonElement {
    const card = document.createElement("button");
    card.className = "media-card";
    card.type = "button";
    card.setAttribute("data-clickable", "");
    card.setAttribute("aria-label", watched ? `${title}, watched` : title);
    card.addEventListener("click", action);

    const poster = document.createElement("div");
    poster.className = "poster";
    const posterUrl = media.poster || (isImdbId(media.imdbId) ? buildCinemetaPosterUrl(media.imdbId) : "");
    if (posterUrl) {
        const image = document.createElement("img");
        image.src = posterUrl;
        image.alt = "";
        image.loading = "lazy";
        image.addEventListener("error", () => image.remove(), { once: true });
        poster.appendChild(image);
    }
    if (watched) {
        const badge = document.createElement("span");
        badge.className = "watched-badge";
        badge.textContent = "✓";
        badge.title = "Watched";
        poster.appendChild(badge);
    }
    const progressDisplay = getProgressDisplay(progress, watched);
    if (progressDisplay) {
        const track = document.createElement("span");
        track.className = "poster-progress";
        track.title = progressDisplay.label;
        track.setAttribute("role", "progressbar");
        track.setAttribute("aria-valuemin", "0");
        track.setAttribute("aria-valuemax", "100");
        track.setAttribute("aria-valuenow", String(progressDisplay.percent));
        const fill = document.createElement("span");
        fill.style.width = `${progressDisplay.percent}%`;
        track.appendChild(fill);
        poster.appendChild(track);
    }

    const name = document.createElement("span");
    name.className = "media-name";
    name.textContent = title;
    const detail = document.createElement("span");
    detail.className = "media-year";
    detail.textContent = subtitle;
    card.append(poster, name, detail);
    return card;
}

async function openHistoryEntry(entry: WatchHistoryEntry): Promise<void> {
    if (!entry.episode) {
        await loadStreams(entry.media);
        return;
    }
    ui.back.classList.remove("hidden");
    ui.title.textContent = entry.media.name;
    setLoading();
    retryAction = () => openHistoryEntry(entry);
    const request = replaceRequest(activeRequest);
    activeRequest = request;
    try {
        const details = await loadMediaDetails(entry.media, request.signal);
        const episode = details.episodes.find((item) => item.id === entry.episode?.id) || entry.episode;
        await loadStreams(details.media, episode, details.episodes);
    } catch (error) {
        if (!request.signal.aborted) showError(readError(error, "Could not open this episode."));
    }
}

function addonWarning(count: number, subject: string): HTMLElement {
    const warning = document.createElement("div");
    warning.className = "addon-warning";
    warning.textContent = `${count} ${subject}${count === 1 ? "" : "s"} unavailable`;
    return warning;
}

function isWatched(id: string): boolean {
    return watchHistory.some((entry) => entry.id === id && entry.watched);
}

function getEntryProgress(id: string): number | null {
    const entry = watchHistory.find((item) => item.id === id);
    return entry ? getResumePercent(entry.progress, entry.watched) : null;
}

function mediaIdentity(media: Media): string {
    return media.imdbId || media.providerId || media.id;
}

/**
 * Season holding the next episode still to watch, so arriving at a show lands on
 * something actionable instead of the first season of a series already finished.
 */
export function getDefaultSeason(
    episodes: Episode[],
    watched: (episode: Episode) => boolean,
    available: (episode: Episode) => boolean = isEpisodeAvailable
): number {
    // Specials are not what a show is watched through, so an unwatched one never claims the
    // season a viewer lands on.
    const ordered = sortEpisodes(serialEpisodes(episodes, null), "oldest");
    const next = ordered.find((episode) => available(episode) && !watched(episode));
    return (next || ordered[0])?.season ?? 0;
}

export function getActiveSeason(
    episodes: Episode[],
    selectedSeason: number | undefined,
    watched: (episode: Episode) => boolean,
    available: (episode: Episode) => boolean = isEpisodeAvailable
): number {
    const seasons = new Set(episodes.map((episode) => episode.season));
    if (selectedSeason !== undefined && seasons.has(selectedSeason)) return selectedSeason;
    const next = getDefaultSeason(episodes, watched, available);
    return seasons.has(next) ? next : [...seasons].sort((a, b) => a - b)[0] ?? 0;
}

function renderEpisodes(
    media: Media,
    episodes: Episode[],
    focusOrder?: EpisodeOrder,
    selectedSeason?: number
): void {
    if (episodes.length === 0) {
        view = { kind: "episodes", media, episodes };
        renderEmpty("No episodes found.");
        return;
    }
    const seasons = new Map<number, Episode[]>();
    sortEpisodes(episodes, episodeOrder).forEach((episode) => {
        seasons.set(episode.season, [...(seasons.get(episode.season) || []), episode]);
    });
    const numbers = [...seasons.keys()].sort((a, b) => a - b);
    const watched = (episode: Episode) => isEpisodeWatched(
        episodeWatchState,
        media,
        episode,
        watchHistory
    );
    const nextSeason = getDefaultSeason(episodes, watched);
    const active = getActiveSeason(episodes, selectedSeason, watched);
    view = { kind: "episodes", media, episodes, selectedSeason: active };

    const fragment = document.createDocumentFragment();
    const nav = document.createElement("div");
    nav.className = "season-nav";
    nav.setAttribute("role", "tablist");
    nav.setAttribute("aria-label", "Seasons");
    numbers.forEach((season) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "season-chip";
        chip.textContent = season === 0 ? "Specials" : `S${season}`;
        chip.title = season === 0 ? "Specials" : `Season ${season}`;
        chip.setAttribute("role", "tab");
        chip.setAttribute("aria-selected", String(season === active));
        chip.classList.toggle("active", season === active);
        if (season === nextSeason) chip.dataset.next = "";
        chip.setAttribute("data-clickable", "");
        chip.addEventListener("click", () => {
            if (season === active) return;
            renderEpisodes(media, episodes, undefined, season);
        });
        nav.appendChild(chip);
    });

    const order = episodeOrder === "newest" ? "oldest" : "newest";
    const orderButton = document.createElement("button");
    orderButton.type = "button";
    orderButton.className = "season-order";
    orderButton.id = getEpisodeOrderButtonId(episodeOrder);
    orderButton.textContent = episodeOrder === "newest" ? "NEWEST ↑" : "OLDEST ↓";
    orderButton.title = `Sort ${getEpisodeOrderLabel(order)}`;
    orderButton.setAttribute("data-clickable", "");
    orderButton.addEventListener("click", () => {
        episodeOrder = order;
        iina.postMessage(MESSAGE_NAMES.SetEpisodeOrder, { episodeOrder });
        renderEpisodes(media, episodes, order, active);
    });
    nav.appendChild(orderButton);
    fragment.appendChild(nav);

    const list = document.createElement("div");
    list.className = "episode-list";
    (seasons.get(active) || []).forEach((episode) => {
        list.appendChild(episodeRow(media, episode, episodes));
    });
    fragment.appendChild(list);
    showContent(fragment);
    if (focusOrder) document.getElementById(getEpisodeOrderButtonId(focusOrder))?.focus();
}

function episodeRow(media: Media, episode: Episode, episodes: Episode[]): HTMLButtonElement {
    const available = isEpisodeAvailable(episode);
    const watched = available && isEpisodeWatched(
        episodeWatchState,
        media,
        episode,
        watchHistory
    );
    const progress = available && !watched ? getEntryProgress(episode.id) : null;
    const resume = getProgressDisplay(progress, watched);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "erow";
    button.disabled = !available;
    button.classList.toggle("erow--watched", watched);
    if (available) {
        button.setAttribute("data-clickable", "");
        button.addEventListener("click", () => void loadStreams(media, episode, episodes));
    }

    const number = document.createElement("span");
    number.className = "erow-num";
    number.textContent = pad(episode.episode);
    const name = document.createElement("span");
    name.className = "erow-name";
    name.textContent = episode.name;
    name.title = episode.name;
    button.append(number, name);

    // Aired dates are noise on episodes already out; only a future date informs anything.
    if (!available) {
        const airs = document.createElement("span");
        airs.className = "erow-airs";
        const date = formatDate(episode.aired);
        airs.textContent = date ? `Airs ${date}` : "Unaired";
        button.appendChild(airs);
    } else if (watched) {
        const mark = document.createElement("span");
        mark.className = "erow-mark";
        mark.textContent = "✓";
        mark.title = "Watched";
        button.appendChild(mark);
    } else {
        button.appendChild(document.createElement("span"));
    }

    if (resume) {
        const track = document.createElement("span");
        track.className = "erow-bar";
        track.title = resume.label;
        track.setAttribute("role", "progressbar");
        track.setAttribute("aria-valuemin", "0");
        track.setAttribute("aria-valuemax", "100");
        track.setAttribute("aria-valuenow", String(resume.percent));
        const fill = document.createElement("span");
        fill.style.width = `${resume.percent}%`;
        track.appendChild(fill);
        button.appendChild(track);
        button.classList.add("erow--resuming");
    }
    return button;
}

function renderStreams(
    media: Media,
    episode: Episode | undefined,
    episodes: Episode[],
    loadedStreams: AddonStream[],
    failedAddons: number,
    subtitlesPending?: Promise<boolean | null> | null
): void {
    // An addon answers an IMDb id with every show sharing it, so a list can be half spin-off
    // episodes carrying the same episode number as the one actually asked for.
    const streams = filterStreamsToShow(loadedStreams, media.name);
    const playing = playingStream(nowPlaying, episode?.id || mediaIdentity(media));
    if (streams.length === 0) {
        renderEmpty("No direct HTTP streams. The enabled addons may only return torrent entries.");
        return;
    }
    const content = document.createDocumentFragment();
    if (failedAddons > 0) content.appendChild(addonWarning(failedAddons, "addon"));
    const playStream = (stream: AddonStream) => {
        // A second press on the row already starting would send the whole request again.
        if (isPendingStream(stream, pendingPlayback)) return;
        const resumePercent = getEntryProgress(episode?.id || mediaIdentity(media));
        iina.postMessage(MESSAGE_NAMES.PlayItem, {
            url: stream.url,
            releaseName: stream.rawTitle,
            ...(stream.subtitleTracks ? { subtitleTracks: stream.subtitleTracks } : {}),
            title: episode ? formatEpisodeTitle(media, episode) : media.name,
            playbackContext: {
                media,
                ...(episode ? { episode } : {}),
                episodes,
                resolution: stream.resolution
            },
            ...(resumePercent === null ? {} : { resumePercent })
        });
        beginPendingPlayback(stream);
    };
    const varying = getVaryingStreamFields(streams);
    const seriesPrefix = episode ? buildSeriesPrefixPattern(media, episode) : null;

    let englishSubtitles: boolean | null = null;
    const summary = document.createElement("div");
    summary.className = "stream-summary";
    const summaryText = document.createElement("span");
    const sortButton = document.createElement("button");
    sortButton.type = "button";
    sortButton.className = "stream-sort-toggle";
    sortButton.title = "Toggle file-size sorting";
    sortButton.setAttribute("data-clickable", "");
    summary.append(summaryText, sortButton);

    const list = document.createElement("div");
    const renderList = () => {
        sortButton.textContent = getSizeSortControl(streamSizeOrder).label;
        summaryText.textContent = buildStreamSummary(streams, varying, englishSubtitles);
        list.replaceChildren(...buildStreamTiers(
            streams,
            streamSizeOrder,
            varying,
            seriesPrefix,
            playStream,
            playing,
            pendingPlayback
        ));
    };
    sortButton.addEventListener("click", () => {
        streamSizeOrder = getSizeSortControl(streamSizeOrder).next;
        renderList();
    });
    renderList();
    content.append(summary, list);
    // A repaint carrying a newly arrived addon lands under someone who may already be reading,
    // so it must not throw them back to the top of the list.
    const scroller = document.scrollingElement;
    const scrollTop = ui.content.classList.contains("hidden") ? 0 : scroller?.scrollTop ?? 0;
    showContent(content);
    if (scroller && scrollTop > 0) scroller.scrollTop = scrollTop;
    // The badge lands whenever the subtitle answer does. Only the summary line changes, so the
    // rows the user is already reading stay untouched; a replaced view disconnects this node,
    // which is what ends the update - no revision bookkeeping needed.
    if (subtitlesPending) {
        void subtitlesPending.then((value) => {
            if (value === null || !summaryText.isConnected) return;
            englishSubtitles = value;
            summaryText.textContent = buildStreamSummary(streams, varying, englishSubtitles);
        });
    }
}

/** Which per-stream facts actually differ. Anything identical on every row is chrome. */
export function getVaryingStreamFields(
    streams: Array<{ addonName: string; cached: boolean | null; source: string }>
): { addon: boolean; cache: boolean; source: boolean } {
    const differs = <T>(read: (stream: typeof streams[number]) => T) =>
        new Set(streams.map(read)).size > 1;
    return {
        addon: differs((stream) => stream.addonName),
        cache: differs((stream) => stream.cached),
        source: differs((stream) => stream.source)
    };
}

export function buildStreamSummary(
    streams: Array<{ addonName: string; cached: boolean | null; source: string }>,
    varying: { addon: boolean; cache: boolean; source: boolean },
    englishSubtitles: boolean | null
): string {
    const first = streams[0];
    const parts = [`${streams.length} ${streams.length === 1 ? "stream" : "streams"}`];
    if (!varying.addon && first) parts.push(first.addonName);
    // Unknown must stay distinct from a negative: absent, not silently equal to "no".
    if (englishSubtitles === true) parts.push("EN subs");
    else if (englishSubtitles === false) parts.push("no EN subs");
    if (!varying.source && first?.source) parts.push(first.source);
    if (!varying.cache && first) {
        parts.push(first.cached === null
            ? "cache unknown"
            : first.cached ? "all ready" : "none cached");
    }
    return parts.join(" · ");
}

/**
 * Rows visible before "show more". Follows the ready count so every instantly playable
 * stream stays visible, with a floor for context and a ceiling to avoid a scroll wall.
 */
export function getTierRowCap(readyCount: number): number {
    return Math.min(Math.max(readyCount, 5), 15);
}

/** Season/episode prefix the header already shows, so rows need not repeat it. */
function buildSeriesPrefixPattern(media: Media, episode: Episode): RegExp | null {
    const name = media.name.trim();
    if (!name) return null;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
    const season = String(episode.season);
    const number = String(episode.episode);
    return new RegExp(
        `^\\s*${escaped}[\\s(]*(?:\\d{4}\\)?)?[\\s\\-–·()]*` +
        `(?:s0?${season}\\s*[.\\s]?e0?${number}|s0?${season}|0?${season}x0?${number}` +
        `|season\\s*0?${season})?[\\s\\-–·]*`,
        "i"
    );
}

function buildStreamTiers(
    streams: AddonStream[],
    sizeOrder: SizeOrder,
    varying: { addon: boolean; cache: boolean; source: boolean },
    seriesPrefix: RegExp | null,
    playStream: (stream: AddonStream) => void,
    playing: NowPlaying,
    pending: PendingPlayback | null
): HTMLElement[] {
    const tiers = groupStreamsByResolution(streams);
    const openTier = getDefaultTier(tiers);
    return tiers.map(({ resolution, streams: tierStreams }) => {
        const ordered = sortStreamsForPlayback(tierStreams, sizeOrder);
        const ready = ordered.filter((stream) => stream.cached === true).length;
        const cap = getTierRowCap(ready);

        const section = document.createElement("details");
        section.className = "tier";
        section.dataset.tier = resolution;
        section.open = resolution === openTier;

        const heading = document.createElement("summary");
        const name = document.createElement("span");
        name.className = "tier-name";
        name.textContent = resolution;
        heading.appendChild(name);
        if (ready > 0) {
            const readyLabel = document.createElement("span");
            readyLabel.className = "tier-ready";
            readyLabel.textContent = `${ready} ready`;
            readyLabel.title = `${ready} ready to play without downloading`;
            heading.appendChild(readyLabel);
        }
        const count = document.createElement("span");
        count.className = "tier-count";
        count.textContent = String(ordered.length);
        heading.appendChild(count);
        section.appendChild(heading);

        const body = document.createElement("div");
        body.className = "tier-body";
        const draw = (limit: number) => {
            body.replaceChildren(...ordered.slice(0, limit).map((stream) => (
                streamRow(stream, varying, seriesPrefix, () => playStream(stream), playing, pending)
            )));
            if (limit < ordered.length) {
                const more = document.createElement("button");
                more.type = "button";
                more.className = "show-more";
                more.textContent = `Show ${ordered.length - limit} more`;
                more.setAttribute("data-clickable", "");
                more.addEventListener("click", () => draw(ordered.length));
                body.appendChild(more);
            }
        };
        draw(cap);
        section.appendChild(body);
        section.addEventListener("toggle", () => {
            if (section.open) lastOpenTier = resolution;
        });
        return section;
    });
}

/**
 * Highest tier holding a ready stream, so the default lands on something playable now.
 * A tier the user opened earlier wins when it still has streams for this episode.
 */
export function getDefaultTier(
    tiers: Array<{ resolution: string; streams: Array<{ cached: boolean | null }> }>,
    remembered: string | null = lastOpenTier
): string {
    if (remembered && tiers.some(({ resolution }) => resolution === remembered)) return remembered;
    const withReady = tiers.find(({ streams }) => streams.some((stream) => stream.cached === true));
    if (withReady) return withReady.resolution;
    return tiers.reduce(
        (best, tier) => tier.streams.length > best.streams.length ? tier : best,
        tiers[0]
    )?.resolution || "";
}

function streamRow(
    stream: AddonStream,
    varying: { addon: boolean; cache: boolean; source: boolean },
    seriesPrefix: RegExp | null,
    action: () => void,
    playing: NowPlaying,
    pending: PendingPlayback | null
): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "srow";
    button.setAttribute("data-clickable", "");
    button.addEventListener("click", action);
    // Kept on the row so the mark can move without rebuilding the list.
    if (stream.rawTitle) button.dataset.release = stream.rawTitle;
    // Only ever set on the episode actually playing, so opening a different one marks nothing.
    if (isPlayingStream(stream, playing)) {
        button.classList.add("srow--playing");
        button.setAttribute("aria-current", "true");
    }
    // Survives a re-render of the list, so sorting while a press is starting keeps its place.
    if (isPendingStream(stream, pending)) {
        button.classList.add("srow--starting");
        button.setAttribute("aria-busy", "true");
    }

    if (varying.cache) {
        const dot = document.createElement("span");
        const state = stream.cached === true ? "ok" : stream.cached === false ? "warn" : "unknown";
        dot.className = `dot dot--${state}`;
        dot.title = getCacheBadge(stream.cached).title;
        button.appendChild(dot);
    } else {
        button.classList.add("srow--nodot");
    }

    const main = document.createElement("span");
    main.className = "srow-main";
    const title = document.createElement("span");
    title.className = "srow-title";
    title.textContent = stripSeriesPrefix(stream.title, seriesPrefix);
    title.title = stream.rawTitle;
    main.appendChild(title);

    const meta = buildRowMeta(stream, varying);
    if (meta) {
        const line = document.createElement("span");
        line.className = "srow-meta";
        line.textContent = meta;
        main.appendChild(line);
    }
    button.appendChild(main);

    const size = document.createElement("span");
    size.className = "srow-size";
    size.textContent = stream.size || "—";
    button.appendChild(size);
    if (stream.cached === false) button.classList.add("srow--uncached");
    return button;
}

export function stripSeriesPrefix(title: string, pattern: RegExp | null): string {
    if (!pattern) return title;
    // Removing the prefix can leave an orphaned separator or bracket behind.
    const stripped = title.replace(pattern, "").replace(/^[-–·(\s]+/, "").trim();
    return stripped || title;
}

/** Second line, rendered only when it carries something the summary line does not. */
export function buildRowMeta(
    stream: { source: string; addonName: string; audioLanguages: string[]; cached: boolean | null; seeders: number | null },
    varying: { addon: boolean; cache: boolean; source: boolean }
): string {
    const parts: string[] = [];
    if (varying.source && stream.source) parts.push(stream.source);
    if (stream.audioLanguages.length > 0) parts.push(getAudioBadge(stream.audioLanguages).label);
    if (varying.addon) parts.push(stream.addonName);
    // Seeders only predict a wait, so they matter only when the stream is not ready.
    if (stream.cached !== true && stream.seeders !== null) parts.push(`${stream.seeders} seeders`);
    return parts.join(" · ");
}

/** Remembered across episodes so a binge does not reset the chosen tier every time. */
let lastOpenTier: string | null = null;

export function getAudioBadge(languages: string[]): { label: string; title: string } {
    if (languages.length === 0) {
        return { label: "Audio ?", title: "Audio language not provided" };
    }
    if (languages.length === 1) {
        const language = languages[0];
        const title = language === "Multi" || language === "Dual Audio"
            ? "Multiple audio languages (not specified)"
            : `Audio: ${language}`;
        return { label: language, title };
    }
    return {
        label: `Multi (${languages.length})`,
        title: `Audio: ${languages.map((language) => (
            language === "Other" ? "other languages" : language
        )).join(", ")}`
    };
}

export function getCacheBadge(cached: boolean | null): {
    label: string;
    title: string;
    state: "cached" | "uncached" | "unknown";
} {
    if (cached === true) {
        return { label: "Cached", title: "Ready to play from debrid cache", state: "cached" };
    }
    if (cached === false) {
        return { label: "Uncached", title: "Not currently available in debrid cache", state: "uncached" };
    }
    return { label: "Cache ?", title: "Cache status not provided", state: "unknown" };
}


function rowButton(
    title: string,
    subtitle: string | Node,
    action: () => void,
    disabled = false,
    watched = false,
    titleTooltip = ""
): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "row";
    button.disabled = disabled;
    if (!disabled) button.setAttribute("data-clickable", "");
    const body = document.createElement("span");
    body.className = "row-body";
    const heading = document.createElement("span");
    heading.className = "row-title";
    heading.textContent = title;
    if (titleTooltip) heading.title = titleTooltip;
    const detail = document.createElement("span");
    detail.className = "row-detail";
    if (typeof subtitle === "string") {
        detail.textContent = subtitle;
    } else {
        detail.appendChild(subtitle);
    }
    const play = document.createElement("span");
    play.className = `row-play${watched ? " row-play--watched" : ""}`;
    play.textContent = watched ? "✓" : disabled ? "" : "▶";
    if (watched) play.title = "Watched";
    body.append(heading, detail);
    button.append(body, play);
    if (!disabled) button.addEventListener("click", action);
    return button;
}

async function fetchJson(url: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(url, { headers: { Accept: "application/json" }, signal });
    if (!response.ok) throw new Error(`Request failed with HTTP ${response.status}.`);
    return await response.json() as unknown;
}

/**
 * The skeleton has to predict the shape it resolves into, or the page lurches on arrival.
 * Only the home view returns posters; every other view resolves into the summary/tier/row stack.
 */
function setLoading(shape: SkeletonShape = "rows"): void {
    ui.loading.className = `loading loading--${shape}`;
    ui.loading.replaceChildren(...buildSkeleton(shape));
    ui.content.classList.add("hidden");
    ui.error.classList.add("hidden");
}

/** Text runs per band, so a placeholder reads as text rather than as a solid slab. */
const SKELETON_RUNS: Record<string, number> = {
    "sk-tile": 0,
    "sk-summary": 2,
    "sk-tier": 2,
    "sk-row": 3,
    "sk-chips": 4,
    "sk-erow": 2
};

type SkeletonShape = "grid" | "rows" | "episodes";

/**
 * The band stack the skeleton stands in for. Heights live in the stylesheet and are matched to
 * the real elements, so this order is what keeps content from moving when the fetch resolves.
 */
export function getSkeletonCells(shape: SkeletonShape): string[] {
    if (shape === "grid") return Array.from({ length: 6 }, () => "sk-tile");
    if (shape === "episodes") {
        return ["sk-chips", ...Array.from({ length: 8 }, () => "sk-erow")];
    }
    return [
        "sk-summary",
        "sk-tier",
        ...Array.from({ length: 6 }, () => "sk-row")
    ];
}

function buildSkeleton(shape: SkeletonShape): HTMLElement[] {
    return getSkeletonCells(shape).map((className) => {
        const node = document.createElement("div");
        node.className = className;
        for (let index = 0; index < (SKELETON_RUNS[className] || 0); index += 1) {
            node.appendChild(document.createElement("span"));
        }
        return node;
    });
}

function showContent(content: Node): void {
    ui.loading.classList.add("hidden");
    ui.error.classList.add("hidden");
    ui.content.classList.remove("hidden");
    ui.content.replaceChildren(content);
}

function renderEmpty(message: string): void {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = message;
    showContent(empty);
}

function showError(message: string): void {
    ui.loading.classList.add("hidden");
    ui.content.classList.add("hidden");
    ui.error.classList.remove("hidden");
    ui.errorMessage.textContent = message;
}

function readError(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
}

function formatEpisodeTitle(media: Media, episode: Episode): string {
    return `${media.name} · S${pad(episode.season)}E${pad(episode.episode)} · ${episode.name}`;
}

function pad(value: number): string {
    return String(value).padStart(2, "0");
}

function formatDate(value: string): string {
    const date = new Date(value);
    return value && Number.isFinite(date.getTime()) ? date.toLocaleDateString() : "";
}
