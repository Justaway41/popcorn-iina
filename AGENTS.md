# Popcorn for IINA Agent Handbook

This is the single operational reference for agents working in this repository. Keep it current and compact enough to read at the start of every request.

## Mandatory Startup

Before inspecting or changing code:

1. Read this file completely.
2. Run `git status --short` and preserve every pre-existing change.
3. Use the repository map below to open only the files that own the requested behavior and their colocated tests.
4. Do not rescan the whole repository unless the request is repository-wide or this map is demonstrably stale.
5. Check recent commits only for the files in scope when history is needed.

Before finishing a change:

1. Run the smallest relevant test during development, then the verification appropriate to the risk.
2. Rebuild tracked bundles when source files affect runtime output.
3. Update this handbook if architecture, behavior, commands, ownership, constraints, or known issues changed.
4. Report anything that still requires manual IINA testing.

## Agent Delegation

- Agents may delegate concrete, bounded, independent investigation, implementation, or review
  tasks to subagents without asking the user first when parallel work is useful.
- The primary agent owns scope, integration, verification, and the final response. Avoid overlapping
  edits, and never let delegated work overwrite or stage pre-existing changes.
- Every subagent must read this handbook and run `git status --short`, then use the repository map
  to inspect only its assigned area. It does not need to rescan or reread the entire codebase.
- Do not delegate trivial work when coordination would cost more than doing it directly.

## Project Scope

Popcorn for IINA is an IINA JavaScript plugin (`xyz.brbc.popcorn`, version `2.10.1`) for discovering media and playing direct streams supplied by configured Stremio addons.

Supported behavior:

- movie, TV, and anime discovery and search;
- folded season and serial episode browsing;
- multiple enabled Stremio addon manifests;
- direct HTTP(S) stream selection grouped into resolution tiers, cached-first ordering, size sorting;
- cleaned AIOStreams/Comet-style titles with raw titles on hover, with the series/episode prefix
  the header already shows removed from each row;
- constants hoisting: facts identical on every stream move to one summary line, only what varies
  stays on the rows;
- tri-state cache state shown as a dot (ready / will download / not reported) and seeders when
  providers expose them;
- local recent/watch progress plus optional user-supplied Trakt and Simkl credentials, with
  history pulled back from both;
- a Continue Watching strip of what is unfinished, one card per title, each naming the next
  episode that has actually aired;
- skip recap, skip intro, skip outro, and the end-of-file next-episode control;
- a preferred audio and subtitle language (set in preferences) guiding the next-episode
  stream choice;
- IINA sidebar, overlay, menu shortcut (`Shift+P`), window title, and display-sleep prevention.

Out of scope:

- Popcorn is not a content provider, torrent client, debrid service, or proxy.
- Torrent-only Stremio results such as bare `infoHash` entries are ignored. A playable result must contain a direct `http://` or `https://` URL.
- Availability, cache state, seeders, audio, and subtitles can only be shown when provider responses expose usable metadata.

## Repository Map

Open the owner file and its test first. Follow imports only when the actual flow requires it.

| Area | Primary owner | Tests / related files |
| --- | --- | --- |
| Plugin manifest, permissions, defaults, version | `Info.json` | `scripts/verify-root-info.js`, `scripts/verify-built-client-version.js`, `src/shared/version.ts` |
| Global menu, `Shift+P`, managed player creation | `src/plugin/global.ts` | `src/plugin/global.test.ts` |
| Player lifecycle, sidebar messages, playback orchestration | `src/plugin/main.ts` | `src/plugin/main.test.ts`, `src/plugin/playback.ts`, `src/plugin/playback.test.ts` |
| Skip intro/recap/credits intervals, next-episode tail | `src/plugin/intro.ts` | `src/plugin/intro.test.ts`, overlay rendering in `src/plugin/main.ts` |
| Finding the first credits on screen | `src/plugin/credits.ts` | `src/plugin/credits.test.ts`, player wiring in `src/plugin/main.test.ts` |
| Overlay button geometry and native pointer handling | `src/plugin/overlay-input.ts` | `src/plugin/overlay-input.test.ts`, player wiring in `src/plugin/main.test.ts` |
| Automatic subtitle search, release matching and temporary tracks | `src/plugin/subtitles.ts` | `src/plugin/subtitles.test.ts`, player wiring in `src/plugin/main.test.ts` |
| Aligning SRT cues to embedded track timings | `src/plugin/subtitle-sync.ts` | `src/plugin/subtitle-sync.test.ts`, `src/plugin/main.test.ts` |
| Display sleep prevention | `src/plugin/sleep.ts` | `src/plugin/constants.ts` |
| JSON requests, following stream redirects | `src/plugin/http.ts` | `src/plugin/main.test.ts` |
| IINA-side Trakt transport and serialization | `src/plugin/trakt.ts` | `src/plugin/trakt.test.ts` |
| IINA preference migration | `src/plugin/preferences.ts` | `src/plugin/preferences.test.ts` |
| Shared Stremio URLs, metadata, episodes, streams, sorting | `src/shared/stremio.ts` | `src/shared/stremio.test.ts` |
| Which stream to play and which to show: ranking and show filtering | `src/shared/stream-choice.ts` | `src/shared/stream-choice.test.ts` |
| Multiple addon parsing, manifests, merged stream loading | `src/shared/addons.ts` | `src/shared/addons.test.ts` |
| Local watch history and progress | `src/shared/history.ts` | `src/shared/history.test.ts` |
| Trakt state, OAuth device flow, sync, scrobbling | `src/shared/trakt.ts` | `src/shared/trakt.test.ts` |
| Player/sidebar message contracts | `src/shared/messages.ts` | callers in `src/plugin/main.ts` and `src/ui/app.ts` |
| Sidebar discovery, season chips, episodes, stream tiers, recent UI | `src/ui/app.ts` | `src/ui/app.test.ts`, `src/ui/sidebar.ts` |
| Preferences UI for addons and Trakt | `src/ui/preferences.ts` | `src/ui/preferences.test.ts`, `ui/preferences.html` |
| Private addon URL reveal behavior | `src/ui/addon-url-visibility.ts` | `src/ui/preferences.test.ts` |
| Sidebar presentation | `ui/sidebar.css`, `ui/sidebar.html` | `src/ui/app.ts` |
| IINA webview bridge types | `src/ui/iina-webview.d.ts` | IINA runtime behavior |
| Generated plugin bundles | `dist/main.js`, `dist/global.js` | generated from `src/plugin/` |
| Generated webview bundles | `ui/dist/sidebar.js`, `ui/dist/preferences.js` | generated from `src/ui/` and `src/shared/` |
| Build and release automation | `package.json`, `.github/workflows/release.yml` | verification scripts above |
| Historical feature decisions | `docs/plans/`, `docs/superpowers/` | consult only when current code and this handbook are insufficient |

## Runtime Flows

### Startup and sidebar

`src/plugin/global.ts` registers the Plugin menu item and `Shift+P`. It creates one plugin-managed IINA player using the splash asset. `src/plugin/main.ts` loads the sidebar and overlay after `iina.window-loaded`; global/player messages reuse the active player and toggle the sidebar.

Popcorn creates its managed player with `enablePlugins: false`: IINA still loads the creating
plugin, but excludes other plugins from that one window. This prevents their file-loaded
handlers from overriding Popcorn's hidden splash controls; the existing Jellyfin handler enables
controls for every non-Jellyfin splash. Other plugins remain enabled in ordinary IINA windows
and their own managed players, but their sidebar tools are unavailable inside Popcorn's player.
`setPlayerUIHidden` also ignores windows labeled for another plugin because Popcorn itself may
be loaded in those windows. Unlabeled ordinary IINA players retain their existing behavior.
IINA 1.5's `setUIVisibility(true)` still means `disableUI = true`; do not invert the argument
because of the method's name. The active splash was verified in IINA 1.5 with the sidebar open
and closed; the player-entry regression covers restoring controls when video loads. Streaming
playback still needs manual validation after this isolation change.
The sibling Jellyfin repository is reference-only unless the user explicitly requests changes
there. Do not modify or package it as part of a Popcorn fix.

IINA 1.4.4 resets the native first responder to its player window in `windowDidBecomeKey`.
Raycast Clipboard History can return keyboard focus without emitting `window-main.changed`;
the old event-based `RestoreSearchFocus` repair was therefore removed. Real UI tracing on
2026-10-02 (Raycast 2.6, `Cmd+Shift+C`) reproduced an older entry selected onto the clipboard
while search stayed empty: DOM focus still named the input, the native webview was unfocused,
and the failed `Meta+v` reached IINA's plugin input API.

