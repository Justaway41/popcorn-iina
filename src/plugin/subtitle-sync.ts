// SRT times and offsets are integer milliseconds. Match boundaries across languages,
// never the words. A different edit can introduce another offset later in the file.
interface Cue {
    start: number;
    end: number;
}

const TIMING = /^(\d{1,3}:\d\d:\d\d[,.]\d{3})\s*-->\s*(\d{1,3}:\d\d:\d\d[,.]\d{3})/gm;

function milliseconds(time: string): number {
    const [hours, minutes, seconds, fraction] = time.split(/[:,.]/).map(Number);
    return ((hours * 60 + minutes) * 60 + seconds) * 1000 + fraction;
}

function timestamp(ms: number): string {
    const whole = Math.floor(ms / 1000);
    return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
        .map((n) => String(n).padStart(2, "0")).join(":") + "," + String(ms % 1000).padStart(3, "0");
}

export function shiftSrt(text: string, offset: number): string {
    return text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n+/).flatMap((block) => {
        let keep = false;
        const shifted = block.replace(TIMING, (_, from, to) => {
            const start = milliseconds(from) - offset;
            const end = milliseconds(to) - offset;
            keep = end > 0 && end > start;
            return timestamp(Math.max(0, start)) + " --> " + timestamp(Math.max(0, end));
        });
        return keep ? [shifted] : [];
    }).join("\n\n") + "\n";
}

export function createCueMatcher(text: string, duration: number) {
    const cues: Cue[] = [];
    let last = 0;
    for (const match of text.matchAll(TIMING)) {
        const start = milliseconds(match[1]);
        const end = milliseconds(match[2]);
        if (end <= start) continue;
        cues.push({ start, end });
        last = Math.max(last, end);
    }
    const excess = last - Math.round(duration * 1000);
    // Restrict recovery to plausible opening/credit differences (5% or two minutes).
    if (cues.length < 20 || excess <= 5000 || excess > Math.min(120000, duration * 1000 * 0.05)) return null;
    let previous: number[] = [];
    let lastStart = -1;
    return (start: number, end: number, current?: number): number | undefined => {
        if (start === lastStart || end - start < 500) return;
        // Don't combine an isolated cue before a seek with one from a different cut.
        if (start < lastStart || start - lastStart > 15000) previous = [];
        lastStart = start;
        const possible = cues.filter((cue) =>
            Math.abs(cue.start - start - (current ?? excess)) <= (current === undefined ? 15000 : 5000) &&
            Math.abs((cue.end - cue.start) - (end - start)) <= 3
        ).map((cue) => cue.start - start);
        const repeated = possible.filter((delta) => previous.some((old) => Math.abs(old - delta) <= 5));
        if (possible.length) previous = possible;
        // Two distinct cues agree, or a single long, unique cue agrees with the runtime
        // difference too. Never infer a delay from the last subtitle or frame rate alone.
        if (repeated.length === 1) return repeated[0];
        if (current === undefined && end - start >= 1500 && possible.length === 1 &&
            Math.abs(possible[0] - excess) <= 2000) return possible[0];
    };
}

type Matcher = NonNullable<ReturnType<typeof createCueMatcher>>;

export function currentCue(secondary: boolean): Cue | null {
    const prefix = secondary ? "secondary-sub-" : "sub-";
    const start = Math.round(iina.mpv.getNumber(prefix + "start") * 1000);
    const end = Math.round(iina.mpv.getNumber(prefix + "end") * 1000);
    return end > start ? { start, end } : null;
}

export function secondaryAvailable() {
    const secondary = iina.mpv.getString("secondary-sid");
    return secondary === "no" || secondary === "auto";
}

// Borrow only an unused slot, after moving the primary selection off the reference.
export function hideReference(reference: string) {
    const { mpv } = iina;
    if (!secondaryAvailable() || mpv.getString("sid") === reference) return;
    const secondary = mpv.getString("secondary-sid");
    const active = () => mpv.getString("secondary-sid") === reference && !mpv.getFlag("secondary-sub-visibility");
    const visible = mpv.getFlag("secondary-sub-visibility");
    const dispose = () => {
        if (mpv.getString("secondary-sid") === reference) mpv.command("set", ["secondary-sid", secondary]);
        if (visible && !mpv.getFlag("secondary-sub-visibility")) mpv.set("secondary-sub-visibility", true);
    };
    try {
        mpv.set("secondary-sub-visibility", false);
        mpv.command("set", ["secondary-sid", reference]);
        if (active()) return { active, dispose };
    } catch { /* Restore the previous settings if the player rejects the switch. */ }
    dispose();
}

export function followReference(
    reference: string, match: Matcher, offset: number, replace: (delta: number) => void
) {
    const { mpv } = iina;
    let id = mpv.getString("sid");
    return {
        update() {
            if (mpv.getString("sid") !== id) return false;
            const cue = currentCue(true);
            if (!cue) return true;
            const delta = match(cue.start, cue.end, offset);
            if (delta !== undefined && Math.abs(delta - offset) > 100) {
                // sub-reload drops the supplied language and title in IINA's mpv.
                // Remove the old track only after the replacement is selected.
                replace(delta);
                const next = mpv.getString("sid") || "";
                if (!/^\d+$/.test(next) || next === id || next === reference) return false;
                mpv.command("sub-remove", [id]);
                id = next;
                offset = delta;
            }
            return true;
        }
    };
}
