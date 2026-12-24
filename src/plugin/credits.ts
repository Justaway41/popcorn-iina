import type { IntroInterval } from "./intro";

/**
 * Finds where the credits really begin by reading the picture.
 *
 * Many shows open their credits with titles over artwork and only then roll white text on black.
 * Chapters and the databases often mark the second part: Loki S1E2 has "Written by" on screen at
 * 48:30 and credits on record at 51:12. Silence and black frames do not find the first part, and
 * the last line of dialogue is no substitute either - Breaking Bad S1E6 plays 85 wordless seconds
 * of story before its credits. The words themselves do.
 */

/** How long before the known credits, or the closing minute, to look. The widest gap seen is 166s. */
export const CREDITS_SEARCH_SEC = 240;
const FRAME_INTERVAL_SEC = 4;
/** After one credit card, the next is only seconds away. */
const CONFIRM_INTERVAL_SEC = 1.5;
const CONFIRM_WITHIN_SEC = 30;
const MAX_FAILURES = 3;
/** The longest outro that is offered as one to skip; see `getOverlayAction`. */
const MAX_OUTRO_SEC = 300;

const CREDIT = new RegExp([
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

export function isCreditText(text: string): boolean {
    return CREDIT.test(text.replace(/\s+/g, " "));
}

/** When the last line before the known credits is over; 0 when nothing is known to be said. */
export function lastSpoken(srt: string, known: number): number {
    let last = 0;
    for (const block of srt.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/)) {
        const cue = /(\d+):(\d\d):(\d\d)[,.]\d+\s*-->\s*(\d+):(\d\d):(\d\d)[^\n]*\n([\s\S]*)/.exec(block);
        if (!cue) continue;
        const [from, to] = [1, 4].map((at) => Number(cue[at]) * 3600 + Number(cue[at + 1]) * 60 + Number(cue[at + 2]));
        const spoken = cue[7].replace(/<[^>]*>|\[[^\]]*\]|\([^)]*\)|♪[^\n]*/g, "");
        if (from < known - 1 && /\p{L}/u.test(spoken)) last = Math.max(last, to);
    }
    return last;
}

export function extendCredits(known: IntroInterval | null, start: number, duration: number): IntroInterval {
    const end = known?.end ?? duration;
    // An outro with a scene after it is only offered while it is short enough to be believable.
    const earliest = duration - end > 10 ? end - MAX_OUTRO_SEC : 0;
    return { start: Math.max(start, earliest), end };
}

/**
 * macOS reads the frame; nothing leaves the Mac. mpv writes it on another thread, so the script
 * waits for a complete file, and removes it when done.
 */
const READ_TEXT = `function run(args) {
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

export interface CreditsSearch {
    /** Call on player events. Looks between `from` and the known credits, or the end of the file. */
    update(time: number, from: number, known: number): void;
    /** Where the credits begin, once that is certain. */
    start(known: number): number | null;
    dispose(): void;
}

/** Replies only store what was found; player events act on it. */
export function startCreditsSearch(
    loadSpeech: () => Promise<string>,
    onError: (error: unknown) => void
): CreditsSearch {
    const { mpv, utils } = iina;
    let disposed = false;
    let reading = false;
    let failures = 0;
    let lastFrameAt = Number.NEGATIVE_INFINITY;
    let card: { time: number; text: string } | null = null;
    let found: number | null = null;
    // The picture is only read once the last line has been spoken. Taking a frame costs playback
    // about two of its own in 4K, which has no place in a scene, and it keeps a scene between two
    // parts of the credits (Loki S1E4) from being skipped: its speech comes after the first part.
    // Null until that is known, empty when it cannot be.
    let speech: string | null = null;
    let speechRequested = false;
    let quiet: { known: number; from: number } | null = null;

    const store = (time: number, text: string): void => {
        if (!isCreditText(text)) return;
        // One card proves little: some shows lay "Executive Producer" over the closing scene.
        if (card && card.text !== text && Math.abs(time - card.time) <= CONFIRM_WITHIN_SEC) {
            found = Math.min(time, card.time, found ?? time);
        }
        if (!card || card.text !== text) card = { time, text };
    };

    return {
        update(time, from, known) {
            if (disposed || reading || failures >= MAX_FAILURES) return;
            if (time < from || time >= Math.min(known, found ?? known)) return;
            if (!speechRequested) {
                speechRequested = true;
                void loadSpeech().catch(() => "").then((srt) => { speech = srt; });
            }
            if (speech === null) return;
            if (quiet?.known !== known) quiet = { known, from: lastSpoken(speech, known) };
            if (time < quiet.from) return;
            const confirming = card !== null && Math.abs(time - card.time) <= CONFIRM_WITHIN_SEC;
            if (Math.abs(time - lastFrameAt) < (confirming ? CONFIRM_INTERVAL_SEC : FRAME_INTERVAL_SEC)) return;
            lastFrameAt = time;
            reading = true;
            const file = utils.resolvePath(`@tmp/popcorn-frame-${Math.random().toString(36).slice(2)}.jpg`);
            try {
                // Off the main thread, and without mpv announcing a screenshot on the video.
                mpv.command("async", ["no-osd", "screenshot-to-file", file, "video"]);
                void utils.exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", READ_TEXT, file])
                    .then(({ status, stdout }) => {
                        if (status !== 0) throw new Error(`Exit ${status}`);
                        failures = 0;
                        if (!disposed) store(time, String(stdout ?? "").trim());
                    })
                    .catch((error) => {
                        failures += 1;
                        onError(error);
                    })
                    .then(() => { reading = false; });
            } catch (error) {
                failures += 1;
                reading = false;
                onError(error);
            }
        },
        start(known) {
            return found !== null && found < known ? found : null;
        },
        dispose() { disposed = true; }
    };
}