`SearchFocusChanged` keeps the player informed of the selected search control (including
window blur, which preserves DOM focus). A high-priority `Meta+v` listener reads `/usr/bin/pbpaste`
only for an explicit paste while search is focused and the sidebar visible/window ready.
Normal Edit-menu/WebKit paste never reaches it, so there is no double insertion. `PasteSearchText`
goes only to the sidebar: `pasteSearchText` validates string data and active input, forces native
focus with blur/refocus, replaces the selection using `setRangeText`, and dispatches `input`.
Capture the range on active-editor selection/input/key/click events, before native blur can
collapse it to zero. WebKit may deliver input blur with search still the active element; clear
the saved range only when the active control actually changes. Apply it only if text is unchanged.
Focus revisions and window/visibility checks discard late replies. No polling, clipboard-history
access, contents logging, or persistence. Temporary focus diagnostics were removed.

`core.window.sidebar` reports only built-in settings tabs on 1.4.4: plugin sidebars return `null`.
`isSidebarVisible` falls back to plugin show/hide state for null/absent values. Real IINA/Raycast
tests now pass for an older entry, repeated pastes, normal Command-V, and replacement of selected
text; these paths also carry regressions. Do not replace this with a main-window-event repair or
claim future changes work from unit/native standalone tests without testing actual Raycast.

### Discovery and series

`src/ui/app.ts` queries Cinemeta and enabled addon catalogs, then uses `src/shared/stremio.ts` and `src/shared/addons.ts` to normalize and merge results. TV/anime metadata is converted into episode rows. One season is shown at a time behind a
horizontal season chip strip, so chrome height is constant no matter how many seasons a show
has. The default season is the one holding the next unwatched episode, marked with a dot on its
chip. Episode ordering is a persisted `oldest`/`newest` preference toggled from the chip row.
Aired dates render only for unaired episodes; watched episodes dim and carry a check, and a
partially watched episode carries a resume bar.

### Streams

The sidebar requests stream resources from every enabled addon that declares stream support.
`parsePlayableStreams` is the normalization boundary: keep direct HTTP(S) streams, prefer
structured filename/size/cache/seeder data, use conservative text fallbacks, clean display
titles, and retain `rawTitle`.

`resolution` and `source` are separate fields and must stay that way. Resolution is parsed from
`behaviorHints.filename` first, because a filename is a release name and is immune to the display
labels an addon may substitute for literal tokens; a standard abbreviation (`UHD`/`QHD`/`FHD`/`HD`)
is consulted only when no literal token exists. `4K` is normalized to `2160p` so one tier is not
split across two spellings. A source type such as `WEBRip` must never occupy the resolution slot -
doing so previously made `findClosestQualityStream` discard the stream and silently suppressed the
next-episode row.

Cache state is read from words before emoji, and an explicit negative wins. Decorative glyphs
appear in addon labels and must never be able to invert a stated cache status.

The list is grouped into resolution tiers with a per-tier ready count. Within a tier, cache state
is the primary sort key and the size toggle is secondary, because availability, not file size,
decides whether playback starts now. Each tier reveals as many rows as it has ready streams,
bounded to 5-15.

Stream loading is latency-shaped around its slowest optional part:

- **Subtitles never gate the list.** The OpenSubtitles lookup runs beside the addon fetches, and
  `renderStreams` paints immediately with an unknown-subtitle summary; when the answer lands it
  patches the badge only if the summary node is still connected (a replaced view ends the update,
  so no revision bookkeeping is needed).
- **Progressive results.** `loadAddonStreams` takes an `AddonStreamLoadOptions.onProgress` and
  calls it with the merged result each time an addon settles, so whatever has answered paints
  while the rest are still in flight. It rebuilds the list in addon order on every tick instead
  of appending, or a late addon would reshuffle rows the user is already reading. `loadStreams`
  skips an empty tick, so a first addon that fails cannot flash the empty state over a list that
  is still arriving. Because a repaint replaces the content node, `streamSizeOrder` lives at
  module scope (reset when a stream list opens) and `renderStreams` restores scroll position, so
  a newly arrived addon neither undoes the user's sort nor throws them back to the top.
- **Per-addon pipeline and timeouts.** `loadEnabledAddonStreams` runs each addon's manifest and
  stream call as one chain rather than as two global phases, so the slowest manifest cannot delay
  a faster addon's stream request. A `null` answer from the loader means "nothing to contribute,
  not a failure", which is how an addon without stream support stays out of both counts. Each
  addon races `STREAM_ADDON_TIMEOUT_MS` (45s) with its manifest capped at
  `STREAM_MANIFEST_TIMEOUT_MS` (10s). The stream budget is deliberately generous: results paint as
  they land, so it marks a host as *hung*, not merely slow. It was 15s, which cut off aggregating
  addons mid-answer on a single episode and turned "slow" into "no streams at all" behind a Retry
  that repeated the same failure. A timed-out addon counts as failed like any other rejection, and
  zero successful addons produces an error that distinguishes "nothing enabled" from "none
  answered".
- **Short-TTL session cache.** Successful per-title results are cached for 60s
  (`STREAM_CACHE_TTL_MS`) keyed on `type:videoId`, capped at 20 entries with oldest-first
  eviction (`createStreamCache`). Total failures stay uncached so Retry retries, and
  `applyConfiguration` clears the cache whenever the addon set actually changes.

Subtitle availability combines embedded stream metadata with OpenSubtitles results when an
IMDb-compatible video ID exists. Unknown metadata must remain visibly unknown rather than being
guessed: a cached stream shows a filled dot, an uncached one a hollow ring, and an unreported one
no dot at all.

### Automatic subtitles

On Popcorn file load, an explicit preferred subtitle language missing from mpv's track list
triggers a separate playback search. Any language skips it. Direct subtitle links supplied with
a stream travel only in PlayItem, including Next Episode, never in history or NowPlaying.
Enabled subtitle addons receive the
video ID within their declared types and ID prefixes. OpenSubtitles V3 also receives compatible
IMDb IDs. Manifest requests share the player's next-episode cache. Neither stream selection nor
the sidebar availability badge depends on this search.

`src/plugin/subtitles.ts` rejects other episodes, ranks exact release names, source, frame rate
and token overlap, and leaves conflicting cuts and frame rates for manual selection.
Cues past the duration plus five seconds rule out automatic selection of the unmodified file. If no normal match
works, `subtitle-sync.ts` can align a modestly overlong SRT to the selected embedded track.
Match cue boundaries, never text. Require two agreeing offsets or one unique long cue backed
by the runtime difference. The search budget counts active player time, excluding pauses and
long gaps between events. Buffer up to 12 recent cue boundaries during download, dropping
stale cues on seeks. Once downloads finish, local matching can wait through silent scenes for
the rest of this file without more requests. A manual track or visibility change cancels it.
While the corrected track is selected, an unused secondary slot can hold the hidden reference
to detect later edits. Leave an existing secondary track alone. Replace the temporary SRT via
sub-add then sub-remove because sub-reload discards language and title. Restore secondary state
on deselection or disposal. Give other providers a turn before exhausting the download budget. Track titles use the provider and safe
release name because IINA supplies the language. Missing metadata cannot guarantee sync.
HTTP callbacks collect timed text only. Player events use IINA’s OSD once at the first actual
subtitle download and once when mpv registers the first usable track. While awaiting alignment,
select one recoverable SRT as “Original timing” and read embedded cues from the hidden secondary
slot. Original captions may be off until matched. If the secondary slot is occupied or cannot be
borrowed, list the original without selecting it and keep matching on the embedded primary.
Only remove that entry after selecting a replacement and verifying the temporary path and track ID.
A manual selection cancels automatic replacement. No search, sync, pause or alternate-track messages.
Time-position and pause events load up to three temporary SRT, ASS or VTT tracks via mpv
`sub-add`, selecting the first viable one unless the viewer changed tracks or visibility.
Playback reset discards pending results and removes temporary files. Keep provider URLs out of
mpv commands and track titles.

### Playback and next episode

The sidebar keeps the stream list visible during playback startup. `PendingPlayback` in
`src/ui/app.ts` marks the requested release with `.srow--starting`/`aria-busy`, blocks a duplicate
press, and survives stream-list redraws. `NowPlaying` settles the mark; a 60s webview-only one-shot
timeout clears a start that never completes. URLs remain in memory, never in DOM attributes.
`ui/sidebar.css` disables the waiting animation for reduced-motion users.

`src/ui/app.ts` posts a `PlayItem` message. `src/plugin/main.ts` validates the URL, replaces playback through mpv, applies the media title, restores progress, records local history, and scrobbles when Trakt is connected. mpv events drive progress, watched thresholds, intro/credit controls, EOF handling, and next-episode presentation. The prefetched next stream is chosen by `pickNextEpisodeStream`: cached-first (a stream that can start now outranks a better one that cannot), then the user's preferred audio and subtitle languages (`preferredAudio`/`preferredSubtitle` preferences, unknown language states neutral, never negative), then closest resolution to the current stream with higher quality winning ties.

