import type { AddonManifest, StremioAddon } from "../shared/addons";
import { historyContextId } from "../shared/history";
import type { PlaybackContext } from "../shared/messages";
import {
    buildOpenSubtitlesUrl, buildStremioResourceUrl, isCompatibleSubtitleId, isSubtitleUrl,
    normalizeLanguage, type StreamSubtitle
} from "../shared/stremio";
import type { JsonClient } from "./http";
import { createCueMatcher, currentCue, followReference, hideReference, secondaryAvailable, shiftSrt } from "./subtitle-sync";

const languages: Record<string, string> = {
    en: "eng", ja: "jpn", hi: "hin", es: "spa", fr: "fra", de: "deu", ko: "kor",
    zh: "zho", it: "ita", pt: "por", ru: "rus", ta: "tam", te: "tel", ar: "ara"
};

export function subtitleLanguage(tag: string): string {
    const code = tag.trim().toLowerCase().split(/[-_]/)[0];
    return normalizeLanguage(code.length === 2 ? languages[code] || code : code);
}

interface Candidate {
    url: string;
    provider: string;
    release: string;
    score: number;
    match: string;
    automatic: boolean;
}

// The player already displays the language. Never use a URL or a path as a track label.
function trackLabel(value: string): string {
    if (/[\x00-\x1f\x7f/\\?#@=]|%[a-f\d]{2}/i.test(value)) return "";
    const label = value.trim().replace(/\.(srt|ass|ssa|vtt|mkv|mp4)$/i, "");
    return label.length > 68 ? label.slice(0, 29) + "…" + label.slice(-36) : label;
}

function stem(value: string): string {
    return value.toLowerCase()
        .replace(/\.(srt|ass|ssa|vtt)$/, "")
        .replace(/[._ -](en|eng|english|sdh|hi)$/, "")
        .replace(/\.(mkv|mp4|avi|m4v)$/, "")
        .replace(/[^\p{L}\d]/gu, "");
}

function source(name: string): string {
    return name.toUpperCase().replace(/[ ._-]/g, "").match(/WEBDL|WEBRIP|BLURAY|UHDTV|HDTV|DVDRIP|BDRIP/)?.[0] || "";
}

function edition(name: string): string {
    return name.toLowerCase().replace(/[ ._’-]/g, "").match(/extended|directorscut|theatrical|uncut|remastered/)?.[0] || "";
}

function episodeOf(name: string) {
    const match = /(?:^|[^a-z0-9])(?:s(\d{1,3})[ ._-]*e|(\d{1,2})x)(\d{1,4})(?!\d)/i.exec(name);
    return match ? { season: Number(match[1] || match[2]), episode: Number(match[3]) } : null;
}

export function subtitleCandidates(
    data: unknown, provider: string, language: string, release: string, fps: number,
    episode = episodeOf(release)
): Candidate[] {
    if (!data || typeof data !== "object" || !("subtitles" in data) || !Array.isArray(data.subtitles)) return [];
    const origin = source(release);
    const cut = edition(release);
    const filename = stem(release);
    // Numbers distinguish H.265 from H.264 and AC3 from AAC. Keep them for this file,
    // unlike next-episode ranking where numbers change between episodes.
    const tokens = new Set(release.toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean));
    return data.subtitles.flatMap((item) => {
        if (typeof item?.lang !== "string" || subtitleLanguage(item.lang) !== language ||
            typeof item.url !== "string" || !isSubtitleUrl(item.url)) return [];
        const names = [item.movieReleaseName, item.subtitleFileName, item.filename, item.name, item.release]
            .filter((name): name is string => typeof name === "string");
        if (episode) {
            if ((Number(item.season) > 0 && Number(item.season) !== episode.season) ||
                (Number(item.episode) > 0 && Number(item.episode) !== episode.episode)) return [];
            for (const name of names) {
                const found = episodeOf(name);
                if (found && (found.season !== episode.season || found.episode !== episode.episode)) return [];
            }
        }
        const name = names.join(" ");
        const words = new Set(name.toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean));
        let shared = 0;
        for (const word of words) if (tokens.has(word)) shared++;
        const overlap = shared / Math.max(tokens.size, words.size, 1);
        const exact = Boolean(filename) && names.some((value) => stem(value) === filename);
        const other = source(name);
        const rate = Number(item.fpsMilli) / 1000 || Number(item.fps);
        const compareRate = fps > 0 && rate > 0;
        const otherCut = edition(name);
        const conflict = (origin && other && origin !== other) ||
            (compareRate && Math.abs(rate - fps) >= 0.05) ||
            (otherCut !== cut && Boolean(otherCut || other));
        const match = conflict ? "Different release" : exact ? "Filename match" : other || "Unverified";
        const score = (conflict ? -20 : 0) + (exact ? 10 : 0) + (origin && origin === other ? 3 : 0) +
            (compareRate ? 1 : 0) + overlap;
        const label = [item.subtitleFileName, item.filename, item.movieReleaseName, item.release, item.name]
            .filter((value): value is string => typeof value === "string")
            .map(trackLabel).find((value) => value && subtitleLanguage(value) !== language) || "";
        return [{ url: item.url, provider: trackLabel(provider) || "Addon", release: label,
            score, match, automatic: !conflict }];
    });
}

