import type {
    NowPlaying,
    PlaybackContext,
    PlayItemPayload,
    RemoveHistoryEntryPayload,
    SetEpisodeOrderPayload,
    SetMediaTypePayload
} from "../shared/messages";
import type { AddonManifest, StremioAddon } from "../shared/addons";

import { MESSAGE_NAMES } from "../shared/messages";
import { loadEnabledAddonStreams, parseAddonManifest, parseAddons } from "../shared/addons";
import {
    addSimklWatchedEpisodes,
    applyWatchedMarks,
    applySimklWatchedPatches,
    clearSimklWatched,
    mergeSimklCours,
    getResumePercent,
    pendingSimklUploads,
    type EpisodeWatchState,
    type WatchHistoryEntry,
    getHistoryEntry,
    historyContextId,
    historyTitleId,
    markEpisodeWatched,
    parseEpisodeWatchState,
    parseWatchHistory,
    recordPlayback,
    removeHistoryEntry
} from "../shared/history";
import {
    buildOpenSubtitlesUrl,
    buildStremioStreamUrl,
    findNextEpisode,
    isCompatibleSubtitleId,
    isImdbId,
    parseEpisodeOrder,
    parseMediaTypePreference,
    parsePlayableStreams,
    normalizeLanguage,
    parseSkipSegments,
    type Episode,
    type PlayableStream
} from "../shared/stremio";
import { pickNextEpisodeStream } from "../shared/stream-choice";
import { mergeWatchHistory, type TraktScrobbleAction } from "../shared/trakt";
import {
    HISTORY_SYNC_INTERVAL_MS,
    HISTORY_SYNC_RETRY_MS,
    PLAYBACK_TICK_INTERVAL_MS,
    POPCORN_PLAYER_LABEL,
    POPCORN_WINDOW_OPEN,
    PROGRESS_SAVE_INTERVAL_MS,
    SHOW_SIDEBAR_DELAY_MS,
    SPLASH_URL_MARKER
} from "./constants";
import {
    isCurrentRequest,
    isPrefetchFresh,
    isShortOfEnd,
    shouldOfferNextEpisode,
    shouldSaveProgress,
    shouldSendWatchedStop
} from "./playback";
import { keepAwakeTick, startKeepAwake, stopKeepAwake } from "./sleep";
import { createAnimeChainClient } from "./anime";
import { createJsonClient, followRedirects, safeJson } from "./http";
import { createIinaSimklClient } from "./simkl";
import { parseSimklState, type AnimeCourEpisode, type SimklResumePoint, type SimklUploadEpisode } from "../shared/simkl";
import { createIinaTraktClient } from "./trakt";
import {
    buildTheIntroDbQueries,
    findChapterCredits,
    findChapterIntro,
    findChapterRecap,
    getOverlayAction,
    isNearEnd,
    mergeSegments,
    NEXT_EPISODE_TAIL_SEC,
    parseAniSkipInterval,
    parseIntroDbSegment,
    parseTheIntroDbSegments,
    sanitizeSegments,
    seasonEpisodeCounts,
    type IntroInterval,
    type PlaybackSegments,
    type OverlayAction
} from "./intro";
import { createPlistSafeStore, parseLanguagePreference } from "./preferences";
import { formatError, isHttpUrl, logDebug, sanitizeMediaTitle } from "./utils";
import { startSubtitleSearch, subtitleCandidates, subtitleLanguage } from "./subtitles";
import { createOverlayInput, OVERLAY_BUTTON_LAYOUT } from "./overlay-input";
import { CREDITS_SEARCH_SEC, extendCredits, startCreditsSearch, type CreditsSearch } from "./credits";

const { core, event, global, http, input, mpv, overlay, sidebar, utils } = iina;
// Every write goes through here: IINA's property list cannot hold a null, and one in the value
// fails the whole flush silently.
const preferences = createPlistSafeStore(iina.preferences);
const json = createJsonClient(http);
const anime = createAnimeChainClient(http, preferences);
const trakt = createIinaTraktClient(http, preferences, (error) => {
    logDebug("Popcorn: Trakt request failed:", formatError(error));
});
const simkl = createIinaSimklClient(http, preferences, (error) => {
    logDebug("Popcorn: Simkl request failed:", formatError(error));
});

let windowReady = false;
let pendingShowSidebar = false;
let sidebarVisible = false;
let searchFocused = false;
let searchFocusRevision = 0;
let lastPlaybackTickAt = 0;
let savedImageDisplayDuration: string | null = null;
let savedPositionOnQuitFlag: boolean | null = null;
let activePlaybackContext: PlaybackContext | null = null;
let pendingResumePercent: number | null = null;
let lastProgressSavedAt = 0;
let isReplacingPlayback = false;
let reachedNaturalEof = false;
let scrobbleStopSent = false;
/** The stream playing now, reported to the sidebar so it can mark that row. */
let activeStreamUrl = "";
let activeStreamRelease = "";
let activeSubtitleTracks: PlayItemPayload["subtitleTracks"];
let lastHistorySyncAt = 0;
let historySyncInFlight = false;
let watchHistory = parseWatchHistory(preferences.get("watchHistory"));
let episodeWatchState = parseEpisodeWatchState(
    preferences.get("episodeWatchState"),
    watchHistory
);
let introInterval: IntroInterval | null = null;
let recapInterval: IntroInterval | null = null;
let creditsInterval: IntroInterval | null = null;
/** Looks for credits that begin before the ones on record. */
let creditsSearch: CreditsSearch | null = null;
let playbackRevision = 0;
let subtitles: ReturnType<typeof startSubtitleSearch> = null;
let activeCour: Promise<AnimeCourEpisode | null> = Promise.resolve(null);
let overlayAction: OverlayAction | null = null;
let overlayVisible = false;
let overlayLabel = "";
let overlayHandlerRegistered = false;
let nextEpisode: Episode | null = null;
let prefetchedNextEpisode: PlayItemPayload | null = null;
let prefetchedNextEpisodeAt = 0;
let nextFetchStartedAt = Number.NEGATIVE_INFINITY;
let nextFetchInFlight = false;
/** When Next Episode was pressed without a usable link; null when nothing is waiting. */
let nextRequestedAt: number | null = null;
/** Debrid links can expire within the hour; past this the link is fetched again. */
const PREFETCH_FRESH_MS = 30 * 60_000;
/** How long before the credits the link is fetched: ahead of a button that comes early, and still new. */
const PREFETCH_LEAD_SEC = 300;
/** How long a press waits for every addon before settling for what has arrived. */
const NEXT_REQUEST_WAIT_MS = 10_000;
/** The playing stream stopped before its end; a replacement is on its way or was not found. */
interface DeadStream {
    position: number;
    paused: boolean;
    streams: PlayableStream[];
    loaded: boolean;
    settled: boolean;
}
let deadStream: DeadStream | null = null;
/** Where playback last was or was sent, up to the last half minute. A quick failure hides a jump's target. */
let lastPosition: number | null = null;
let lastPaused = false;
/** Where the last replacement resumed; stopping there again means a new link does not help. */
let reopenedAt: number | null = null;
let pauseWhenReopened = false;
const REOPEN_PROGRESS_SEC = 10;
const REOPEN_EVENT = "popcorn-stream-ready";
const START_EVENT = "popcorn-address-ready";
/**
 * By default one hung or dropped connection ends the file: FFmpeg never retries a failed connect, and
 * mpv waits 60s for it. A link that is refused with an HTTP error still fails at once. The limit also
 * applies to a server that is only slow to answer: at 15s, one needing 20s never opened at all.
 */