The next link is fetched when playback comes within `PREFETCH_LEAD_SEC` (300s) of the credits or the tail (`isNearEnd`), never when the episode starts: debrid links expire, and one fetched at the start was past `PREFETCH_FRESH_MS` (30 min) by the end of any longer episode, so Next Episode never played on hour-long shows. `updateNextEpisode` drives it from time-pos/pause events. The button is offered whenever a next episode exists; a press without a fresh link sets `nextRequestedAt`, fetches, and resumes if paused, because the reply may only be acted on from a player event. It waits for every addon up to `NEXT_REQUEST_WAIT_MS` (10s), then plays the best stream that has arrived, or opens the sidebar on the next episode's list when none has.

**A link that dies mid-episode** (expired or cut off) looks like the end of the file: IINA pauses, or a
jump lands on the last second, which used to mark the episode watched. `updateDeadStream` tells them
apart by `demuxer-cache-time`, which stays where reading stopped (`isShortOfEnd`), and holds back
progress, scrobbles and overlay while it lasts. `loadReplacement` asks the addons again - an old
address must not be reopened, since after a day or so one plays a short "expired" clip - and picks the
same release name, else the closest one. The reply only sends mpv a `script-message`; the resulting
`client-message` event is on IINA's main queue, where `reopenDeadStream` loads it with `start=` and the
same tracks. IINA unpauses every file it loads, so a paused viewer is paused again on
`playback-restart`. Stopping at the same spot twice, or finding nothing, opens the episode's list.
**Hung and dropped connections are retried first** (`RETRY_OPTIONS`, set on every `loadfile`). FFmpeg does
not retry a failed connect by default and mpv waits 60s for one, so on a line losing packets a single
hung jump froze playback for a minute and then read as the end of the file. On 2026-12-24 two real ones
took 62s. With the options and a 15s limit, IINA 1.5.2 carried on 16s after a hung jump or a cut connection,
on the same link; 2.10.0 stayed frozen. The limit is now 30s, because it also cuts off a server that is
only slow: at 15s one needing 20s never opened. IINA's mpv.log leaves out FFmpeg's own retry and HTTP error
lines, so their absence there proves nothing. An HTTP error such as 403 is not retried, so an expired link is still replaced at once.
**Redirects are followed once, before playback** (`followRedirects` in `src/plugin/http.ts`). FFmpeg follows
them again on every connection: 12 requests to open and 4 per jump on a real link with three. `startStream`
only stores a `StreamStart` and asks `curl` for one byte; the reply sends a `script-message`, and
`openPendingStart` loads the address on the main queue. Until then the old video keeps its own context and
progress. Anything but a 206 from a redirected http(s) address plays the original link, as does a stream
picked while a lookup runs, since IINA runs commands one at a time. `activeStreamUrl` stays the addon's link,
which is what the sidebar matches. When a file cannot open, IINA shows a blocking dialog and closes the
window, so no fallback after that point can work. Checked in IINA 1.5.2 against a local redirecting server.
**A link that opens but delivers nothing**: a file with tags after its index needs a jump to open, and when
that fails mpv is at the end with no position ever reported, which counted as watched. `updateDeadStream`
takes that as a dead link at the start, or at the resume point.
**A jump the server refuses** (Skip Intro, arrow keys) reads nothing, so `demuxer-cache-time` is
unavailable and IINA returns 0. That used to pass for a normal ending: the player sat paused on the last
second, the episode counted as watched, and no later jump helped, because mpv never contacts the server
again after a failed one. At the end of a good MKV or MP4 the last frames have always been read, even
after a jump there, so an end with nothing read is a dead link. `lastPosition` holds the target when mpv
reports it or `seekToSeconds` set it, else where playback was; the last 30s are ignored because mpv moves
there itself. A jump while the new link is being fetched lifts the flag briefly, so it moves the restart
position instead of cancelling the fetch. On 2026-12-24 old and new builds ran side by side in IINA 1.5.2
against a server refusing old links: only the old one got stuck. Needs IINA's default of keeping
the window open at the end of a file. IINA 1.5.2 passed 22 of 22 checks against a local server with
links expired on demand, and a real stream cut mid-play recovered through its addon with its tracks.
`mpv.eof-reached.changed` never fired in those runs; read the flag from another event instead.

### Skip segments and next episode

`src/plugin/intro.ts` owns the interval logic; `resolvePlaybackIntervals` in `src/plugin/main.ts`
takes the file's own chapters first, then compares the databases (`mergeSegments`). Where none agree,
the order below decides:

1. **mpv chapters** (`INTRO_CHAPTERS`, `RECAP_CHAPTER`, `CREDITS_CHAPTER`) — from the file
   itself, so always preferred and never needs a network call.
2. **AniSkip** — anime only, via a Kitsu→MAL mapping.
3. **IntroDB** (`https://api.introdb.app/segments?imdb_id=&season=&episode=`) — covers live action.
   No API key. Keyed on the **series** IMDb id plus season and episode, all of which
   `PlaybackContext` already carries. It answers **200 with null segments** when it holds nothing,
   so an empty answer is normal and must never be treated as an error.
4. **TheIntroDB** (`https://api.theintrodb.org/v4/media`) — fills what IntroDB lacks; no API key,
   30 requests per 10s. `buildTheIntroDbQueries` asks by IMDb id, then by `Media.tvdbId` only when
   the show is known but the episode is not (5xx or `no_submissions`). Never fall through on
   `media_not_found`: a TVDB id can name an older series, so Thousand-Year Blood War would get
   original Bleach timings. `TVDB_SEASONS` maps that show to TVDB season 17 explicitly, checked
   against IntroDB and AniSkip. It ranks below IntroDB because a third source sided with IntroDB
   in 22 of 34 disagreements. Its terms allow free, non-commercial client-side use; commercial use
   needs a licence, and attribution is requested rather than required.
5. **Tail fallback** — when no source supplied a credits interval, Next Episode appears in the last
   `NEXT_EPISODE_TAIL_SEC` seconds. It never widens a known credits interval, and is suppressed
   below `MIN_TAIL_DURATION_SEC` so short clips do not become one long tail.

A chapter called `OP`/`Opening` beats one called `Intro`: releases marking both use `Intro` for the
cold open, and skipping that skipped the episode. The last run of credits chapters wins. Every source is sanitized before it is merged, so a bad interval cannot block
a good one, and the databases are asked unless the chapters already supply intro, recap and credits.

**Databases vote.** Times are typed by people against whichever cut they had. Measured on 60 episodes of
30 shows in December 2026, with the audio neighbouring episodes share as the reference: taking the first
source with an answer landed Skip Intro over 2s into the story in 10 of 30 episodes (IntroDB 5s late on
Better Call Saul), and let one AniSkip entry for another cut outvote two databases that agreed, so Attack
on Titan S1E6 lost its last scene. Two databases that agree now win, and TheIntroDB supplies the edges
when it is one of them: 3 of 30. Credits are compared by start only, because IntroDB ends some before the
dubbing cast has rolled (Stranger Things S2 showed Skip Outro into more credits); of 54 episodes where
only TheIntroDB ran to the end of the file, 52 had nothing said afterwards, one a trailer, and one had
subtitles for another cut. Audio fingerprinting, as Plex and Jellyfin do, was considered and rejected: eight
shows without an intro on record shared at most 10s of audio, and Loki's credits share none.

**Skip Outro or Next Episode.** Credits with more than `POST_CREDITS_MIN_SEC` (10s) of file after
them are an outro to skip, however close to the end; Next Episode takes over once they are passed.
Credits that close the file offer Next Episode. The former 60s cutoff hid epilogues and previews:
of 48 anime episodes measured in December 2026, 30 hold 10-60s behind the ending song.

**Credits that begin before the ones on record.** Many shows run titles over artwork and only then roll
text on black; chapters and databases often mark the second part, which made Next Episode 1m46s to
2m46s late on five of 22 episodes measured. `src/plugin/credits.ts` reads the picture: from the last
line of speech (OpenSubtitles timing, `lastSpoken`) to the known credits, mpv saves a frame every 4s and
macOS's Vision, through `osascript`, returns its text. Two different credit cards within 30s are the
start (`isCreditText`); one is not, since some shows lay "Executive Producer" over the last scene. It
only ever moves the start earlier. Waiting for the last line also protects a scene between two parts
(Loki S1E4) and keeps frame grabs, which cost about two dropped frames each in 4K, out of scenes.
Rejected on the evidence: the last line alone (Breaking Bad S1E6 plays 85 wordless seconds of story),
and gating on visible subtitles (lyrics run over credits). English role names only. Replies store
state; player events paint.