export function subtitleFormat(text: string): string {
    if (!text || text.length > 5000000 || /\x00|<html\b|<!doctype/i.test(text)) return "";
    if (/^Dialogue:\s*[^,]*,\d+:\d\d:\d\d\.\d+/im.test(text)) return "ass";
    if (/^\s*(?:\d+:)?\d\d:\d\d[.,]\d+\s*-->\s*(?:\d+:)?\d\d:\d\d[.,]\d+/m.test(text)) {
        return text.trimStart().startsWith("WEBVTT") ? "vtt" : "srt";
    }
    return "";
}

// A final cue beyond the video is evidence of a different edit. A short last cue
// proves nothing, since the credits may run for several minutes without dialogue.
export function exceedsDuration(text: string, duration: number): boolean {
    if (!(duration > 0)) return false;
    const end = /(?:-->\s*|^Dialogue:[^,]*,[^,]*,)(?:(\d+):)?(\d\d):(\d\d)[.,]/gim;
    for (const match of text.matchAll(end)) {
        if (Number(match[1] || 0) * 3600 + Number(match[2]) * 60 + Number(match[3]) > duration + 5) return true;
    }
    return false;
}

function hasLanguage(language: string): boolean {
    const { mpv } = iina;
    const count = mpv.getNumber("track-list/count");
    for (let i = 0; i < count; i++) {
        const key = `track-list/${i}`;
        if (mpv.getString(key + "/type") !== "sub") continue;
        const tag = mpv.getString(key + "/lang") || "";
        if (subtitleLanguage(tag) === language) return true;
        if (!tag || tag === "und") {
            const title = mpv.getString(key + "/title") || "";
            if (title.split(/[^a-z]+/i).some((word) => subtitleLanguage(word) === language)) return true;
        }
    }
    return false;
}