const RETRY_OPTIONS = ["network-timeout=30", "stream-lavf-o=reconnect_on_network_error=1"];
interface StreamStart {
    payload: PlayItemPayload;
    /** Set to carry on with the same playback from a new link instead of starting another one. */
    reopen: { dead: DeadStream; tracks: string[] } | null;
    /** Where the link leads; null until that is known. */
    address: string | null;
}
/** The stream to play next, while the address behind its redirects is looked up. */
let pendingStart: StreamStart | null = null;
let isFollowingRedirects = false;
/** Clips and trailers have no credits worth reading the picture for. */
const MIN_CREDITS_SEARCH_DURATION_SEC = 600;
const addonManifests = new Map<string, Promise<AddonManifest>>();

function setPlayerUIHidden(hidden: boolean): void {
    // IINA loads every enabled plugin in every player; don't override another plugin's UI.
    const label = global.getLabel();
    if (label && label !== POPCORN_PLAYER_LABEL) return;
    const api = core as typeof core & { setUIVisibility?: (hidden: boolean) => void };
    api.setUIVisibility?.(hidden);
}

function showSidebar(): void {
    sidebar.show();
    sidebarVisible = true;
    // Being looked at again is when what another device watched matters.
    syncRemoteHistory();
}

function showSidebarWithDelay(): void {
    setTimeout(showSidebar, SHOW_SIDEBAR_DELAY_MS);
}

function hideSidebar(): void {
    sidebar.hide();
    sidebarVisible = false;
}

function isSidebarVisible(): boolean {
    const api = sidebar as typeof sidebar & { isVisible?: () => boolean };
    if (api.isVisible) return api.isVisible();
    try {
        const current = core.window.sidebar;
        // IINA 1.4.4 exposes built-in settings tabs here, but returns null for plugin tabs.
        // Null cannot tell us whether our sidebar is open; use our show/hide state instead.
        if (typeof current === "string") return current.includes("popcorn");
    } catch (error) {
        logDebug("Popcorn: Could not read sidebar state:", formatError(error));
    }
    return sidebarVisible;
}

function toggleSidebar(): void {
    if (!windowReady) pendingShowSidebar = true;
    else if (isSidebarVisible()) hideSidebar();
    else showSidebarWithDelay();
}

function setWindowTitle(title: string): void {
    const safeTitle = sanitizeMediaTitle(title);
    const api = mpv as typeof mpv & { setString?: (name: string, value: string) => void };
    if (api.setString) api.setString("force-media-title", safeTitle);
    else mpv.set("force-media-title", safeTitle);
}

function startPlaybackMonitoring(): void {
    stopPlaybackMonitoring();
    lastPlaybackTickAt = 0;
    startKeepAwake();
}