Measured IntroDB coverage over 36 episodes of 12 popular shows: intro 92%, outro 97%, **recap 14%**.
Skip Recap is wired end to end, but the database rarely holds recap entries, so it seldom appears.

`sanitizeSegments` in `src/plugin/intro.ts` is the boundary for bad interval data, whatever
supplied it: nothing may end past the file duration - except credits, which are trimmed to it when
they overrun by up to 60s, since databases time them against slightly longer cuts, and dropped when
they start in the first half, which is an opening filed as credits - and an intro or recap must
also be shorter than `MAX_SKIP_SEGMENT_SEC` and end before the closing `NEXT_EPISODE_TAIL_SEC`. A rip chaptered
only `Intro` then `Credits` otherwise yields an interval spanning the whole episode, and skipping
it lands on the end of the file - which reads as the episode simply ending. Credits legitimately
run to the end and keep the duration rule alone. Overlay precedence is recap → intro → next,
since a recap runs before the intro.

Skip Intro appears `INTRO_LEAD_SEC` (3s) before the marked start, because markers run late: one
file has a chapter at 50s for an opening that starts at 48s. The original Jellyfin Intro Skipper used 5s. The action depends only on the current
position, so rewinding before the intro offers it again every time.

Interval resolution and next-episode prefetch are gated on `activePlaybackContext`: a file this
plugin did not start belongs to whatever opened it, and the overlay must not appear over another
plugin's playback.

Pressing Next Episode from the overlay posts `ShowNextEpisode` before `playItem`, so the sidebar
follows the player. Only end-of-file did that before, and skipping ahead left the stream list on
the episode that had just finished.

The overlay uses **simple mode** (`overlay.simpleMode()` + `setStyle` + `setContent`), not
`overlay.loadFile`. Loading a page is asynchronous, and clickability set while it is still loading
is silently lost, which breaks every interval starting near zero — a very common intro shape. Simple
mode has no load to race.

**`overlay.onMessage` must be registered after `overlay.simpleMode()`.** Activating a mode clears
the overlay and discards handlers registered beforehand, so a handler registered in
`iina.window-loaded` is wiped by the first `simpleMode()` call: the button renders, reports itself
clickable, posts its message, and nothing is listening. `ensureOverlayInitialized` therefore
activates the mode exactly once in `iina.window-loaded` and registers the handler immediately after; later updates only
call `setContent`. Do not move `simpleMode()` back into the show path — repeating it would clear
the handler again.

**HTTP continuations must not update the overlay.** IINA resolves HTTP promises on its
`com.apple.NSURLSession-delegate` queue, not the main queue. A 2026-10-02 playback-start crash
report traced `JavascriptAPIHttp.request` through `JavascriptAPIOverlay.simpleMode` into
`WKWebView.loadHTMLString`, which aborted inside WebKit. Initialization now happens at window
startup; skip database replies and next-episode prefetch only store state. `mpv.time-pos.changed`
and `mpv.pause.changed` paint it on IINA's main queue (including a paused seek or resume).
Synchronous chapter results can paint in `mpv.file-loaded`. No timer or polling was added.
Overlay updates are gated on `windowReady`, and playback revisions still reject stale replies.
The executable player-entry regression tests mock only IINA's native boundary, not the overlay
logic.

**Never enable native overlay clickability.** The 2026-10-09 IINA 1.5/macOS 27 crash stack passes
through `PluginOverlayView.hitTest`, whose synchronous WebKit query spins a nested native run loop.
The overlay stays visible but `setClickable(false)` avoids that path. `overlay-input.ts` shares
one clamped layout between CSS and a high-priority player mouse-down/up handler. Input coordinates
are window points, bottom-left origin; use `core.window.frame`, without Retina scaling or sidebar
offsets. Only a press inside the active button is consumed; its release stays consumed even when
cancelled, so it cannot become an IINA pause/fullscreen click. Drag, resize, changed playback/action,
or a hidden/closed overlay cancels activation. Keep the real button's inline `onclick` for
accessibility, and seek with `mpv.set("time-pos", …)` rather than `core.seekTo` or the mpv seek command.
No timers, DOM queries on pointer movement, or HTTP-driven painting were added.

Native synthetic-video checks on IINA 1.5 passed for Skip Intro and Next Episode in windowed and
1920×1080 fullscreen playback, resized-window targeting, accessibility activation, and repeated
pointer movement. The test used a separate temporary plugin and no user credentials; it was removed
afterward. Long-running provider playback still needs user validation. The reported premature stop
also had FFmpeg seek/MKV errors and early EOF; this overlay workaround does not repair bad stream data.

IINA 1.5.2 ran the packaged bundle on 2026-12-23 in a temporary plugin copy with synthetic videos,
a fake addon and the live skip databases: 21 of 21 checks passed for Skip Intro, Skip Outro, Next
Episode, TVDB fallback, near-end fetch, an expired link after a pause, a slow addon and no stream.
Presses went through the registered mouse handlers, not a physical click. It showed that IINA's
`http` **rejects** on an error status, with `statusCode` and `text` on the rejection. A second run the
same day used real cached streams of six episodes: Skip Intro, Skip Recap, Skip Outro and Next Episode all appeared and
landed correctly. Playback often stalled after a jump, but bare IINA stalled on the same files too
(4 of 6 jumps, Popcorn 5 of 6) while the video server delivered about 1 Mbit/s. Known gap: a
second `playItem` within milliseconds of the first starting loses its context, so no controls show.

Lookups are gated on the `skipSegments` preference (default **on**; `parseSkipSegments` treats an
absent value as on so existing installs keep the feature). Per the security rules below, failures log
`formatError(error)` only — never the id, URL, or response, which identify what is being watched.

### Watch history removal

Recently Watched cards carry a remove control. Because a card is itself a `<button>`, the control
cannot nest inside it and rides alongside in a `.card-slot` wrapper, positioned opposite the
watched badge. `src/ui/app.ts` drops the one node and posts `RemoveHistoryEntry`; `src/plugin/main.ts`
re-reads the stored history before filtering, persists, and broadcasts `HistoryUpdated`. A card
stands for a title rather than an episode, so `removeHistoryEntry` drops every entry sharing the
removed one's title - otherwise the episode before it takes its place on the next render. Removal is
immediate and has no undo. It is local only: `mergeWatchHistory` unions local and remote entries, so
an entry that still exists on Trakt returns on the next sync. Suppressing that would need a
tombstone list, which does not exist yet.

### Continue Watching

`latestPerTitle` (`src/shared/history.ts`) collapses history to one entry per title, the most
recent, since three episodes of one show are one thing in progress rather than three. The home
strip holds what is unfinished: an episode or film part way through, or a show whose last episode
is done and whose next one is ahead. Finished films wait in See all, which shows the full
collapsed history with watched marks intact.

History carries no episode list, so a card cannot name the next episode by itself. The strip
paints first, then `resolveUpNext` looks the show up and either rewrites the card with the
episode `findNextEpisode` reports - existing and aired - or removes it, because the show has
nothing to watch right now. A failed lookup leaves the card as it was and opens the show instead
of deleting something watchable. Episode lists are cached per session; failures are not cached.
The strip refills to `HOME_HISTORY_CARDS` as cards drop out, so lookups cost one per shown card
plus one per removal rather than one per history entry.

### Preferences, Trakt, and Simkl

`src/ui/preferences.ts` manages addon manifests and Trakt device authorization in IINA's preference webview. Composite preferences are stored as arrays/objects, not JSON strings. `src/plugin/preferences.ts` migrates legacy stringified values. Playback-side Trakt work is serialized in `src/plugin/trakt.ts`; transport failures must never interrupt playback, and local history remains the fallback.

Recent progress and exact watched episodes are separate persisted values. `watchHistory` remains
capped at 100 items for recent cards and resume positions. `episodeWatchState` stores compact
`season:episode` coordinates by show in separate `local` and `simkl` origins; episode rows use their
union plus watched entries still present in legacy history. Local playback adds a coordinate at the
existing 90% watched threshold. Disconnecting or changing Simkl credentials clears only the Simkl
origin.

Anime is addressed by MAL id in both directions. Simkl indexes each cour as its own show, so
`tt14986406` resolves only to Bleach's first cour and a season 3 scrobble sent as `show` plus an
IMDb id is answered with a 404 - which is how seasons 2 and 3 went missing from a live account
entirely. `src/plugin/anime.ts` owns the AniList sequel chain and turns Cinemeta coordinates into
`{malId, episode}` for the scrobble, and cour episodes read back from Simkl into Cinemeta
coordinates for the sidebar. `mapAnimeEpisode` and `mapCourEpisode` in `src/plugin/intro.ts` are
exact inverses over one shared walk of the chain; keep them that way. Verified live in September
2026: `anime: {ids: {mal: 56784}}` with episode 6 resolves to Bleach cour three's "The Holy
Newborn", which is Cinemeta's S3E6, while the same episode addressed by IMDb id 404s.