// HTTP callbacks only collect data. Existing player events apply local files so a slow
// subtitle host cannot block a synchronous mpv command or touch a replacement episode.
export function startSubtitleSearch(
    context: PlaybackContext, preference: string, release: string, addons: StremioAddon[],
    manifest: (addon: StremioAddon) => Promise<AddonManifest>, json: JsonClient, tracks?: StreamSubtitle[]
) {
    const language = subtitleLanguage(preference);
    const code = Object.values(languages).find((tag) => normalizeLanguage(tag) === language) || "";
    if (!code || hasLanguage(language)) return null;
    const { mpv } = iina;
    const id = historyContextId(context);
    const type = context.media.type;
    const fps = mpv.getNumber("container-fps");
    const episode = context.episode || episodeOf(release);
    const initial = mpv.getString("sid");
    const visible = mpv.getFlag("sub-visibility");
    const started = Date.now();
    const candidates = subtitleCandidates({ subtitles: tracks }, "Stream", language, release, fps, episode);
    // Prefer a provider's own sidecar over a generic match, while keeping exact releases first.
    for (const candidate of candidates) candidate.score += 2;
    const files: string[] = [];
    const queried = new Set<string>();
    let pending = 0;
    let closed = false;
    let downloadStarted: number | undefined;
    let lastTick = started;
    let elapsed = 0;
    let paused = mpv.getFlag("pause");
    let selected = false;
    let downloadComplete = false;
    let original: { path: string; id: string } | undefined;
    type Download = { text: string; format: string; candidate: Candidate };
    type Matcher = NonNullable<ReturnType<typeof createCueMatcher>>;
    let ready: Download | undefined;
    const recovery: Array<{ download: Download; match: Matcher }> = [];
    const reference = initial && /^\d+$/.test(initial) && !mpv.getFlag("current-tracks/sub/external") ? initial : "";
    let hidden: ReturnType<typeof hideReference>;
    let following: ReturnType<typeof followReference> | undefined;
    function releaseReference() {
        hidden?.dispose();
        hidden = undefined;
        following = undefined;
    }
    let searching = true;
    // Only retain boundaries, never dialogue. Early cues can pass before the SRT arrives.
    const cues: NonNullable<ReturnType<typeof currentCue>>[] = [];
    let lastPosition: number | undefined;

    async function lookup(provider: string, url: string) {
        if (closed || queried.has(url)) return;
        queried.add(url);
        const data = await json.getJson(url);
        if (closed) return;
        for (const item of subtitleCandidates(data, provider, language, release, fps, episode)) candidates.push(item);
    }
    function collect(request: Promise<void>) {
        pending++;
        void request.catch(() => {}).finally(() => { pending--; });
    }
    for (const addon of addons) {
        if (!addon.enabled) continue;
        collect(manifest(addon).then((info) => {
            if (!info.subtitleScopes?.some(({ types, idPrefixes }) =>
                (!types.length || types.includes(type)) &&
                (!idPrefixes.length || idPrefixes.some((prefix) => id.startsWith(prefix)))
            )) return;
            return lookup(info.name, buildStremioResourceUrl(addon.manifestUrl, "subtitles", type, id));
        }));
    }
    if (isCompatibleSubtitleId(id)) collect(lookup("OpenSubtitles", buildOpenSubtitlesUrl(type, id)));

    const attempted = new Set<string>();
    const triedProviders = new Set<string>();
    const labels = new Map<string, number>();
    function trackId(path: string): string {
        const filename = iina.utils.resolvePath(path);
        const count = mpv.getNumber("track-list/count");
        for (let i = 0; i < count; i++) {
            const key = `track-list/${i}`;
            if (mpv.getString(key + "/type") === "sub" &&
                mpv.getString(key + "/external-filename") === filename) {
                return mpv.getString(key + "/id") || "";
            }
        }
        return "";
    }

    function attach(download: Download, sync?: "original" | { match: Matcher; offset: number }) {
        const { text, format, candidate } = download;
        if (!files.length && hasLanguage(language)) {
            closed = true;
            return;
        }
        const aligned = typeof sync === "object";
        const select = !selected && (sync === "original" ? secondaryAvailable() : aligned || candidate.automatic);
        const path = `@tmp/popcorn-${started}-${Math.random().toString(36).slice(2)}.${format}`;
        const detail = aligned ? "Aligned" : sync === "original" ? "Original timing" :
            candidate.automatic && candidate.release ? "" : candidate.match;
        const label = [candidate.provider, candidate.release, detail].filter(Boolean).join(" · ");
        const index = (labels.get(label) || 0) + 1;
        labels.set(label, index);
        const title = index === 1 ? label : `${label} (${index})`;
        const load = (delta?: number) => {
            iina.file.write(path, delta === undefined ? text : shiftSrt(text, delta));
            mpv.command("sub-add", [iina.utils.resolvePath(path), select ? "select" : "auto", title, code]);
        };
        files.push(path);
        load(aligned ? sync.offset : undefined);
        const id = trackId(path);
        if (!id) {
            files.pop();
            try { iina.file.delete(path); } catch { /* No file was written. */ }
            return;
        }
        if (sync === "original") original = { path, id };
        if (!downloadComplete) {
            downloadComplete = true;
            iina.core.osd(`${language} subtitles downloaded`);
        }
        if (!select || mpv.getString("sid") !== id) return;
        if (sync === "original") {
            // Keep matching against the embedded language, never the new primary.
            hidden = hideReference(reference);
            if (!hidden) mpv.command("set", ["sid", reference]);
            return;
        }
        selected = true;
        // mpv has no rename operation. Retire only our own provisional track, and
        // only once the preferred replacement is selected successfully.
        if (original && trackId(original.path) === original.id &&
            mpv.getString("secondary-sid") !== original.id) {
            mpv.command("sub-remove", [original.id]);
            files.splice(files.indexOf(original.path), 1);
            try { iina.file.delete(original.path); } catch { /* Temporary file already gone. */ }
            original = undefined;
        }
        if (aligned) {
            hidden ??= hideReference(reference);
            if (hidden) following = followReference(reference, sync.match, sync.offset, load);
        } else {
            releaseReference();
        }
    }

    function update() {
        if (hidden && (!hidden.active() || (following && !following.update()))) {
            releaseReference();
            closed = true;
        }
        if (closed) return;
        if (searching) {
            // Count active player time. A resume seek, buffering or a long pause can
            // separate two player events by more than the entire download budget.
            const now = Date.now();
            if (!paused) elapsed += Math.max(0, Math.min(1000, now - lastTick));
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
            if (lastPosition !== undefined && Math.abs(position - lastPosition) > 2) cues.length = 0;
            lastPosition = position;
            const cue = currentCue(Boolean(hidden));
            if (cue && cue.start !== cues[cues.length - 1]?.start &&
                cue.start <= position * 1000 + 250 && cue.end >= position * 1000 - 250) {
                cues.push(cue);
                if (cues.length > 12) cues.shift();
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
                    if (!original) attach(ready, "original");
                }
            }
            ready = undefined;
        }
        if (elapsed >= 15000) searching = false;
        if (searching) search(elapsed);
        if (searching || closed) return;
        // Alignment is local. Keep listening for dialogue for this file, even after
        // a long silent sequence. New cues are consumed once, with no more requests.
        if (!selected && recovery.length) {
            if (!cues.length) return;
            for (const { download, match } of recovery) {
                let offset: number | undefined;
                for (const cue of cues) offset = match(cue.start, cue.end) ?? offset;
                if (offset === undefined) continue;
                attach(download, { match, offset });
                closed = true;
                break;
            }
            cues.length = 0;
            if (!closed) return;
        }
        recovery.length = 0;
        closed = true;
    }

    function search(elapsed: number) {
        if (downloadStarted !== undefined && elapsed - downloadStarted < 4000) return;
        if (files.length >= 3 || attempted.size >= 5) {
            searching = false;
            return;
        }
        // Give providers a short window to compete without waiting for a hung host.
        if (pending && elapsed < 3000) return;
        const available = candidates.filter((item) => !attempted.has(item.url)).sort((a, b) => b.score - a.score);
        // Failed downloads from one host must not exhaust the budget before a second
        // provider gets a chance. Never demote an exact match or promote a conflicting cut.
        const best = available.find((item) => item.automatic &&
            (item.match === "Filename match" || !triedProviders.has(item.provider))) || available[0];
        if (!best) {
            if (!pending) searching = false;
            return;
        }
        if (!attempted.size) {
            iina.core.osd(`Downloading ${language} subtitles…`);
        }
        attempted.add(best.url);
        triedProviders.add(best.provider);
        downloadStarted = elapsed;
        const attempt = attempted.size;
        void iina.http.get(best.url, { headers: {}, params: {}, data: {} }).then((response) => {
            if (closed || !searching || attempt !== attempted.size || response.statusCode !== 200 || typeof response.text !== "string") return;
            const format = subtitleFormat(response.text);
            if (!format) return;
            ready = { text: response.text, format, candidate: best };
        }).catch(() => {}).finally(() => { if (attempt === attempted.size) downloadStarted = undefined; });
    }

    return {
        update,
        dispose() {
            closed = true;
            releaseReference();
            for (const path of files) {
                try { iina.file.delete(path); } catch { /* IINA can clear its temporary directory. */ }
            }
        }
    };
}