function updatePlaybackMonitoring(): void {
    const now = Date.now();
    if (now - lastPlaybackTickAt < PLAYBACK_TICK_INTERVAL_MS) return;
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

/** How far playback really got: mpv reports 100% once it gives up on a dead link. */
function playbackPercent(): number {
    if (!deadStream) return mpv.getNumber("percent-pos");
    return (deadStream.position / mpv.getNumber("duration")) * 100;
}

function savePlaybackProgress(percent = playbackPercent()): void {
    const context = activePlaybackContext;
    if (!context || !Number.isFinite(percent)) return;
    const storedHistory = parseWatchHistory(preferences.get("watchHistory"));
    watchHistory = recordPlayback(
        storedHistory,
        context,
        percent,
        new Date().toISOString()
    );
    episodeWatchState = parseEpisodeWatchState(
        preferences.get("episodeWatchState"),
        storedHistory
    );
    if (context.episode && getHistoryEntry(watchHistory, context)?.watched) {
        episodeWatchState = markEpisodeWatched(episodeWatchState, context);
    }
    preferences.set("watchHistory", watchHistory);
    preferences.set("episodeWatchState", episodeWatchState);
    preferences.sync();
    sidebar.postMessage(MESSAGE_NAMES.HistoryUpdated, { history: watchHistory, episodeWatchState });
    lastProgressSavedAt = Date.now();
}

function sendScrobble(action: TraktScrobbleAction, percent: number): void {
    const context = activePlaybackContext;
    if (!context || !Number.isFinite(percent) || scrobbleStopSent) return;
    if (action === "stop") scrobbleStopSent = true;
    void trakt.sendPlayback(action, context, percent);
    // Simkl files anime one cour per show, so the episode has to be placed in the sequel chain
    // before it can be addressed at all. The lookup is cached per show and the promise is
    // shared by every scrobble of this file, so only the first one waits.
    void activeCour.then((cour) => simkl.sendPlayback(action, context, percent, cour));
}

/**
 * The cour the playing episode belongs to, resolved once per file. Null for live action and
 * for anime the chain cannot place, which leaves the scrobble addressed by IMDb id as before.
 */
async function resolveActiveCour(revision: number): Promise<AnimeCourEpisode | null> {
    const context = activePlaybackContext;
    const episode = context?.episode;
    if (!context || !episode) return null;
    try {
        const target = await anime.resolveEpisode(context, episode);
        return isCurrentRequest(revision, playbackRevision) ? target : null;
    } catch (error) {
        logDebug("Popcorn: Anime cour lookup failed:", formatError(error));
        return null;
    }
}

function checkpointPlayback(forceStop = false): void {
    const context = activePlaybackContext;
    if (!context) return;
    const percent = forceStop ? 100 : playbackPercent();
    if (!Number.isFinite(percent)) return;
    savePlaybackProgress(percent);
    sendScrobble(
        forceStop || percent >= 90 ? "stop" : "pause",
        percent
    );
}

function stopPlaybackMonitoring(): void {
    lastPlaybackTickAt = 0;
    stopKeepAwake();
}

function prepareSplash(): void {
    try {
        if (savedImageDisplayDuration === null) savedImageDisplayDuration = mpv.getString("image-display-duration") || "1";
        mpv.set("image-display-duration", "inf");
        if (savedPositionOnQuitFlag === null) savedPositionOnQuitFlag = mpv.getFlag("save-position-on-quit");
        mpv.set("save-position-on-quit", false);
    } catch (error) {
        logDebug("Popcorn: Splash setup failed:", formatError(error));
    }
}

function restorePlayerOptions(): void {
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

function playItem(payload: PlayItemPayload): void {
    startStream(payload);
}

/** What is playing goes on, with its own progress, until the address behind the link is known. */
function startStream(payload: PlayItemPayload, reopen: StreamStart["reopen"] = null): void {
    const url = String(payload?.url || "");
    if (!isHttpUrl(url)) {
        utils.ask("Popcorn can only play direct http:// or https:// streams.");
        return;
    }
    if (pendingStart?.payload.url === url) return;
    const start: StreamStart = { payload, reopen, address: null };
    pendingStart = start;
    core.osd("Loading stream...");
    // IINA runs commands one at a time, so a second lookup would wait for the first.
    if (isFollowingRedirects) {
        start.address = url;
        openPendingStart();
        return;
    }
    isFollowingRedirects = true;
    followRedirects(utils, url, (address) => {
        isFollowingRedirects = false;
        start.address = address;
        // Not on IINA's main queue here; mpv sends this back as an event that is.
        if (start === pendingStart) mpv.command("script-message", [START_EVENT]);
    });
}

function openPendingStart(): void {
    if (!pendingStart?.address) return;
    const { payload, reopen, address } = pendingStart;
    pendingStart = null;
    // The viewer went back to a part that was already read, so the old link still serves.
    if (reopen && reopen.dead !== deadStream) return;
    if (reopen) reopen.dead.settled = true;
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
    if (!reopen) scrobbleStopSent = false;
    pendingResumePercent = typeof payload.resumePercent === "number" &&
        Number.isFinite(payload.resumePercent) &&
        payload.resumePercent >= 0 &&
        payload.resumePercent <= 100
        ? payload.resumePercent
        : null;
    isReplacingPlayback = true;
    reachedNaturalEof = false;
    clearIntro();
    try {
        const options = [
            ...(reopen ? [`start=${reopen.dead.position}`, ...reopen.tracks] : []),
            ...RETRY_OPTIONS, `force-media-title=${title}`
        ];
        mpv.command("loadfile", [address, "replace", "-1", options.join(",")]);
        pauseWhenReopened = reopen?.dead.paused === true;
        // mpv paused itself when the old link ran out.
        if (reopen && !reopen.dead.paused) mpv.set("pause", false);
        reopenedAt = reopen?.dead.position ?? null;
        deadStream = null;
        lastPosition = null;
    } catch (error) {
        // The old file is still playing, so hand state back or progress and
        // scrobbles would be recorded under the item we just failed to load.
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

/**
 * The sidebar is told as playback changes, not only when it asks. A viewer starts a stream from
 * a list that is already on screen and never reloaded, so a value delivered with the
 * configuration reply would always predate the playback it describes.
 *
 * Posted from mpv events only, never from inside `playItem`. `playItem` runs inside a sidebar or
 * overlay message callback, and posting back into the webview from there is re-entrant.
 */
function postNowPlaying(): void {
    if (!windowReady) return;
    sidebar.postMessage(MESSAGE_NAMES.NowPlaying, nowPlayingState());
}

function nowPlayingState(): NowPlaying {
    return {
        videoId: activePlaybackContext ? historyContextId(activePlaybackContext) : "",
        url: activePlaybackContext ? activeStreamUrl : "",
        releaseName: activePlaybackContext ? activeStreamRelease : ""
    };
}

function handleEndFile(): void {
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
    if (next) openEpisodeList(context, next);
}

/** Moves the sidebar to an episode's own stream list. */
function postEpisodeList(context: PlaybackContext, episode: Episode): void {
    sidebar.postMessage(MESSAGE_NAMES.ShowNextEpisode, {
        media: context.media,
        episode,
        episodes: context.episodes,
        resolution: context.resolution
    });
}

function openEpisodeList(context: PlaybackContext, episode: Episode): void {
    showSidebar();
    postEpisodeList(context, episode);
}

function clearIntro(): void {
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
    // Force the hide through rather than trusting the cached flag: the overlay belongs to the
    // window, and a file change must never leave a stale control from the previous one.
    overlayVisible = true;
    applyOverlayState();
}

const OVERLAY_LABELS: Record<OverlayAction, string> = {
    recap: "Skip Recap",
    intro: "Skip Intro",
    credits: "Skip Outro",
    next: "Next Episode"
};

// Sized in vmin so the control tracks the smaller window dimension and stays proportional in a
// small window as well as fullscreen. The bottom inset never drops below the height of IINA's
// playback controls, which would otherwise cover the button in a short window.
const OVERLAY_STYLE = `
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

/**
 * Pointer input goes through the player; retain a real button and inline handler for
 * accessibility activation, without ever enabling IINA's native WebKit hit-test loop.
 */
function renderOverlayButton(action: OverlayAction, label: string): string {
    return `<div class="skip-overlay">` +
        `<button class="skip-button" type="button" ` +
        `onclick="iina.postMessage('overlayAction', { action: '${action}' })">${label}</button>` +
        `</div>`;
}

function handleOverlayAction(data: unknown): void {
    // The click carries the action it was showing. A message that lands just after the
    // interval elapsed still does what the user clicked, rather than being discarded.
    const requested = (data as { action?: OverlayAction } | undefined)?.action || overlayAction;
    // The interval is kept, not discarded: seeking back into it must offer the skip again.
    // Hiding now only keeps the click responsive; the next position update recomputes from
    // the real time, and the seek target already sits outside the interval.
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
        // The link is late or expired. Fetch one and act on it from a player event: the reply
        // arrives on IINA's URLSession queue, where touching the overlay crashes. Those events
        // stop while paused, and pressing Next Episode is a request to carry on anyway.
        nextRequestedAt = Date.now();
        core.osd("Getting the next episode...");
        if (!nextFetchInFlight) void prefetchNextEpisode(playbackRevision);
        if (mpv.getFlag("pause")) mpv.set("pause", false);
        updateIntroOverlay();
    }
}

function hasFreshNextEpisode(): boolean {
    return prefetchedNextEpisode !== null &&
        isPrefetchFresh(prefetchedNextEpisodeAt, Date.now(), PREFETCH_FRESH_MS);
}

function playNextEpisode(): void {
    const next = prefetchedNextEpisode;
    if (!next) return;
    // Move the sidebar with the player. Only the end of a file did this, so skipping ahead
    // from the overlay left the stream list on the episode that just finished, and the next
    // stream picked there would have been for the wrong episode.
    if (next.playbackContext.episode) postEpisodeList(next.playbackContext, next.playbackContext.episode);
    playItem(next);
}

/**
 * Runs on player events. Fetches the next episode's link as the end approaches - fetched when the
 * episode started, it had expired by the end of anything longer than half an hour - and settles a
 * press that had to wait for one.
 */
function updateNextEpisode(): void {
    const context = activePlaybackContext;
    if (!windowReady || isReplacingPlayback || !context || !nextEpisode) return;
    const now = Date.now();
    if (nextRequestedAt !== null) {
        if (nextFetchInFlight && now - nextRequestedAt < NEXT_REQUEST_WAIT_MS) return;
        nextRequestedAt = null;
        if (hasFreshNextEpisode()) {
            playNextEpisode();
        } else {
            core.osd("Pick a stream for the next episode.");
            openEpisodeList(context, nextEpisode);
        }
        return;
    }
    // Measured from the attempt, not the result, so a fetch that found nothing is not repeated
    // on every tick; pressing the button still tries again.
    if (!nextFetchInFlight && now - nextFetchStartedAt >= PREFETCH_FRESH_MS &&
        isNearEnd(mpv.getNumber("time-pos"), creditsInterval, mpv.getNumber("duration"), PREFETCH_LEAD_SEC)) {
        void prefetchNextEpisode(playbackRevision);
    }
}

/**
 * Runs on player events; true while the stream is dead, when nothing mpv reports can be believed.
 * A link that expires or is cut off reads as the end of the file: playback pauses mid-episode, or
 * a jump lands on the last second and counts the episode as watched.
 */
function updateDeadStream(): boolean {
    const context = activePlaybackContext;
    if (!context || isReplacingPlayback) return false;
    // The position is read first: once the flag is up it may already be the end of the file.
    const position = mpv.getNumber("time-pos");
    const duration = mpv.getNumber("duration");
    const ended = mpv.getFlag("eof-reached");
    // Unavailable, so 0, when a jump failed before anything arrived. A good file always has its last
    // frames read by the time it ends, even after a jump straight there.
    const read = mpv.getNumber("demuxer-cache-time");
    // The last half minute is no evidence: mpv moves there by itself once a jump has failed.
    if ((!ended || lastPosition === null) && isShortOfEnd(position, duration)) lastPosition = position;
    // The link opened but nothing ever came.
    if (ended && lastPosition === null && !read) lastPosition = 0;
    const brokenOff = lastPosition !== null && isShortOfEnd(read || lastPosition || 1, duration);
    if (deadStream && !deadStream.settled && (ended || !(read >= position))) {
        // A jump lifts the flag until it has failed too. The new link starts where the viewer wants to be.
        deadStream.position = lastPosition ?? deadStream.position;
        return true;
    }
    if (!ended) {
        // On its way to the last frame mpv is there for a moment before the flag says so.
        if (brokenOff && !isShortOfEnd(position, duration) && position > 0) return true;
        lastPaused = mpv.getFlag("pause");
        // Still running, or the viewer went back to a part that was already read.
        deadStream = null;
        return false;
    }
    if (deadStream) return true;
    if (lastPosition === null || !brokenOff) return false;

    deadStream = { position: lastPosition, paused: lastPaused, streams: [], loaded: false, settled: false };
    overlayAction = null;
    applyOverlayState();
    savePlaybackProgress();
    if (reopenedAt !== null && Math.abs(lastPosition - reopenedAt) < REOPEN_PROGRESS_SEC) {
        offerOtherStreams(deadStream, context);
    } else {
        core.osd("Stream stopped. Getting a new link...");
        void loadReplacement(deadStream, context);
    }
    return true;
}

/**
 * Asks the addons again rather than reopening the old address: after a day or so one of those
 * plays a short "expired" clip instead of failing.
 */
async function loadReplacement(dead: DeadStream, context: PlaybackContext): Promise<void> {
    // Nothing plays, so no player event is due, and this reply arrives off IINA's main queue where
    // the overlay must not be touched. mpv sends the message back as an event on the right one.
    const store = (streams: PlayableStream[], loaded: boolean): void => {
        dead.streams = streams;
        dead.loaded = loaded;
        if (dead === deadStream) mpv.command("script-message", [REOPEN_EVENT]);
    };
    try {
        const id = historyContextId(context);
        store(await loadStreams(context, id, (streams) => store(streams, false)), true);
    } catch (error) {
        logDebug("Popcorn: Replacement link failed:", formatError(error));
        store([], true);
    }
}

function reopenDeadStream(): void {
    const dead = deadStream;
    const context = activePlaybackContext;
    if (!dead || dead.settled || !context || isReplacingPlayback || pendingStart) return;
    const same = dead.streams.filter((stream) => stream.rawTitle === activeStreamRelease);
    const exact = same.find((stream) => stream.cached === true) ?? same[0];
    // Another version is second best, so every addon gets to answer first.
    if (!exact && !dead.loaded) return;
    const stream = exact ?? pickNextStream(context, dead.streams);
    if (!stream) {
        offerOtherStreams(dead, context);
        return;
    }
    startStream({
        url: stream.url,
        releaseName: stream.rawTitle,
        ...(stream.subtitleTracks ? { subtitleTracks: stream.subtitleTracks } : {}),
        title: mpv.getString("media-title") || context.media.name,
        playbackContext: { ...context, resolution: stream.resolution }
    }, {
        dead,
        // Track numbers only mean the same thing in the same file.
        tracks: exact ? selectedTracks() : []
    });
}

/** The viewer's audio and subtitle choice, leaving out subtitles that are not part of the file. */
function selectedTracks(): string[] {
    const external = mpv.getFlag("current-tracks/sub/external");
    return ["aid", ...(external ? [] : ["sid"])].flatMap((name) => {
        const value = mpv.getString(name) || "";
        return /^(\d+|no)$/.test(value) ? [`${name}=${value}`] : [];
    });
}

function offerOtherStreams(dead: DeadStream, context: PlaybackContext): void {
    dead.settled = true;
    core.osd("This stream stopped. Pick another one.");
    if (context.episode) openEpisodeList(context, context.episode);
    else showSidebar();
}

/**
 * Activating a mode clears the overlay, which discards any message handler registered before it.
 * So the mode is activated exactly once and the handler registered immediately afterwards; later
 * updates only replace content. Initialize from `window-loaded`, never an HTTP continuation:
 * IINA resolves HTTP promises on a URLSession queue, where loading the WKWebView crashes.
 */
function ensureOverlayInitialized(): void {
    if (overlayHandlerRegistered) return;
    overlay.simpleMode();
    overlay.setStyle(OVERLAY_STYLE);
    overlay.onMessage("overlayAction", handleOverlayAction);
    overlayHandlerRegistered = true;
}

function applyOverlayState(): void {
    if (!windowReady) return;
    if (!overlayAction) {
        overlayInput.cancel();
        if (!overlayVisible) return;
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
    if (overlayVisible) return;
    // Native clickable overlays spin a nested run loop in hitTest and crash on macOS 27.
    // Keep drawing here; the player input API handles pointer clicks instead.
    overlay.show();
    overlayVisible = true;
}

function updateIntroOverlay(): void {
    if (!windowReady) return;
    const time = mpv.getNumber("time-pos");
    const duration = mpv.getNumber("duration");
    const action = getOverlayAction(
        time,
        { intro: introInterval, recap: recapInterval, credits: findCredits(time, duration) },
        nextEpisode !== null && nextRequestedAt === null,
        duration
    );
    if (action === overlayAction) return;
    overlayAction = action;
    applyOverlayState();
}

/** The credits on record, or from where they were seen to begin when that is earlier. */
function findCredits(time: number, duration: number): IntroInterval | null {
    // Without a duration there is no telling where the end is.
    if (!creditsSearch || !(duration > MIN_CREDITS_SEARCH_DURATION_SEC)) return creditsInterval;
    const known = creditsInterval?.start ?? duration;
    creditsSearch.update(time, Math.min(known, duration - NEXT_EPISODE_TAIL_SEC) - CREDITS_SEARCH_SEC, known);
    const start = creditsSearch.start(known);
    return start === null ? creditsInterval : extendCredits(creditsInterval, start, duration);
}

/** What is said in the episode, in any release's English subtitles: only its timing is used. */
async function loadSpeech(episode: Episode, release: string): Promise<string> {
    if (!isCompatibleSubtitleId(episode.id)) return "";
    const found = subtitleCandidates(
        await json.getJson(buildOpenSubtitlesUrl("series", episode.id)),
        "OpenSubtitles", subtitleLanguage("English"), release, mpv.getNumber("container-fps"), episode
    ).sort((a, b) => b.score - a.score);
    if (!found[0]) return "";
    const reply = await http.get(found[0].url, { params: {}, headers: {}, data: {} });
    return reply.statusCode === 200 ? String(reply.text ?? "") : "";
}

function updateSubtitles(): void {
    if (!subtitles || !windowReady || isReplacingPlayback) return;
    try {
        subtitles.update();
    } catch {
        subtitles.dispose();
        subtitles = null;
    }
}

function handleTimePositionChanged(): void {
    if (updateDeadStream()) return;
    updateSubtitles();
    updateNextEpisode();
    updateIntroOverlay();
    updatePlaybackMonitoring();
}

/**
 * Chapters come from the file itself, so they win. The databases are compared (`mergeSegments`), and
 * where none agree they rank: AniSkip matches anime by runtime, then IntroDB, then TheIntroDB, since
 * where those two disagreed a third source sided with IntroDB twice as often.
 * Each is sanitized before merging, so an implausible interval cannot hold a good one's place.
 */
async function resolvePlaybackIntervals(revision: number): Promise<void> {
    const duration = mpv.getNumber("duration");
    const chapters = core.getChapters();
    const inFile = sanitizeSegments({
        intro: findChapterIntro(chapters),
        recap: findChapterRecap(chapters),
        credits: findChapterCredits(chapters, duration)
    }, duration);
    if (!isCurrentRequest(revision, playbackRevision)) return;
    applySegments(inFile);
    // Chapters are available synchronously in the file-loaded event. HTTP replies only store
    // intervals; time-pos/pause events render them on IINA's main queue.
    updateIntroOverlay();
    if (inFile.intro && inFile.recap && inFile.credits) return;

    const context = activePlaybackContext;
    const episode = context?.episode;
    if (!context || !episode) return;
    if (!parseSkipSegments(preferences.get("skipSegments"))) return;

    // AniSkip is not gated on the item looking like anime: Cinemeta reports every series as
    // `series`, so anime opened through it never reached AniSkip at all. The title lookup is
    // itself the anime test, since AniList knows no live-action title.
    //
    // They run together rather than one after the other. Chained, a slow or unreachable anime
    // lookup withheld IntroDB's answer as well, and the Skip Intro it already had never appeared.
    const none: PlaybackSegments = { intro: null, recap: null, credits: null };
    const databases = [none, none, none];
    const store = (rank: number) => (part: PlaybackSegments | null): void => {
        if (!part || !isCurrentRequest(revision, playbackRevision)) return;
        databases[rank] = sanitizeSegments(part, duration);
        applySegments(mergeSegments(inFile, databases));
    };
    await Promise.all([
        // AniSkip is not asked for recaps, so it has nothing to add to a complete pair.
        inFile.intro && inFile.credits
            ? null
            : loadAniSkipSegments(revision, context, episode, duration).then(store(0)),
        loadIntroDbSegments(revision, context.media.imdbId, episode).then(store(1)),
        loadTheIntroDbSegments(revision, context, episode, duration).then(store(2))
    ]);
}

/**
 * Sets `time-pos` directly rather than using `core.seekTo` or the mpv `seek` command; this is the
 * form that works reliably from an overlay click. The half second lands past the boundary so the
 * control does not immediately re-appear on the last frame of the interval it just skipped.
 */
function seekToSeconds(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    const target = seconds + 0.5;
    try {
        mpv.set("time-pos", target);
        // Should the jump fail, the new link starts past the interval that was skipped.
        if (isShortOfEnd(target, mpv.getNumber("duration"))) lastPosition = target;
    } catch (error) {
        logDebug("Popcorn: Seek failed:", formatError(error));
    }
}

function applySegments(found: PlaybackSegments): void {
    introInterval = found.intro;
    recapInterval = found.recap;
    creditsInterval = found.credits;
}

async function loadAniSkipSegments(
    revision: number,
    context: PlaybackContext,
    episode: Episode,
    duration: number
): Promise<PlaybackSegments | null> {
    try {
        const target = await anime.resolveEpisode(context, episode);
        if (!target || !isCurrentRequest(revision, playbackRevision)) return null;
        // Every submission is requested and the nearest runtime chosen here. AniSkip's own
        // `episodeLength` filter is tight enough that a rip cut differently from the
        // submitter's answered 404, and the episode looked as if it had no data at all.
        const response = await http.get(
            `https://api.aniskip.com/v2/skip-times/${encodeURIComponent(target.malId)}/${target.episode}` +
                "?types=op&types=ed&episodeLength=0",
            { params: {}, headers: { Accept: "application/json" }, data: {} }
        );
        if (response.statusCode < 200 || response.statusCode >= 300) return null;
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

/**
 * IntroDB is keyed on the series IMDb id plus season and episode, and answers 200 with null
 * segments when it holds nothing, so an empty answer is not an error.
 */
async function loadIntroDbSegments(
    revision: number,
    imdbId: string,
    episode: Episode
): Promise<PlaybackSegments | null> {
    if (!isImdbId(imdbId) || !(episode.season >= 1) || !(episode.episode >= 1)) return null;
    try {
        const data = await json.getJson(
            `https://api.introdb.app/segments?imdb_id=${encodeURIComponent(imdbId)}` +
                `&season=${encodeURIComponent(String(episode.season))}` +
                `&episode=${encodeURIComponent(String(episode.episode))}`
        );
        if (!isCurrentRequest(revision, playbackRevision)) return null;
        return {
            intro: parseIntroDbSegment(data, "intro"),
            recap: parseIntroDbSegment(data, "recap"),
            credits: parseIntroDbSegment(data, "outro")
        };
    } catch (error) {
        // Log the failure only; the id and URL identify what is being watched.
        logDebug("Popcorn: Segment lookup failed:", formatError(error));
        return null;
    }
}

/**
 * TheIntroDB is asked by IMDb id first. When it knows the show but cannot place the episode, the
 * TVDB id settles it; when it does not know the IMDb id at all, the TVDB id may name a different
 * show, so the answer is taken as "nothing here".
 */
async function loadTheIntroDbSegments(
    revision: number,
    context: PlaybackContext,
    episode: Episode,
    duration: number
): Promise<PlaybackSegments | null> {
    const runtime = Number.isFinite(duration) && duration > 0 ? duration : 0;
    const cut = runtime > 0 ? `&duration_ms=${Math.round(runtime * 1000)}` : "";
    try {
        for (const query of buildTheIntroDbQueries(context.media, episode, context.episodes)) {
            // IINA does not document whether an error status resolves or rejects, and which error
            // it was decides what happens next, so both are read the same way.
            const response = await http.get(
                `https://api.theintrodb.org/v4/media?${query}${cut}&details=true`,
                { params: {}, headers: { Accept: "application/json" }, data: {} }
            ).catch((error: unknown) => {
                if (typeof (error as { statusCode?: unknown } | null)?.statusCode === "number") {
                    return error as IINA.HTTPResponse;
                }
                throw error;
            });
            if (!isCurrentRequest(revision, playbackRevision)) return null;
            const data = safeJson(response.data ?? response.text);
            if (response.statusCode >= 200 && response.statusCode < 300) {
                return parseTheIntroDbSegments(data, runtime);
            }
            const unplaced = response.statusCode >= 500 || (response.statusCode === 404 &&
                (data as { code?: unknown } | null)?.code === "no_submissions");
            if (!unplaced) return null;
        }
        return null;
    } catch (error) {
        // Log the failure only; the id and URL identify what is being watched.
        logDebug("Popcorn: Segment lookup failed:", formatError(error));
        return null;
    }
}

/**
 * The language of the track being played. A standing setting cannot know that this particular
 * show is being watched subbed rather than dubbed, so the next episode follows the file the
 * viewer is actually watching and falls back to the setting only when the file says nothing.
 */
function playingReleaseName(): string {
    try {
        // The file itself, not the title Popcorn wrote over it.
        return mpv.getString("filename") || "";
    } catch (error) {
        logDebug("Popcorn: Filename lookup failed:", formatError(error));
        return "";
    }
}

function playingTrackLanguage(track: "audio" | "sub"): string {
    try {
        const tag = (mpv.getString(`current-tracks/${track}/lang`) || "").trim();
        // An untagged track carries no preference; treating "und" as one would rank every
        // stream that does name a language as a mismatch.
        return /^(und|undetermined|unknown)$/i.test(tag) ? "" : normalizeLanguage(tag);
    } catch (error) {
        logDebug("Popcorn: Track language lookup failed:", formatError(error));
        return "";
    }
}

/** Every enabled addon's streams for an episode or film, reported as they arrive. */
async function loadStreams(
    context: PlaybackContext,
    id: string,
    onProgress: (streams: PlayableStream[]) => void
): Promise<PlayableStream[]> {
    const result = await loadEnabledAddonStreams(
        parseAddons(preferences.get("addons"), preferences.get("addonManifestUrl")),
        loadAddonManifest,
        async (addon) => parsePlayableStreams(await json.getJson(
            buildStremioStreamUrl(addon.manifestUrl, context.media.type, id)
        )),
        { onProgress: (partial) => onProgress(partial.streams) }
    );
    return result.streams;
}

async function prefetchNextEpisode(revision: number): Promise<void> {
    const context = activePlaybackContext;
    const next = nextEpisode;
    if (!context || !next) return;
    nextFetchInFlight = true;
    nextFetchStartedAt = Date.now();
    // Only stores the pick; player events act on it.
    const store = (streams: PlayableStream[]): void => {
        if (!isCurrentRequest(revision, playbackRevision)) return;
        const stream = pickNextStream(context, streams);
        if (!stream) return;
        prefetchedNextEpisode = buildNextEpisodeItem(context, next, stream);
        prefetchedNextEpisodeAt = Date.now();
    };

    try {
        store(await loadStreams(context, next.id, store));
    } catch (error) {
        logDebug("Popcorn: Next episode prefetch failed:", formatError(error));
    } finally {
        if (isCurrentRequest(revision, playbackRevision)) nextFetchInFlight = false;
    }
}

/**
 * The overlay button plays this without asking, so it follows what is actually playing first and
 * the standing settings only where the file says nothing, and prefers streams that can start now.
 */
function pickNextStream(context: PlaybackContext, streams: PlayableStream[]): PlayableStream | null {
    return pickNextEpisodeStream(streams, {
        previousResolution: context.resolution || "",
        previousRelease: playingReleaseName(),
        showTitle: context.media.name,
        preferredAudio: playingTrackLanguage("audio") ||
            parseLanguagePreference(preferences.get("preferredAudio")),
        preferredSubtitle: playingTrackLanguage("sub") ||
            parseLanguagePreference(preferences.get("preferredSubtitle"))
    });
}

function buildNextEpisodeItem(context: PlaybackContext, next: Episode, stream: PlayableStream): PlayItemPayload {
    return {
        url: stream.url,
        // Without this the overlay's own playback reports no release, and the sidebar has
        // nothing to match its rows against once the debrid link is reissued.
        releaseName: stream.rawTitle,
        ...(stream.subtitleTracks ? { subtitleTracks: stream.subtitleTracks } : {}),
        title: `${context.media.name} · S${String(next.season).padStart(2, "0")}` +
            `E${String(next.episode).padStart(2, "0")} · ${next.name}`,
        playbackContext: {
            media: context.media,
            episode: next,
            episodes: context.episodes,
            resolution: stream.resolution
        }
    };
}

async function loadAddonManifest(addon: StremioAddon): Promise<AddonManifest> {
    const cached = addonManifests.get(addon.manifestUrl);
    if (cached) return cached;
    // Subtitle lookup and next-episode prefetch can request the same manifest at file load.
    const manifest = json.getJson(addon.manifestUrl).then(parseAddonManifest).catch((error) => {
        addonManifests.delete(addon.manifestUrl);
        throw error;
    });
    addonManifests.set(addon.manifestUrl, manifest);
    return manifest;
}

/**
 * Startup was the only trigger, so a window left open never learned what was watched on another
 * device, and a failed pull waited for the next window instead of retrying. The sidebar asks for
 * configuration on load, on every search, and on every stream list, which is a good enough
 * heartbeat once it is rate limited.
 */
/**
 * Sends what was watched before Simkl was connected. Scrobbling only ever covers episodes
 * played since, so without this a device that has watched a show for months tells another
 * device nothing about it. Runs after the pull so it only sends what Simkl is still missing,
 * and `uploadSimklHistory` skips a set it has already sent.
 */
async function uploadLocalHistory(
    state: EpisodeWatchState,
    history: WatchHistoryEntry[],
    remote: WatchHistoryEntry[]
): Promise<void> {
    const pending = pendingSimklUploads(state);
    const episodes: SimklUploadEpisode[] = [];
    for (const show of pending) {
        const media = history.find((entry) => historyTitleId(entry) === show.id)?.media;
        if (!media) continue;
        const coordinates = show.episodes.flatMap((episode) => {
            const [season, number] = episode.split(":").map(Number);
            return Number.isInteger(season) && Number.isInteger(number)
                ? [{ season, episode: number }]
                : [];
        });
        episodes.push(...await anime.uploadEpisodes(media, coordinates));
    }
    if (episodes.length > 0) await simkl.upload(episodes);
    await uploadLocalResume(history, remote);
}

/**
 * Where playback was left, for anything still unfinished. Positions Simkl just reported are
 * left alone: sending one back is at best a wasted scrobble, and at worst it overwrites a
 * position another device has since moved past with the older one held here.
 */
async function uploadLocalResume(
    history: WatchHistoryEntry[],
    remote: WatchHistoryEntry[]
): Promise<void> {
    const known = new Set(remote
        .filter((entry) => !entry.watched)
        .map((entry) => `${entry.id}:${Math.round(entry.progress ?? 0)}`));
    const points: SimklResumePoint[] = [];
    for (const entry of history) {
        const progress = getResumePercent(entry.progress, entry.watched);
        if (progress === null) continue;
        if (known.has(`${entry.id}:${Math.round(progress)}`)) continue;
        const cour = entry.episode
            ? (await anime.uploadEpisodes(entry.media, [entry.episode]))
                .flatMap((episode) => episode.malId
                    ? [{ malId: episode.malId, episode: episode.episode }]
                    : [])[0] ?? null
            : null;
        // A cour carries the MAL id Simkl accepts on its own; without one the position can only
        // be addressed by IMDb id.
        if (!cour && !isImdbId(entry.media.imdbId)) continue;
        points.push({
            context: { media: entry.media, episode: entry.episode, episodes: [] },
            progress,
            cour
        });
    }
    await simkl.uploadResume(points);
}

function syncRemoteHistory(): void {
    const now = Date.now();
    if (historySyncInFlight || now - lastHistorySyncAt < HISTORY_SYNC_INTERVAL_MS) return;
    historySyncInFlight = true;
    lastHistorySyncAt = now;
    void trakt.sync(watchHistory)
        .then((synced) => simkl.sync(synced))
        .then(async (synced) => {
            const latestHistory = parseWatchHistory(preferences.get("watchHistory"));
            const merged = mergeWatchHistory(
                latestHistory,
                synced.history
            );
            // Anime arrives keyed by cour and has to be walked back onto Cinemeta's seasons
            // before it means anything to the sidebar. Reading preferences again afterwards
            // keeps progress recorded while the lookups ran.
            // A pull that carried everything is the whole truth, so marks placed from state
            // that has since been corrected - a cour filed under a show Cinemeta never had, or
            // anything lost while preference writes were being discarded - are rebuilt from it
            // rather than kept forever by the union.
            const held = parseEpisodeWatchState(preferences.get("episodeWatchState"), merged);
            const stored = mergeSimklCours(
                applySimklWatchedPatches(
                    synced.fullPull ? clearSimklWatched(held) : held,
                    synced.watchedPatches
                ),
                synced.watchedCours
            );
            // Every cour held so far, not only this pull's: an incremental pull carries just
            // the cours that changed, and a show's other cours must keep their marks. Anime
            // reaches the history only through here, since the IMDb id Simkl files a later cour
            // under names the series it continues rather than the one Popcorn shows.
            const simklChains = await simkl.courChains(stored.simklCours);
            const placed = await anime.placeWatchedCours(stored.simklCours, merged, simklChains);
            const watchedState = addSimklWatchedEpisodes(stored, placed.patches);
            // Marks are applied after the merge so nothing an episode is already known to have
            // finished can reintroduce it as unfinished - a locally part-watched episode another
            // device completed, or a paused session Simkl never cleared - and take the one
            // unfinished slot its title gets.
            const history = applyWatchedMarks(
                mergeWatchHistory(merged, placed.entries),
                watchedState
            );
            watchHistory = history;
            episodeWatchState = watchedState;
            preferences.set("watchHistory", history);
            preferences.set("episodeWatchState", watchedState);
            // Only now that what was pulled is stored does the cursor move past it - and both
            // go to disk in one flush, because IINA drops a write that lands immediately after
            // another one and the whole sync was being lost that way.
            synced.commit();
            preferences.sync();
            sidebar.postMessage(MESSAGE_NAMES.HistoryUpdated, {
                history,
                episodeWatchState: watchedState
            });
            // Only what Simkl reported, never the merged history: passing the merge made every
            // local position look like one Simkl already had, and nothing was backfilled.
            await uploadLocalHistory(watchedState, history, [
                ...synced.remoteHistory,
                ...placed.entries
            ]);
        })
        .catch((error) => logDebug(`History sync failed: ${formatError(error)}`))
        .then(() => {
            historySyncInFlight = false;
            if (parseSimklState(preferences.get("simkl")).lastError) {
                lastHistorySyncAt = Date.now() - HISTORY_SYNC_INTERVAL_MS + HISTORY_SYNC_RETRY_MS;
            }
        });
}

/** Tells the global entry whether its window is open, without a message it cannot receive. */
function markPopcornWindowOpen(open: boolean): void {
    if (global.getLabel() !== POPCORN_PLAYER_LABEL) return;
    preferences.set(POPCORN_WINDOW_OPEN, open);
    preferences.sync();
}

const overlayInput = createOverlayInput(() => {
    if (!windowReady || !overlayVisible || !overlayAction || !activePlaybackContext || isReplacingPlayback) return null;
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
        searchFocused = (data as { focused?: unknown })?.focused === true;
        searchFocusRevision++;
    });
    sidebar.onMessage(MESSAGE_NAMES.SetMediaType, (data) => {
        const mediaType = parseMediaTypePreference((data as SetMediaTypePayload)?.mediaType);
        preferences.set("mediaType", mediaType);
        preferences.sync();
    });
    sidebar.onMessage(MESSAGE_NAMES.SetEpisodeOrder, (data) => {
        preferences.set(
            "episodeOrder",
            parseEpisodeOrder((data as SetEpisodeOrderPayload)?.episodeOrder)
        );
        preferences.sync();
    });
    sidebar.onMessage(MESSAGE_NAMES.RemoveHistoryEntry, (data) => {
        const id = (data as RemoveHistoryEntryPayload)?.id;
        if (typeof id !== "string" || !id) return;
        // Re-read rather than trusting the cached copy; a Trakt sync may have replaced it.
        const storedHistory = parseWatchHistory(preferences.get("watchHistory"));
        episodeWatchState = parseEpisodeWatchState(
            preferences.get("episodeWatchState"),
            storedHistory
        );
        watchHistory = removeHistoryEntry(storedHistory, id);
        preferences.set("watchHistory", watchHistory);
        preferences.set("episodeWatchState", episodeWatchState);
        preferences.sync();
        sidebar.postMessage(MESSAGE_NAMES.HistoryUpdated, { history: watchHistory, episodeWatchState });
    });
    sidebar.onMessage(MESSAGE_NAMES.RequestConfiguration, () => {
        watchHistory = parseWatchHistory(preferences.get("watchHistory"));
        episodeWatchState = parseEpisodeWatchState(
            preferences.get("episodeWatchState"),
            watchHistory
        );
        sidebar.postMessage(MESSAGE_NAMES.Configuration, {
            addons: parseAddons(
                preferences.get("addons"),
                preferences.get("addonManifestUrl")
            ),
            mediaType: parseMediaTypePreference(preferences.get("mediaType")),
            episodeOrder: parseEpisodeOrder(preferences.get("episodeOrder")),
            history: watchHistory,
            episodeWatchState,
            // Covers a sidebar that loads while something is already playing; changes after
            // that arrive through the NowPlaying message.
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

// Returning to a window whose sidebar was left open.
event.on("iina.window-main.changed", () => { if (windowReady) syncRemoteHistory(); });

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
        // Should the jump fail, the new link starts there.
        lastPosition = (pendingResumePercent / 100) * mpv.getNumber("duration");
        pendingResumePercent = null;
    }
    activeCour = resolveActiveCour(playbackRevision);
    sendScrobble("start", mpv.getNumber("percent-pos"));
    const revision = playbackRevision;
    // A file this plugin did not start belongs to whatever opened it, so no skip controls and no
    // next-episode prefetch: the overlay is Popcorn's and must not sit over another plugin's playback.
    if (!activePlaybackContext) return;
    const { episode, episodes } = activePlaybackContext;
    nextEpisode = episode ? findNextEpisode(episodes, episode) : null;
    void resolvePlaybackIntervals(revision);
    if (episode && parseSkipSegments(preferences.get("skipSegments"))) {
        const release = activeStreamRelease || playingReleaseName();
        creditsSearch = startCreditsSearch(
            () => loadSpeech(episode, release),
            (error) => logDebug("Popcorn: Could not read the picture:", formatError(error))
        );
    }
    const language = parseLanguagePreference(preferences.get("preferredSubtitle"));
    if (language) {
        try {
            subtitles = startSubtitleSearch(
                activePlaybackContext, language, activeStreamRelease || playingReleaseName(),
                parseAddons(preferences.get("addons"), preferences.get("addonManifestUrl")),
                loadAddonManifest, json, activeSubtitleTracks
            );
        } catch {
            logDebug("Popcorn: Subtitle lookup unavailable.");
        }
    }
});

event.on("mpv.pause.changed", () => {
    if (isReplacingPlayback || updateDeadStream()) return;
    updateSubtitles();
    updateNextEpisode();
    updateIntroOverlay();
    if (mpv.getFlag("pause")) checkpointPlayback();
    else sendScrobble("start", mpv.getNumber("percent-pos"));
});
event.on("mpv.eof-reached.changed", () => {
    if (mpv.getFlag("eof-reached")) reachedNaturalEof = true;
});
event.on("mpv.time-pos.changed", handleTimePositionChanged);
event.on("mpv.client-message", () => {
    openPendingStart();
    reopenDeadStream();
});
event.on("mpv.playback-restart", () => {
    // IINA starts every file it loads, just after `file-loaded`.
    if (!pauseWhenReopened || isReplacingPlayback) return;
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
// Normal webview paste is handled by the Edit menu and never reaches this listener. IINA's
// key-window responder reset sends Raycast's paste here instead, even without a main-window event.
input.onKeyDown("Meta+v", () => {
    if (!windowReady || !isSidebarVisible() || !searchFocused) return false;
    const revision = searchFocusRevision;
    // Read only for this explicit paste gesture; never poll, log or persist clipboard contents.
    void utils.exec("/usr/bin/pbpaste", []).then(({ status, stdout }) => {
        if (status !== 0 || typeof stdout !== "string" || !windowReady ||
            !isSidebarVisible() || !searchFocused || revision !== searchFocusRevision) return;
        sidebar.postMessage(MESSAGE_NAMES.PasteSearchText, { text: stdout });
    }).catch(() => logDebug("Popcorn: Could not read clipboard for paste."));
    return true;
}, input.PRIORITY_HIGH);