Anime never becomes an IMDb-keyed history entry or watched patch. Everything anime - the episode
marks and the Continue Watching card - comes from cour state stored raw in
`episodeWatchState.simklCours` and placed by `placeWatchedCours`, never by the preferences window,
which has no way to look up a chain. Placement merges rather than replaces: one Popcorn show spans
several Simkl cours and an incremental pull carries only the ones that changed. A show's own entry
does return its full episode list even under `date_from`, so `shows[]` patches still replace.

Scrobbling only ever tells Simkl about episodes played while it was connected, so
`uploadLocalHistory` sends the rest once: `pendingSimklUploads` diffs `episodeWatchState.local`
against what Simkl has, `uploadEpisodes` converts the difference into the numbering that
addresses each show, and `POST /sync/history` takes it. Without this a device that watched a
show for months tells another device nothing about it - a live account had Bleach seasons 2 and
3 locally and Simkl held only season 1. `lastUploadKey` stops the same set being resent every
five minutes. A show whose chain has not been looked up yet is left for a later sync rather than
sent under its IMDb id, which is the mistake this module exists to avoid.

`uploadLocalResume` does the same for positions rather than marks, posting `/scrobble/pause`
for every unfinished title. Watched marks and resume positions are separate channels on Simkl -
`/sync/history` carries one and `/sync/playback` the other - so backfilling only the first left
another device knowing an episode was reached but not where in it. `lastResumeKey` stops it being
replayed. `mergeWatchHistory` already keeps only the newest unfinished episode per title across
both devices, so the positions sent back are either new to Simkl or a repeat of what it reported.

`applyWatchedMarks` finishes history entries the marks say are done, before the merge that keeps
one unfinished episode per title. A device stops recording progress the moment playback ends, so
an episode watched to the end elsewhere stays here as part-watched, and being the most recent it
took that slot and hid where the other device actually was - Bleach sat at episode 7 of 54% while
the marks showed 11 watched and another device was 41% into episode 12.

The Simkl cursor moves only after what a pull returned is stored. `IinaSimklClient.sync` hands
back a `commit` that `syncRemoteHistory` calls after writing `watchHistory` and
`episodeWatchState`; a failed pull still records its error at once. Saving the cursor inside the
client, before the slower season placement, meant anything that stopped the sync in between -
IINA crashing eleven seconds after launch on macOS 27 did exactly this - moved the cursor past
changes that were never stored, and every later incremental pull asked for nothing. A live
account lost Bleach season 3 episodes 12-14 and all of season 4 that way. `commit` re-reads the
stored state and writes only the fields the pull owns, so a scrobble or upload saved meanwhile
survives. `FULL_PULL_VERSION` makes older state pull everything once; raise it whenever a fix
has to recover what an earlier fault dropped.

A cour merged into stored state keeps the episodes already known when the incoming one carries
none. `/sync/all-items` lists the shows whose watched state changed, while `/sync/playback`
reports a paused session whether or not it did, so an incremental pull can deliver a cour that
holds only a position. Reading that as "nothing watched" erased whole seasons that were never
re-sent - a live account lost Bleach's third cour down to the six episodes an older pull had
placed. `FULL_PULL_VERSION` 1 forced one full pull on state written before this was fixed.

Placement takes the airing order from Simkl's own `relations` first: each anime record carries
`prequel`/`sequel` links with `is_direct`, so `resolveSimklCourChains` climbs to the first cour and
walks back down without a second service having to be reachable. Simkl is where the watched data
came from, so it is always available when there is anything to place - AniList is not, and answered
403 for a day. A Simkl chain is used only when it starts where Cinemeta's first season does
(`alignsWithSeasons`): the relations follow the whole franchise and can open with material Cinemeta
gives no season, as Slime's does with a five-episode entry against a twenty-four episode season,
which would shift every later cour. AniList fills whatever the relations did not.

Resolved AniList chains are persisted in the `animeChains` preference and reloaded at startup. AniList is
the single point of failure for every anime feature here and it answered `403 The AniList API has
been temporarily disabled` for a day in September 2026; without the cache a restart during an
outage places nothing, which is exactly how a second device came up showing none of the seasons it
had already been told about. Only resolved chains are stored - a missing one may be nothing more
than that day's outage.

Placement seeks chain owners for the cours that cannot fall back on `ownsImdb` first, then for the
rest with whatever budget is left. Scanning for every cour at once never reached the break, so the
budget went on titles that never needed a chain while the ones that did stayed unplaced.

Chain lookups share one budget across placement and uploads within a sync, reset at the start of
`placeWatchedCours`. Without it a first run walks the whole history at once and AniList answers
429, which used to throw straight out of the upload path and abandon the sync.

Placement tries the sequel chain of a show already in the local history first, then the chain of
the cour's own IMDb id. When neither can place it, one fallback remains: `ownsImdb` records
whether `/search/id?imdb=` resolves back to that cour's own Simkl id, and only then is the cour
read as season one of that IMDb id. This is what keeps shows AniList cannot chain (Slime resolves
to a single-entry chain) and shows Cinemeta has never seen (Re:Zero's newest season has its own
IMDb id with no Cinemeta record) working, while refusing to place a cour whose id names a
different show - a live account had Slime's fourth-cour episodes 18-20 landing on season 1.
A cour that no route can place is left out rather than guessed at. New chain lookups are capped
per sync by `MAX_CHAIN_LOOKUPS_PER_PASS`, since AniList allows 90 requests a minute and a first
run would otherwise walk the whole history at once.

`syncRemoteHistory` runs at window load, when the sidebar opens, on `iina.window-main.changed`, and
on `RequestConfiguration` (searches and stream lists), at most every `HISTORY_SYNC_INTERVAL_MS`, or
`HISTORY_SYNC_RETRY_MS` after a failure. A pull usually ends after the home view is drawn, so
`HistoryUpdated` must repaint Continue Watching there too: `refreshHomeStrip` replaces only the strip,
and only when `homeStripKey` changed. Without it a finished sync stayed invisible until the view was
left, which read as Simkl needing Sync Now. Checked in IINA 1.5.2 against faked Simkl replies.

Simkl history sync keeps `/sync/activities` as its incremental gate and requests
`/sync/all-items/?extended=full_anime_seasons&episode_watched_at=yes&include_all_episodes=yes`,
adding `date_from` after the first successful pull. Each valid IMDb-backed show response replaces
only that show's Simkl coordinates, using `seasons[].number` with `episodes[].number` and only
episodes carrying the requested `watched_at` marker. That numbering is what matches the Cinemeta
coordinates the sidebar renders, for anime as well as shows - do not switch to the `tvdb` mapping
each anime episode also carries, which addresses the whole franchise (Bleach cour one is TVDB
season 17, not season 1). Verified against a live account in September 2026. Playback rows name the
title `anime` for anime and `show` otherwise, and the episode number `number`, so both spellings are
accepted. Missing or malformed episode lists leave stored state untouched, while an explicit empty
list clears the show. The recent-history merge retains every watched entry but only the newest
unfinished episode per title, so the latest pause/close checkpoint wins across devices. No live
playback polling was added. A `HistoryUpdated` message repaints an open episode list from its cached
episodes while retaining its selected season and scroll position.

## Engineering Rules

- Fix shared behavior at its owning normalization or state boundary, not independently in each caller.
- Reuse existing helpers and message contracts. Do not introduce provider-specific layers when `parsePlayableStreams` can normalize the data.
- Treat all network JSON and stored preferences as untrusted input. Parse defensively and preserve explicit `false` and `0` values.
- Keep unknown states distinct from negative states.
- Preserve request cancellation/revision guards in UI search, playback prefetch, and Trakt flows.
- Keep generated bundles consistent with sources. Never hand-edit `dist/` or `ui/dist/`.
- Do not predict which generated bundles should change. Run `bun run build` or `bun run package`, review the diff, and keep every tracked bundle the build regenerates.
- Add or update the smallest colocated regression test for every nontrivial branch, parser, lifecycle fix, or state transition.
- Preserve unrelated dirty files. Never reset, clean, overwrite, or stage them.
- Do not add dependencies when platform APIs, the standard library, or existing code covers the requirement.

## IINA Constraints

- Global and player plugin instances have different APIs and lifecycles. `global.ts` owns menu/player creation; `main.ts` owns player APIs.
- Do not add repeating JavaScript timers (`setInterval`) to plugin runtime entries. IINA 1.4.4 can retain the timer while unloading its weak plugin instance, causing a native crash when the callback calls an IINA API. Prefer IINA/mpv events.
- `utils.exec` settles a plugin's commands one at a time, each after its process has exited. A command
  that keeps running holds up every later one: `caffeinate -t 30` delayed a paste or a frame read by up
  to 30s until `sleep.ts` started it detached. Never await or directly run a long-lived process.
- Do not set the splash file icon at runtime. On macOS 27, `NSWorkspace.setIcon` through `osascript` faults inside IconServices and can take IINA down with it.
- A short player-side `setTimeout` currently delays sidebar display by 300 ms. Do not expand timer usage without verifying uninstall behavior.
- The preference webview exposes an asynchronous `window.iina.preferences` bridge, not the plugin runtime's full `iina` APIs.
- The sidebar and overlay must be loaded after `iina.window-loaded`.
- Plugin-created players are managed by the global API and are shut down when the plugin unloads.
- A preference value must contain no `null`, `undefined`, or non-finite number. IINA stores a
  plugin's preferences as a property list, which has no null: one anywhere in the value fails the
  whole write with "Unable to write preferences file: The data couldn't be written because of an
  error in the destination for the data", and every key that flush carried is silently lost. A
  movie's history entry holds `episode: null`, so on 2026-09-18 every sync write on a real store
  was being discarded - `lastSyncAt` had not moved for a day and `animeChains` never persisted,
  which in turn kept AniList answering 429. All plugin writes go through
  `createPlistSafeStore` (`src/plugin/preferences.ts`); never write to `iina.preferences`
  directly, and keep `plistSafe` free of the `undefined` identifier so the global bundle stays
  clear of it.
- The splash asset keeps its `.png` extension (`assets/Popcorn.png`). Without one macOS draws a
  blank document icon in the window, and the icon must not be painted on with an AppleScript at
  startup - that is what crashed IINA on macOS 27 (removed in 2.6.9). `SPLASH_URL_MARKER` matches
  by substring, and `setWindowTitle` still forces the title to "Popcorn".
- The global entry registers no `global.onMessage` listeners. On IINA 1.4.4 under macOS 27.0 (26A428)
  such a callback runs outside the context it was written in - it throws `ReferenceError` on a
  function declared beside it - and when it declares the sender-id second parameter, the next
  garbage collection aborts IINA in `JSC::SymbolTable::destroy` about eleven seconds after launch,
  every time. Bisected in September 2026: `(data, playerId) => {}` with an empty body crashes,
  `(data) => {}` does not, and copying the id or holding it on an object does not help. Posting to
  a window by label is not delivered either; by id and to all players is. So `global.ts` keeps the
  id `createPlayerInstance` returns, and the Popcorn window (created with
  `label: POPCORN_PLAYER_LABEL`) reports whether it is open through the `popcornWindowOpen`
  preference. Player-side listeners are unaffected but still take one parameter.
  `global.test.ts` enforces all of this.
- The root `Info.json`, entry bundles, preferences page, and declared assets must remain directly installable by IINA.

## Security and Privacy

- Manifest URLs may contain private debrid credentials. Keep paths and query strings blurred by default and never log, expose, or include them in screenshots, fixtures, docs, or errors.
- Validate external links against the Trakt allowlist in `parseTraktExternalLinkRequest`.
- Validate playback URLs as direct HTTP(S) before sending them to mpv.
- Do not print or commit Trakt Client IDs, Client Secrets, access tokens, refresh tokens, private addon URLs, or watch-history data.
- Keep `allowedDomains: ["*"]` changes deliberate: the plugin needs user-configured addon hosts, but every consuming path must validate expected data.
- Do not add bundled providers or features intended to bypass access controls. Users are responsible for accessing content they may legally view.

## Commands and Verification

Setup:

```sh
bun install
```

Fast checks during development:

```sh
bun test path/to/relevant.test.ts
bun run typecheck
```

Full source verification:

```sh
bun test
bun run typecheck
git diff --check
```

Build and package:

```sh
bun run build
bun run package
bun run verify:root-info
bun run verify:built-client-version
unzip -t xyz.brbc.popcorn.iinaplugin.iinaplgz
```

`bun run package` cleans and regenerates `dist/` and `ui/dist/`, then creates `xyz.brbc.popcorn.iinaplugin.iinaplgz`. The archive is a local artifact; the four generated JavaScript bundles are tracked.

Manual IINA checks are required for lifecycle behavior, plugin install/uninstall, `Shift+P`, sidebar visibility, real addon responses, playback, overlay timing, and Trakt browser/device interaction.

## Git and Release Safety

- Never add Cursor Agent, Cursor, Codex, Claude, or any AI identity as author, committer, or co-author.
- Before every commit or push, verify both identities are exactly `Justaway41 <kritarthasapkota999@gmail.com>`:

```sh
git config user.name
git config user.email
git var GIT_AUTHOR_IDENT
git var GIT_COMMITTER_IDENT
```

- Stage only files belonging to the current task.
- Do not push, create a release, tag, or publish unless the user explicitly requests it.
- For releases, update `Info.json` version and monotonically increasing `ghVersion`, rebuild tracked bundles, run the full checks, then create the GitHub release. Publishing a release triggers `.github/workflows/release.yml`, which builds and uploads the plugin archive.
- Never install a local and published package with the same `identifier` simultaneously; IINA treats that as a duplicate plugin.

## Current Working State

The `2.10.1` release raises `ghVersion` to 34: hung and dropped connections are retried, redirects are
followed once before playback, and a link that opens but delivers nothing is replaced. It passed 9 of 9
checks on a real stream in IINA 1.5.2. When testing, turn off App Nap (`NSAppSleepDisabled`): with IINA in
the background macOS starves it while it buffers, and jumps that take 4s hang for a minute.

The `2.10.0` release raised `ghVersion` to 33: databases vote on skip times, credits are found by reading
the picture, and a jump the server refuses gets a new link instead of ending the episode.

The `2.9.1` release raised `ghVersion` to 32 and makes a finished Simkl sync show on the home screen.

The `2.9.0` release raised `ghVersion` to 31 and added TheIntroDB, Skip Outro before a closing scene,
a next-episode link fetched near the end, and replacement of a link that dies while watching. All are
described in their runtime-flow sections above.

The `2.8.0` release raised `ghVersion` to 30 and added automatic subtitle downloads, timing
alignment and safer overlay input. The identifier stays unchanged to preserve settings.
Install only one copy of Popcorn at a time.
IINA 1.5.2 verified English alignment on the actual Doctor X S01E01 stream at the opening,
after skipping to 00:49.5 before the first cue (English begins at 01:07.252), and resuming
at 29:59.7. Synthetic playback with sampled timings verified the later edit and
backward seek. No full episode playback test was performed.

Debugging handoff: `docs/superpowers/specs/2026-09-18-navigation-simkl-debug-findings.md` records
the confirmed next-episode and Simkl cross-device sync failures with their reproductions. S1-S7 and
N2-N7 are fixed and carry regressions; its "Still Open" section lists what is not (Previous Episode
and where it appears, EOF event ordering, remote unwatch convergence, and the Simkl header and
cross-mapping follow-ups). Read it before changing either area.

As of 2026-08-27:

- `2.0.0` is released: the sidebar declutter (resolution tiers, season chip strip, `quality` split
  into `resolution` + `source`) and the uninstall-crash fix.
- `2.1.0` adds skip segments backed by IntroDB with a next-episode tail fallback, watch-history
  removal, and navigation fixes: the season is restored when returning from a stream list, a search
  query survives a Movies/TV switch, and the search field has a clear control. All are described in
  their runtime-flow sections above and verified in IINA.
- `2.2.0` adds Simkl scrobbling beside Trakt. Both targets run from one funnel, `sendScrobble` in
  `src/plugin/main.ts` (renamed from `sendTrakt`, with `traktStopSent` renamed `scrobbleStopSent`),
  and each is enabled only by its own credentials being present. `src/shared/simkl.ts` is far
  smaller than the Trakt module because Simkl's scrobble paths and body are identical to Trakt's —
  so `buildScrobblePayload` is reused — and Simkl needs no client secret and issues long-lived
  tokens, removing the refresh, expiry, and reconnect handling entirely. Authorization is Simkl's
  PIN flow.
- `2.2.1` adds Simkl history sync, which the shipped `2.2.0` client lacked: it only ever posted, so
  anything watched on another device stayed invisible. `syncSimklHistory` mirrors the Trakt sync and
  stores the `/sync/activities` `all` timestamp as a cursor. Simkl suspends client ids that pull the
  full list every time, so `/sync/activities` runs first and later pulls include `date_from`. Exact
  per-episode state is now stored outside the capped recent list as described above.
- `2.3.0` reworks Recently Watched into Continue Watching, hardens skip-segment data against
  intervals that seek out of the episode, keeps the overlay off playback Popcorn did not start, and
  moves the sidebar with the player when Next Episode is used. The skip-intro fix is a guard on the
  data, not a confirmed reproduction: the reported symptom was Skip Intro ending the episode, and an
  over-long chapter interval is the plausible cause. If it recurs, capture the file's chapters.
- `2.3.1` is a correctness release: `historyKey` falls back to `providerId`/`id` so distinct
  provider-only titles no longer collapse on Trakt/Simkl sync; aborted searches and episode loads
  can no longer render stale results over a newer view; the Simkl PIN poll survives transient 5xx
  and network errors like Trakt's poller; the startup sync chain carries a `.catch`; `playItem`
  rolls back state when `loadfile` throws; failed Kitsu→MAL lookups are no longer cached for the
  session; and the Continue Watching strip refills on removal/dropout and removes itself cleanly
  when emptied (title falls back to Browse/Trending).
- `2.4.0` shapes stream loading for latency: the OpenSubtitles lookup no longer gates the list
  (the summary badge patches in when the answer lands, touching only that text node); every
  addon manifest and stream call races a per-addon timeout so one hung host cannot hold the
  list hostage; successful per-title results cache for 60s keyed on `type:videoId` (20 entries,
  oldest-first eviction, cleared whenever the addon set changes, total failures stay uncached);
  and manifests prefetch in the background as soon as configuration arrives, so opening a title
  never waits on a manifest round trip first.
- `2.4.2` makes the stream list paint progressively. This is the fix for "No stream addon
  answered in time" appearing instead of any streams at all. The 2.4.0 timeout was wired as a
  deadline on the whole result - nothing rendered until every addon had answered or been cut off,
  a late answer was discarded rather than shown, and the manifest phase spent the same clock
  before a stream request could even start, so a slow aggregator became a permanent failure
  behind a Retry that repeated it. See the Streams section for the shape it has now. Verified in
  IINA against a real episode.
- `2.4.1` tunes the next-episode path: zero successful addons now distinguishes "nothing enabled"
  from "none answered" (its 15s per-addon timeout is superseded by the entry above); the recommendation card is gone (the overlay's Next Episode button is the way
  forward, and the sidebar still opens the next episode's fresh list at EOF); the prefetch is
  chosen by `pickNextEpisodeStream` (cached-first, then `preferredAudio`/`preferredSubtitle`,
  then closest resolution) and fetched near the end of the episode; see
  Playback and next episode.
- Simkl was chosen over routing through a self-hosted CrossWatch instance after Trakt limited free
  accounts to one connected community app. The CrossWatch design is kept at
  `docs/superpowers/specs/2026-08-12-crosswatch-scrobble-design.md` and its implementation on the
  `feat/crosswatch-scrobble` branch; both are superseded by the Simkl design beside it. Simkl has no
  such limit, so no relay is needed.
- `SetMediaType` and `RequestConfiguration` are independent messages with no ordering guarantee, so
  a configuration reply can still carry the previous media type. `applyConfiguration` holds a local
  switch in `pendingMediaType` until the plugin echoes it back; without that, switching type while a
  search is showing flips straight back, because only the search path refreshes configuration.
- The old uninstall crash was an IINA 1.4.4 `SIGTRAP` in `JavascriptAPIPreferences.get(_:)`
  invoked by the removed global polling timer. The 2026-10-02 uninstall report is different:
  the user confirms no crash report, and the 15:11 session logs an orderly `App will terminate`.
  Native `JavascriptAPIGlobal.cleanUp` closes the managed player and immediately shuts it down.
  Closing puts it into `stopping`; `PlaybackInfo` rejects `stopping` → `shuttingDown`, but
  `PlayerCore.shutdown` sends mpv quit anyway. When stop finishes, `mpvHasShutdown` sees a state
  other than `shuttingDown`, mislabels it an mpv-initiated exit and calls `NSApp.terminate`.
  This is an IINA teardown state-machine defect, not expected plugin behavior or a new native
  crash. The plugin API exposes no unload hook or managed-player shutdown-state setter; do not
  pretend a JS guard fixes this or change the user's quit preference. Workaround: close the
  Popcorn player first, let playback stop, then uninstall from the still-open Preferences.
  Native code supports this workaround (`stop` leaves an idle player idle), but real IINA
  uninstall still needs manual verification. Permanent correction belongs in IINA's cleanup.
- `.media-card` must keep `display: block` and `width: 100%`. It is a `<button>`, so as soon as it
  stops being the direct grid item (as it does inside `.card-slot`) an intrinsic width takes over
  and the poster image's natural size blows out the grid. Chrome shrink-to-fits and hides this;
  IINA's WebKit does not, so headless checks cannot catch that class of regression.
- Loading skeletons mirror the geometry they resolve into rather than reusing one poster grid;
  `getSkeletonCells` names the bands per view and the heights in `ui/sidebar.css` are matched to
  the real elements, so content does not move when a fetch resolves. Changing a row's box model
  means updating its `sk-*` counterpart.
- The package archive is `xyz.brbc.popcorn.iinaplugin.iinaplgz`; releases attach the CI-built
  archive under the same filename.
- Existing untracked historical plan/spec files under `docs/superpowers/` are user-owned. Do not delete, rewrite, or stage them unless explicitly requested.

Remove or revise current-state entries as soon as they are committed, verified, resolved, or superseded.

- `2.5.0` makes a failed Simkl sync visible and recoverable. Three defects compounded: the only
  trigger was `iina.window-loaded`, so a window left open never pulled again and a failure waited
  for the next window; `request` replaced every transport rejection with the fixed string
  `Simkl request failed.`, and both catch blocks in `simklScrobble` and `syncSimklHistory` did the
  same, so no reason ever survived; and preferences reported any failure as
  `Connected · Last scrobble failed` with no last-synced time and no retry. `transportError` now
  keeps the reason and strips URLs (the pin path carries the client id in its query string),
  `SimklState.lastSyncAt` records the last successful pull, preferences gained a Simkl Sync Now
  button, and `syncRemoteHistory` runs on `RequestConfiguration` behind
  `HISTORY_SYNC_INTERVAL_MS`. Sync Now runs on the webview's `fetch`, not `createIinaTransport`:
  if it succeeds where startup sync fails, the fault is in the IINA HTTP transport. The underlying
  cause of the reported failure is still unknown - this change is what makes it reportable.
  `pickNextEpisodeStream` also stops ranking resolution by absolute distance: with 1080p playing
  and only 720p and 2160p on offer, the nearest was the lower one, so a higher-quality stream was
  passed over. It now prefers the resolution already playing and otherwise the highest available.
  `languageRank` treats the `Dual Audio`/`Multi`/`Other` labels as unnamed rather than as a
  mismatch, because scoring them below a stream that reports no language at all buried the pick
  most likely to carry the preferred audio. Cache still outranks language, by request.
  The overlay gained a fourth action, `credits` / Skip Outro. A credits interval used to mean
  Next Episode wherever it fell, so an anime ending song at 19:00 of a 24:00 episode offered to
  leave an episode that still had a scene in it. The current rule is in the skip-segment section. An interval longer than `MAX_SKIP_SEGMENT_SEC` is bad data and is
  offered as neither. The tail fallback is no longer suppressed by the presence of credits, so an
  episode that plays on past its outro still offers Next Episode at the end.
  The next-episode pick now reads `current-tracks/audio/lang` and `current-tracks/sub/lang` and
  prefers those over the standing preference, which only applies when the file names no language.
  A setting cannot know that one show is watched subbed and another dubbed, so an anime played in
  Japanese was followed by an English dub of the next episode. `und` is discarded rather than
  treated as a preference, since it would rank every stream naming a language as a mismatch.
  The `preferenceDefaults` for `preferredAudio` and `preferredSubtitle` shipped as `English`,
  which is what actually caused the report: nobody had chosen it, but it ranked an English dub
  above a cached Japanese release. They now default to `""` - the "Any language" option the
  preferences page already offered - so language only re-ranks when the viewer asks for it or
  the playing file says what it is. An explicit stored choice is untouched by the change.
  Cache still outranks language, so an uncached stream in the right language can still lose.
  The wrong-episode report turned out to be a wrong *show*: an addon answers one IMDb id with a
  show's spin-offs too, and each of them has an episode with the requested number, so nothing in
  the stream list told them apart. A live query for `tt0988818:1:11` returned 93 streams of which
  28 were parsed as a different show - `Gintama Mr Ginpachis Zany Class`, `Gintama. Porori-hen` -
  and every language setting picked one of those. Two signals now guard the pick, both ahead of
  the older ones. `parseReleaseShowTitle` reads the title the addon parsed from the first line of
  a stream description (`showTitle` on `PlayableStream`) and compares it with the show being
  watched; a title is only trusted when a season, episode, or year marker follows it, because
  description layout is the user's choice of formatter, and an unreadable one leaves every stream
  equal rather than ranking the list as a mismatch. `releaseTokens` then keeps the next episode in
  the release already playing, comparing the words of `current-tracks`' filename with each
  candidate's, numbers dropped so an episode number and a per-file checksum cannot break a match.
  `behaviorHints.bingeGroup` looks like the field for this but is not: AIOStreams fills it with
  quality, codec, and group only, so the spin-off and the main series share one.
  `filterStreamsToShow` applies the same title check to the sidebar list, in `renderStreams` so
  both the progressive repaint and the final render use it. It removes only titles that are this
  show's name with words added or removed - the spin-off shape - never an unrelated string, since
  an addon listing the show as `Attack On Titan` or `L'attacco Dei Giganti` shares no word with
  `Shingeki no Kyojin` yet is the same show; an early version keyed on exact matches and hid 180
  of 284 valid streams. A parenthesised alias is dropped before comparing. Filtering engages only
  when some stream does name the show, so an addon that spells every title differently leaves the
  list whole. Known cost: a season-qualified variant of the right show (`Shingeki No Kyojin I`) is
  treated as narrower and hidden - 6 of 284 in the measured case, all duplicated by kept rows.
  `ConfigurationPayload.nowPlaying` carries the playing episode id and stream URL, so a stream
  list opened for that episode marks the row it came from (`.srow--playing`) and any other
  episode marks nothing. The sidebar asks for configuration before every stream list, which is
  exactly when it needs this, so no separate message or live update is involved. A debrid addon
  mints a fresh URL for the same file on every request, so `isPlayingStream` matches on the
  release name as well as the URL; `PlayItemPayload.releaseName` carries it from the row the
  viewer clicked. Matching on URL alone silently never marked anything.
  The configuration reply alone was not enough either: a viewer starts a stream from a list that
  is already on screen and never reloaded, so the value delivered with it always predated the
  playback it described. A `NowPlaying` message is posted as playback starts, fails, or ends, and
  `applyPlayingMarks` retoggles the class on the rows in place - rebuilding would discard the open
  tier and scroll position for a one-class change. Rows carry `data-release` only, never their
  URL: a stream URL can hold private debrid credentials and must not sit in the DOM.
- AniSkip is reached through AniList, not ani.zip, and is no longer gated on the item looking
  like anime. Two general defects were behind "no Skip Intro" on show after show, found by
  running the lookup chain over a corpus rather than fixing one title at a time:
  - AniSkip keys its timings by cour (one MyAnimeList entry per cour), while Cinemeta numbers a
    show in seasons. ani.zip mapped an IMDb id to a single MAL id - the first cour's - so every
    season past the first asked AniSkip for the first season's episode of that number: wrong
    timings, not missing ones. ani.zip also had no entry at all for many titles (`tt14986406`,
    Bleach TYBW, maps nowhere; its own index points that show's MAL entry at the original
    Bleach). `loadAnimeChain` now searches AniList by title (`parseAniListRoot`, which accepts a
    result only when one of its titles is the name asked for, so live action resolves to
    nothing) and walks `SEQUEL` relations (`parseAniListSequel`) into the franchise's cours in
    airing order; `mapAnimeEpisode` then places a Cinemeta season and episode in that chain by
    consuming episode counts, so Attack on Titan S3E15 becomes *Season 3 Part 2* episode 3.
    Chains are cached per title for the session; a failed request is never cached, because a
    rate limit (AniList allows 90/min) must not read as "not anime" until restart.
  - AniSkip's `episodeLength` parameter filters submissions to within about fifteen seconds of
    the runtime given, and the plugin passed mpv's exact duration. A rip cut differently from
    the submitter's therefore answered 404: a 1443s Bleach file against a 1475s submission had
    an opening on record and showed nothing. The request now passes `episodeLength=0` for every
    submission and `parseAniSkipInterval` picks the nearest runtime, within
    `RELEASE_LENGTH_TOLERANCE_SEC`.
  Coverage is still bounded by what the databases hold: Bleach TYBW seasons 2-4 answer 404 from
  AniSkip under their correct ids and IntroDB has only season 1; TheIntroDB holds all four. The corpus run that verified the chain
  is recorded here; rerun something like it before touching this area again rather than testing
  on one title. Corpus, 2026-09-03, running the plugin's own functions against live services
  (`before` is the 2.5.0 chain: ani.zip's first-cour id and AniSkip filtered on exact runtime):

  | show | ep | before | after | IntroDB |
  | --- | --- | --- | --- | --- |
  | Bleach TYBW | S1E6 | no mal id | 41467 ep 6: op+ed | intro |
  | Bleach TYBW | S3E6 | no mal id | 56784 ep 6: 404 | none |
  | Attack on Titan | S3E15 | op (season 1's) | 38524 ep 3: op+ed | intro+outro |
  | Attack on Titan | S4E20 | op (season 1's) | 48583 ep 4: op+ed | intro+outro |
  | Gintama | S1E11 | 404 | 918 ep 11: op+ed | intro |
  | Jujutsu Kaisen | S2E5 | op+ed (season 1's) | 51009 ep 5: op+ed | intro+outro |
  | Demon Slayer | S2E3 | op+ed (season 1's) | 49926 ep 3: 404 | intro+outro |
  | Frieren | S1E5 | 404 | 52991 ep 5: op+ed | intro+outro |
  | Re:Zero | S2E5 | 404 | 39587 ep 5: 404 | intro+outro |
  | Spy x Family | S1E3 | op+ed | 50265 ep 3: op+ed | intro+outro |
  | My Hero Academia | S3E10 | op+ed (season 1's) | 36456 ep 10: op+ed | intro+outro |
  | Hunter x Hunter | S1E5 | op+ed | 136 ep 5: op+ed | intro+outro |
  | One Piece | S21E40 | op | 21 absolute ep 930: op | - |
  | Breaking Bad, The Office, Game of Thrones, Severance | - | no mal id | not anime | intro+outro |

  Skip Intro from some source: 13 of 14 anime episodes; the one miss was Bleach TYBW season 3,
  which TheIntroDB has since covered. Every "before" marked "season 1's" was wrong data that looked right.
- The skip databases run together rather than one after the other. Chained, the anime id lookup
  sat in front of IntroDB, so a slow or unreachable lookup withheld an intro IntroDB already had
  and Skip Intro stopped appearing. `mergeSegments` then compares them, whoever answered first.
- The overlay's Next Episode transitioned and IINA then died: that session's log ends with no
  `App will terminate`, and IINA stopped logging ~49s before the process went while mpv kept
  decoding, so its main thread froze. The cause is NOT established. A first theory blamed the
  68 GB `Episode 11.mkv` the transition loaded and gated autoplay on file size, then on bitrate;
  both were wrong and were reverted. The user watches that file by choice as the best version in
  the list and it plays normally, so size is not the discriminator, and the seek bursts around
  the transition appear in sessions that exited cleanly too. Do not re-add a size or bitrate
  ceiling on autoplay without evidence: it discards the best quality on offer to chase an
  unproven cause. The one real defect found while investigating is the re-entrancy below.
- `postNowPlaying` is posted from mpv events only. It was called inside `playItem`, which runs
  inside a sidebar or overlay message callback, so it posted into the webview from within a
  webview message handler. Do not move it back. The prefetched next episode carries
  `releaseName` as well: it was set only on the sidebar's own click payload, so an episode the
  overlay started reported no release and its row could never be marked once the debrid link was
  reissued for the reloaded list.
- Chapter names are matched by `INTRO_CHAPTERS` and `CREDITS_CHAPTER` rather than an exact list.
  `Ending Song`, `ED1`, and `NCOP` are ordinary in anime releases and were all missed, leaving
  files looking unchaptered. Matching stays anchored so `Endcard` and `Introduction` do not match.
- Multi-cour anime reaches Simkl only when addressed by MAL id; see the Simkl section above.
  The evidence, so nobody re-derives it: `search/id?imdb=tt14986406` returns one 13-episode show
  covering cour one, cours two and three are separate Simkl shows carrying `imdb: tt0434665` (the
  2004 series they continue), and Cinemeta's TMDB id for the show, 215105, is not indexed by
  Simkl at all. So neither the IMDb id nor the TMDB id can address a later cour, and anime
  watched state cannot be keyed by IMDb id on the way back in either.
- feature behavior or supported scope;
- file/module ownership or runtime flow;
- commands, tests, packaging, versioning, or release process;
- IINA lifecycle assumptions or platform constraints;
- security/privacy rules;
- known issues or active work another agent must preserve.

Do not turn this into a chronological changelog. Replace stale facts with current facts. Small refactors or fixes that do not change any item above do not need a handbook edit.

If this handbook conflicts with current code, stop, verify the code path, and update the handbook as part of the task. If it conflicts with an explicit user instruction, follow the user instruction and then update the handbook.
