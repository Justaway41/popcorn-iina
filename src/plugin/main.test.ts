import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";

import { MESSAGE_NAMES, type PlayItemPayload } from "../shared/messages";

// Exercise the actual player entry without sharing a global IINA instance with other tests.
const build = await Bun.build({
    entrypoints: [fileURLToPath(new URL("./main.ts", import.meta.url))],
    target: "browser",
    format: "iife",
    write: false
});
if (!build.success) throw new Error(String(build.logs));
const entry = await build.outputs[0].text();
const noop = () => {};

function player(chapters: Array<{ title: string; start: number }> = [], label = "popcorn") {
    const events = new Map<string, (data?: unknown) => void>();
    const keys = new Map<string, () => boolean>();
    const mouse = new Map<string, (point: { x: number; y: number }) => boolean>();
    const messages = new Map<string, (data: unknown) => void>();
    const overlayMessages = new Map<string, (data: unknown) => void>();
    const preferences = new Map<string, unknown>();
    const properties = new Map<string, unknown>([
        ["path", "assets/Popcorn.png"], ["duration", 1500], ["time-pos", 10],
        ["percent-pos", 1], ["pause", false], ["filename", "Example.S01E01.1080p.mkv"]
    ]);
    const requests: Array<{ url: string; answer: (data: unknown, statusCode?: number, rejects?: boolean) => void }> = [];
    const notices: string[] = [];
    const loads: string[][] = [];
    const wakes = { count: 0 };
    /** Where links lead. They are found at once and without redirects unless a test sets `held`. */
    const lookups = { held: false, urls: [] as string[], answers: [] as Array<(stdout: string, status?: number) => void> };
    const screen = { text: "", status: 0, reads: 0 };
    const commands: string[][] = [];
    const toggle = { sidebar: noop as () => void };
    const subtitleCommands: string[][] = [];
    const tracks = new Map<string, string>();
    let nextId = 10;
    const files = new Map<string, string>();
    const clipboardReads: Array<(result: unknown) => void> = [];
    const calls: Array<{ method: string; context: string }> = [];
    const sidebarPosts: Array<{ name: string; data: unknown }> = [];
    const sidebar = { shows: 0 };
    const uiVisibility: boolean[] = [];
    const clickableValues: boolean[] = [];
    const view = { modes: 0, visible: false, content: "", clickable: false };
    // IINA 1.4.4 reports only built-in settings sidebars; plugin sidebars return null.
    const window = { sidebar: null as string | null, frame: { x: 0, y: 0, width: 1280, height: 720 } };
    let context = "network";
    const record = (method: string) => calls.push({ method, context });
    const onPlayer = (callback: () => void) => {
        const outer = context;
        context = "player";
        try { callback(); } finally { context = outer; }
    };
    const lookUp = (url: string) => ({
        then(found: (result: unknown) => void) {
            lookups.urls.push(url);
            if (lookups.held) {
                lookups.answers.push((stdout, status = 0) => found({ status, stdout }));
                return;
            }
            const before = wakes.count;
            found({ status: 0, stdout: `206 0 ${url}` });
            wakes.count = before;
            onPlayer(() => events.get("mpv.client-message")!());
        }
    });
    const request = (url: string) => new Promise((resolve, reject) => {
        requests.push({ url, answer: (data, statusCode = 200, rejects = false) =>
            (rejects ? reject : resolve)({ statusCode, data, text: data }) });
    });
    let now = Date.now();
    runInNewContext(entry, {
        Date: class extends Date { static now() { return now; } },
        setTimeout, clearTimeout,
        iina: {
            console: { log: noop, warn: noop, error: noop },
            preferences: {
                get: (key: string) => preferences.get(key),
                set: (key: string, value: unknown) => preferences.set(key, value), sync: noop
            },
            event: { on: (name: string, callback: (data?: unknown) => void) => events.set(name, callback) },
            input: {
                MOUSE: "mouse", PRIORITY_HIGH: 100,
                onKeyDown: (key: string, callback: () => boolean) => keys.set(key, callback),
                onMouseDown: (button: string, callback: (point: { x: number; y: number }) => boolean, priority: number) => {
                    expect(button).toBe("mouse"); expect(priority).toBe(100); mouse.set("down", callback);
                },
                onMouseUp: (button: string, callback: (point: { x: number; y: number }) => boolean, priority: number) => {
                    expect(button).toBe("mouse"); expect(priority).toBe(100); mouse.set("up", callback);
                },
                onMouseDrag: (_button: string, callback: (point: { x: number; y: number }) => boolean) => mouse.set("drag", callback)
            },
            global: { getLabel: () => label, onMessage: (_name: string, callback: () => void) => { toggle.sidebar = callback; } },
            core: { getChapters: () => chapters, osd: (message: string) => { notices.push(message); record("osd"); }, setUIVisibility: (hidden: boolean) => uiVisibility.push(hidden), window },
            mpv: {
                // A healthy stream is always read ahead of where it plays.
                getNumber: (key: string) => Number(properties.get(key) ??
                    (key === "demuxer-cache-time" ? properties.get("duration") : 0) ?? 0),
                getString: (key: string) => String(properties.get(key) ?? ""),
                getFlag: (key: string) => Boolean(properties.get(key)),
                set: (key: string, value: unknown) => properties.set(key, value),
                command: (command: string, args: string[]) => {
                    if (command === "set") properties.set(args[0], args[1]);
                    if (command === "sub-add") {
                        subtitleCommands.push(args);
                        const id = String(nextId++);
                        tracks.set(id, args[2]);
                        const index = Number(properties.get("track-list/count") || 0);
                        properties.set("track-list/count", index + 1);
                        properties.set(`track-list/${index}/id`, id);
                        properties.set(`track-list/${index}/type`, "sub");
                        properties.set(`track-list/${index}/external-filename`, args[0]);
                        properties.set(`track-list/${index}/lang`, args[3]);
                        if (args[1] === "select") properties.set("sid", id);
                        record(command);
                    }
                    if (command === "sub-remove") tracks.delete(args[0]);
                    if (command === "loadfile") { properties.set("path", args[0]); loads.push(args); }
                    if (command === "script-message") wakes.count++;
                }
            },
            sidebar: {
                loadFile: noop, show: () => { sidebar.shows++; }, hide: noop,
                postMessage: (name: string, data: unknown) => sidebarPosts.push({ name, data }),
                onMessage: (name: string, callback: (data: unknown) => void) => messages.set(name, callback)
            },
            overlay: {
                // Native mode changes clear the message bridge, so registration order matters.
                simpleMode: () => { record("simpleMode"); view.modes++; overlayMessages.clear(); },
                setStyle: () => record("setStyle"),
                setContent: (html: string) => { record("setContent"); view.content = html; },
                setClickable: (value: boolean) => { record("setClickable"); view.clickable = value; clickableValues.push(value); },
                show: () => { record("show"); view.visible = true; },
                hide: () => { record("hide"); view.visible = false; },
                onMessage: (name: string, callback: (data: unknown) => void) => {
                    record("onMessage"); overlayMessages.set(name, callback);
                }
            },
            http: { get: request, post: request },
            file: {
                write: (path: string, text: string) => files.set(path, text),
                delete: (path: string) => files.delete(path)
            },
            utils: {
                resolvePath: (path: string) => path.replace("@tmp/", "/tmp/"),
                exec: (file: string, args: string[]) => (commands.push([file, ...args]), file === "/usr/bin/pbpaste")
                    ? new Promise((resolve) => { expect(args).toEqual([]); clipboardReads.push(resolve); })
                    : file === "/usr/bin/curl" ? lookUp(args.at(-1)!)
                    : file === "/usr/bin/osascript"
                        ? Promise.resolve({ status: screen.status, stdout: (screen.reads++, screen.text) })
                        : Promise.resolve({ status: 0 }),
                ask: noop
            }
        }
    });
    return {
        notices, loads, wakes, lookups, screen, commands, requests, files, tracks, subtitleCommands, view, window, calls, preferences, properties, events, messages, sidebar, sidebarPosts, clipboardReads, uiVisibility, clickableValues,
        advance: (ms: number) => { now += ms; },
        openSidebar: () => onPlayer(() => toggle.sidebar()),
        pointer: (kind: string, x: number, y: number) => {
            let handled = false;
            onPlayer(() => { handled = mouse.get(kind)?.({ x, y }) ?? false; });
            return handled;
        },
        emit: (name: string, data?: unknown) => onPlayer(() => events.get(name)!(data)),
        play: (payload: PlayItemPayload) => onPlayer(() => messages.get(MESSAGE_NAMES.PlayItem)!(payload)),
        click: (action: string) => onPlayer(() => overlayMessages.get("overlayAction")!({ action })),
        send: (name: string, data: unknown) => onPlayer(() => messages.get(name)!(data)),
        key: (name: string) => keys.get(name)!(),
        async answer(host: string, data: unknown, statusCode?: number, rejects?: boolean) {
            const index = requests.findIndex((request) => request.url.includes(host));
            expect(index).toBeGreaterThanOrEqual(0);
            requests.splice(index, 1)[0].answer(data, statusCode, rejects);
            // Let the real HTTP parsing, merging and prefetch promise chains settle.
            await Bun.sleep(0);
        }
    };
}

const episodes = [1, 2].map((episode) => ({
    id: `tt9999999:1:${episode}`, season: 1, episode, name: `Episode ${episode}`,
    aired: "2020-01-01", description: "", thumbnail: ""
}));
const payload: PlayItemPayload = {
    url: "https://media.example/episode.mkv", title: "Example",
    playbackContext: {
        media: {
            id: "tt9999999", imdbId: "tt9999999", type: "series", name: "Example",
            releaseInfo: "2020", poster: "", malId: "1"
        },
        episode: episodes[0], episodes, resolution: "1080p"
    }
};

test("hides splash controls and restores them for video without overriding another plugin's window", () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.emit("mpv.file-loaded");
    expect(p.uiVisibility).toEqual([true]);
    p.properties.set("path", "https://media.example/video.mkv");
    p.emit("mpv.file-loaded");
    expect(p.uiVisibility).toEqual([true, false]);

    const foreign = player([], "jellyfin");
    foreign.properties.set("path", "assets/Jellyfin");
    foreign.emit("iina.window-loaded");
    foreign.emit("mpv.file-loaded");
    expect(foreign.uiVisibility).toEqual([]);

    const ordinary = player([], "");
    ordinary.properties.set("path", "https://media.example/video.mkv");
    ordinary.emit("iina.window-loaded");
    ordinary.emit("mpv.file-loaded");
    expect(ordinary.uiVisibility).toEqual([false]);
});

test("initializes the overlay once during window startup and preserves its click handler", async () => {
    const p = player();
    expect(p.view.modes).toBe(0);
    p.emit("iina.window-loaded");
    expect(p.view.modes).toBe(1);
    expect(p.view.visible).toBe(false);
    p.play(payload);
    p.emit("mpv.file-loaded");
    await p.answer("api.introdb.app", { intro: { start_sec: 0, end_sec: 100 } });
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Skip Intro");
    expect(p.view.clickable).toBe(false);
    p.click("intro");
    expect(p.properties.get("time-pos")).toBe(100.5);
    expect(p.view.visible).toBe(false);
    p.play(payload);
    p.properties.set("time-pos", 10);
    p.emit("mpv.file-loaded");
    await p.answer("api.introdb.app", { intro: { start_sec: 0, end_sec: 90 } });
    p.emit("mpv.time-pos.changed");
    p.click("intro");
    expect(p.properties.get("time-pos")).toBe(90.5);
    expect(p.view.modes).toBe(1);
    expect(p.calls.every((call) => call.context === "player")).toBe(true);
});

test("native overlay clicks skip without entering WebKit hit-testing or swallowing video clicks", () => {
    const p = player([{ title: "Opening", start: 0 }, { title: "Episode", start: 100 }]);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    expect(p.pointer("down", 500, 300)).toBe(false);
    expect(p.pointer("up", 500, 300)).toBe(false);
    expect(p.properties.get("time-pos")).toBe(10);
    expect(p.pointer("down", 1140, 108)).toBe(true);
    expect(p.pointer("up", 1140, 108)).toBe(true);
    expect(p.properties.get("time-pos")).toBe(100.5);
    expect(p.view.visible).toBe(false);
    expect(p.clickableValues).not.toContain(true);
    expect(p.pointer("down", 1140, 108)).toBe(false);
    expect(p.pointer("up", 1140, 108)).toBe(false);
});

test("overlay targeting follows window size and cancels drags, stale presses, and closed windows", () => {
    const p = player([{ title: "Opening", start: 0 }, { title: "Episode", start: 100 }]);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    p.window.frame = { x: 100, y: 200, width: 640, height: 480 };
    expect(p.pointer("down", 1140, 108)).toBe(false);
    expect(p.pointer("down", 545, 80)).toBe(true);
    p.pointer("drag", 546, 81);
    expect(p.pointer("up", 545, 80)).toBe(true);
    expect(p.properties.get("time-pos")).toBe(10);
    p.pointer("down", 545, 80);
    p.pointer("up", 575, 80); // Fullscreen drags may not emit a drag event.
    expect(p.properties.get("time-pos")).toBe(10);
    p.pointer("down", 545, 80);
    p.play(payload);
    p.emit("mpv.file-loaded");
    expect(p.pointer("up", 545, 80)).toBe(true);
    expect(p.properties.get("time-pos")).toBe(10);
    expect(p.pointer("down", 545, 80)).toBe(true);
    expect(p.pointer("up", 545, 80)).toBe(true);
    expect(p.properties.get("time-pos")).toBe(100.5);
    p.properties.set("time-pos", 10);
    p.emit("mpv.time-pos.changed");
    p.pointer("down", 545, 80);
    p.emit("iina.window-will-close");
    p.pointer("up", 545, 80);
    expect(p.properties.get("time-pos")).toBe(10);
});

test("recovers a paste delivered to the player window only for a focused, visible search", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.emit("mpv.file-loaded");
    expect(p.messages.has("searchFocusChanged")).toBe(true);
    expect(p.key("Meta+v")).toBe(false);
    expect(p.clipboardReads).toHaveLength(0);
    p.send("searchFocusChanged", { focused: true });
    expect(p.key("Meta+v")).toBe(true);
    expect(p.clipboardReads).toHaveLength(1);
    p.clipboardReads[0]({ status: 0, stdout: "Synthetic paste", stderr: "" });
    await Bun.sleep(0);
    expect(p.sidebarPosts.filter((post) => post.name === "pasteSearchText")).toEqual([
        { name: "pasteSearchText", data: { text: "Synthetic paste" } }
    ]);
    p.send("searchFocusChanged", { focused: false });
    expect(p.key("Meta+v")).toBe(false);
    p.send("searchFocusChanged", { focused: "true" }); // Untrusted bridge input is not a boolean.
    expect(p.key("Meta+v")).toBe(false);
    p.send("searchFocusChanged", { focused: true });
    p.window.sidebar = "video";
    expect(p.key("Meta+v")).toBe(false);
    p.window.sidebar = null;
    p.play(payload);
    p.emit("mpv.file-loaded");
    expect(p.key("Meta+v")).toBe(false);
    expect(p.clipboardReads).toHaveLength(1);
});

test("drops clipboard replies after focus changes or the player closes", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.emit("mpv.file-loaded");
    expect(p.messages.has("searchFocusChanged")).toBe(true);
    p.send("searchFocusChanged", { focused: true });
    p.key("Meta+v");
    p.send("searchFocusChanged", { focused: false });
    p.send("searchFocusChanged", { focused: true });
    p.clipboardReads[0]({ status: 0, stdout: "Stale", stderr: "" });
    await Bun.sleep(0);
    expect(p.sidebarPosts.some((post) => post.name === "pasteSearchText")).toBe(false);
    p.key("Meta+v");
    p.emit("iina.window-will-close");
    p.clipboardReads[1]({ status: 0, stdout: "Late", stderr: "" });
    await Bun.sleep(0);
    expect(p.sidebarPosts.some((post) => post.name === "pasteSearchText")).toBe(false);
    expect(p.key("Meta+v")).toBe(false);
});

test("failed or malformed clipboard output is not sent to the sidebar", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.emit("mpv.file-loaded");
    p.send("searchFocusChanged", { focused: true });
    p.key("Meta+v");
    p.clipboardReads[0]({ status: 1, stdout: "Partial output", stderr: "Failed" });
    await Bun.sleep(0);
    p.key("Meta+v");
    p.clipboardReads[1]({ status: 0, stdout: null });
    await Bun.sleep(0);
    expect(p.sidebarPosts.some((post) => post.name === "pasteSearchText")).toBe(false);
    p.key("Meta+v");
    p.play(payload);
    p.emit("mpv.file-loaded");
    p.clipboardReads[2]({ status: 0, stdout: "Now hidden" });
    await Bun.sleep(0);
    expect(p.sidebarPosts.some((post) => post.name === "pasteSearchText")).toBe(false);
});

test("HTTP skip results wait for a player event before touching the overlay", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    p.properties.set("pause", true);
    const callsBeforeReply = p.calls.length;
    await p.answer("api.introdb.app", { intro: { start_sec: 0, end_sec: 100 } });
    expect(p.calls.length).toBe(callsBeforeReply);
    expect(p.view.visible).toBe(false);
    p.emit("mpv.pause.changed");
    expect(p.view.visible).toBe(true);
    expect(p.view.content).toContain("Skip Intro");
});

test("AniSkip replies also wait for a player event", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    await Bun.sleep(0);
    const callsBeforeReply = p.calls.length;
    await p.answer("aniskip.com", {
        found: true, results: [{ skipType: "op", interval: { startTime: 0, endTime: 100 } }]
    });
    expect(p.calls.length).toBe(callsBeforeReply);
    p.emit("mpv.time-pos.changed");
    expect(p.view.visible).toBe(true);
    expect(p.view.content).toContain("Skip Intro");
});

test("chapter intros remain available synchronously without an HTTP reply", () => {
    const p = player([{ title: "Opening", start: 0 }, { title: "Episode", start: 100 }]);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    expect(p.view.visible).toBe(true);
    expect(p.view.content).toContain("Skip Intro");
    p.click("intro");
    expect(p.properties.get("time-pos")).toBe(100.5);
});

test("Skip Intro comes back every time the viewer rewinds before the intro", () => {
    // Measured on a real file: the chapter says 50s, the opening itself starts at 48s.
    const p = player([{ title: "Prologue", start: 0 }, { title: "Intro", start: 50 }, { title: "Part 1", start: 138 }]);
    const at = (seconds: number) => {
        p.properties.set("time-pos", seconds);
        p.emit("mpv.time-pos.changed");
        return p.view.visible;
    };
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    for (let round = 0; round < 3; round++) {
        expect(at(36)).toBe(false);
        expect(at(48.1)).toBe(true);
        expect(at(51)).toBe(true);
        expect(p.view.content).toContain("Skip Intro");
        expect(p.pointer("down", 1140, 108)).toBe(true);
        expect(p.pointer("up", 1140, 108)).toBe(true);
        expect(p.properties.get("time-pos")).toBe(138.5);
        expect(at(138.5)).toBe(false);
    }
    // Rewinding while paused repaints as well.
    p.properties.set("pause", true);
    expect(at(60)).toBe(true);
    expect(at(20)).toBe(false);
});

const manifest = { name: "Example", resources: ["stream"], types: ["series"] };
const nextStream = (name = "next") => ({ streams: [{ url: `https://media.example/${name}.mkv`, title: "Example.S01E02.1080p" }] });
const asked = (p: ReturnType<typeof player>, host: string) => p.requests.some((request) => request.url.includes(host));

/** An hour-long episode with one addon, playing from the start. */
function longEpisode() {
    const p = player();
    p.preferences.set("addons", [{ name: "Example", manifestUrl: "https://addon.example/manifest.json", enabled: true }]);
    p.properties.set("duration", 3600);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    p.emit("mpv.time-pos.changed");
    return p;
}

function moveTo(p: ReturnType<typeof player>, seconds: number) {
    p.properties.set("time-pos", seconds);
    p.advance(2000);
    p.emit("mpv.time-pos.changed");
}

test("HTTP next-episode results wait for a player event before touching the overlay", async () => {
    const p = longEpisode();
    moveTo(p, 3430);
    await p.answer("manifest.json", manifest);
    const callsBeforeReply = p.calls.length;
    await p.answer("/stream/", nextStream());
    expect(p.calls.length).toBe(callsBeforeReply);
    moveTo(p, 3590);
    expect(p.view.visible).toBe(true);
    expect(p.view.content).toContain("Next Episode");
    expect(p.pointer("down", 1140, 108)).toBe(true);
    expect(p.pointer("up", 1140, 108)).toBe(true);
    expect(p.properties.get("path")).toBe("https://media.example/next.mkv");
    expect(p.view.visible).toBe(false);
    expect(p.view.modes).toBe(1);
    expect(p.clickableValues).not.toContain(true);
    expect(p.calls.every((call) => call.context === "player")).toBe(true);
});

test("the next stream link is fetched near the end, so an hour-long episode cannot outlive it", async () => {
    const p = longEpisode();
    await Bun.sleep(0);
    expect(asked(p, "manifest.json")).toBe(false);
    p.advance(56 * 60_000);
    moveTo(p, 3430);
    await p.answer("manifest.json", manifest);
    await p.answer("/stream/", nextStream());
    moveTo(p, 3590);
    // One fetch serves the whole ending; ticks must not repeat it.
    expect(asked(p, "/stream/")).toBe(false);
    p.click("next");
    expect(p.properties.get("path")).toBe("https://media.example/next.mkv");
});

test("credits that start early bring the fetch forward with them", async () => {
    const p = longEpisode();
    await p.answer("api.introdb.app", { outro: { start_sec: 3000, end_sec: 3250 } });
    moveTo(p, 2690);
    expect(asked(p, "manifest.json")).toBe(false);
    moveTo(p, 2710);
    expect(asked(p, "manifest.json")).toBe(true);
});

test("Next Episode pressed before its link arrives plays it on the player's own event", async () => {
    const p = longEpisode();
    moveTo(p, 3590);
    p.click("next");
    expect(p.view.visible).toBe(false);
    await p.answer("manifest.json", manifest);
    const callsBeforeReply = p.calls.length;
    await p.answer("/stream/", nextStream());
    expect(p.calls.length).toBe(callsBeforeReply);
    expect(p.properties.get("path")).not.toContain("next.mkv");
    moveTo(p, 3592);
    expect(p.properties.get("path")).toBe("https://media.example/next.mkv");
});

test("a link that expired during a long pause is replaced instead of played or refused", async () => {
    const p = longEpisode();
    moveTo(p, 3590);
    await p.answer("manifest.json", manifest);
    await p.answer("/stream/", nextStream("expired"));
    p.properties.set("pause", true);
    p.advance(45 * 60_000);
    p.click("next");
    expect(p.properties.get("path")).not.toContain("expired");
    // Nothing moves while paused, and the reply is only acted on from a player event.
    expect(p.properties.get("pause")).toBe(false);
    await Bun.sleep(0);
    await p.answer("/stream/", nextStream("renewed"));
    moveTo(p, 3591);
    expect(p.properties.get("path")).toBe("https://media.example/renewed.mkv");
});

test("Next Episode opens the stream list when no link can be found", async () => {
    const p = longEpisode();
    moveTo(p, 3590);
    p.click("next");
    await p.answer("manifest.json", manifest);
    await p.answer("/stream/", { streams: [] });
    const shows = p.sidebar.shows;
    moveTo(p, 3591);
    expect(p.sidebar.shows).toBe(shows + 1);
    expect(p.sidebarPosts.at(-1)?.name).toBe(MESSAGE_NAMES.ShowNextEpisode);
});

test("one addon that never answers cannot hold Next Episode", async () => {
    const addons = ["fast", "hung"].map((name) => ({ name, manifestUrl: `https://${name}.example/manifest.json`, enabled: true }));
    const p = longEpisode();
    p.preferences.set("addons", addons);
    moveTo(p, 3580);
    p.click("next");
    await p.answer("fast.example/manifest", manifest);
    await p.answer("/stream/", nextStream());
    moveTo(p, 3583);
    expect(p.properties.get("path")).not.toContain("next.mkv");
    p.advance(10_000);
    moveTo(p, 3594);
    expect(p.properties.get("path")).toBe("https://media.example/next.mkv");
});

/** What IINA reports once a link dies: mpv leaps to the end, but nothing past `read` ever arrived. */
function linkDies(p: ReturnType<typeof player>, position: number, read = position) {
    // Playing on to the last of what was read, unless a jump led here.
    if (read === position) moveTo(p, position);
    p.properties.set("time-pos", position);
    p.properties.set("eof-reached", true);
    p.properties.set("demuxer-cache-time", read);
    p.properties.set("percent-pos", position / 36);
    p.properties.set("pause", true);
    p.emit("mpv.time-pos.changed");
    p.emit("mpv.pause.changed");
}

const release = (name: string, episode = "01") => ({
    url: `https://media.example/${name}.mkv`, title: name,
    behaviorHints: { filename: `Example.S01E${episode}.1080p.${name}.mkv` }
});

/** An hour-long episode playing the GROUP release at 1000s. */
function watching() {
    const p = longEpisode();
    p.play({ ...payload, releaseName: "Example.S01E01.1080p.GROUP.mkv" });
    p.emit("mpv.file-loaded");
    p.properties.set("demuxer-cache-time", 1100);
    moveTo(p, 1000);
    return p;
}

const progress = (p: ReturnType<typeof player>) =>
    (p.preferences.get("watchHistory") as Array<{ progress: number; watched: boolean }>)[0];

test("a dead link is replaced with a new one for the same file, where playback stopped", async () => {
    const p = watching();
    p.properties.set("aid", "2");
    p.properties.set("sid", "3");
    const loads = p.loads.length;
    linkDies(p, 1100);
    await p.answer("manifest.json", manifest);
    const calls = p.calls.length;
    await p.answer("/stream/", { streams: [release("OTHER"), release("GROUP")] });
    // The reply arrives off IINA's main queue: it may only ask mpv for an event.
    expect(p.calls.length).toBe(calls);
    expect(p.loads.length).toBe(loads);
    expect(p.wakes.count).toBeGreaterThan(0);
    p.emit("mpv.client-message");
    expect(p.loads.length).toBe(loads + 1);
    expect(p.loads.at(-1)?.[0]).toBe("https://media.example/GROUP.mkv");
    expect(p.loads.at(-1)?.[3]).toStartWith("start=1100,aid=2,sid=3,");
    expect(p.properties.get("pause")).toBe(false);
});

test("jumping on a dead link never marks the episode watched", async () => {
    const p = watching();
    linkDies(p, 3600, 1100);
    expect(p.view.content).not.toContain("Next Episode");
    await p.answer("manifest.json", manifest);
    await p.answer("/stream/", { streams: [release("GROUP")] });
    p.emit("mpv.client-message");
    expect(p.loads.at(-1)?.[3]).toStartWith("start=1000,");
    expect(progress(p).watched).toBe(false);
    expect(progress(p).progress).toBeCloseTo(1000 / 36, 1);
});

/** A jump the video server refuses, as measured with IINA's mpv: nothing is read, so no cache time either. */
function jumpFails(p: ReturnType<typeof player>) {
    p.properties.set("demuxer-cache-time", 0);
    // On its way to the last frame mpv is at the end for a moment before the flag says so.
    p.properties.set("time-pos", 3600);
    p.properties.set("percent-pos", 100);
    p.properties.set("pause", true);
    p.emit("mpv.pause.changed");
    linkDies(p, 3600, 0);
    p.properties.set("percent-pos", 100);
}

test("Skip Intro refused by the video server carries on after the intro, not at the end", async () => {
    const p = watching();
    await p.answer("api.introdb.app", {}); // For the episode this one replaced.
    await p.answer("api.introdb.app", { intro: { start_sec: 1000, end_sec: 1060 } });
    moveTo(p, 1001);
    expect(p.view.content).toContain("Skip Intro");
    p.click("intro");
    jumpFails(p);
    expect(progress(p).watched).toBe(false);
    await p.answer("manifest.json", manifest);
    await p.answer("/stream/", { streams: [release("GROUP")] });
    p.emit("mpv.client-message");
    expect(p.loads.at(-1)?.[0]).toBe("https://media.example/GROUP.mkv");
    expect(p.loads.at(-1)?.[3]).toStartWith("start=1060.5,");
    expect(p.properties.get("pause")).toBe(false);
});

test("arrow keys on a dead link move where the new one starts, and do not cancel it", async () => {
    const p = watching();
    jumpFails(p);
    await p.answer("manifest.json", manifest);
    // Each jump lifts the flag until it has failed as well.
    p.properties.set("eof-reached", false);
    moveTo(p, 1500);
    jumpFails(p);
    await p.answer("/stream/", { streams: [release("GROUP")] });
    p.emit("mpv.client-message");
    expect(p.loads.at(-1)?.[3]).toStartWith("start=1500,");
    expect(p.properties.get("pause")).toBe(false);
    expect(progress(p).watched).toBe(false);
});

/** A link whose first jump, to the index or to where the viewer left off, never got an answer. */
function opensDead(p: ReturnType<typeof player>, resumePercent?: number) {
    p.play({ ...payload, releaseName: "Example.S01E01.1080p.GROUP.mkv", ...(resumePercent ? { resumePercent } : {}) });
    p.properties.set("time-pos", 3600);
    p.properties.set("percent-pos", 100);
    p.properties.set("demuxer-cache-time", 0);
    p.properties.set("eof-reached", true);
    p.properties.set("pause", true);
    p.emit("mpv.file-loaded");
    p.emit("mpv.pause.changed");
}

test("a stream that opens but never delivers anything gets a new link, and is not watched", async () => {
    for (const [resume, start] of [[undefined, "start=0,"], [50, "start=1800,"]] as const) {
        const p = longEpisode();
        opensDead(p, resume);
        await p.answer("manifest.json", manifest);
        await p.answer("/stream/", { streams: [release("GROUP")] });
        p.emit("mpv.client-message");
        expect(p.loads.at(-1)?.[0]).toBe("https://media.example/GROUP.mkv");
        expect(p.loads.at(-1)?.[3]).toStartWith(start);
        expect(progress(p)?.watched ?? false).toBe(false);
        // The new link is just as dead: hand over instead of trying forever.
        const loads = p.loads.length;
        p.emit("mpv.file-loaded");
        p.emit("mpv.pause.changed");
        expect(p.notices.at(-1)).toContain("Pick another");
        expect(p.loads.length).toBe(loads);
    }
});

test("mpv is told to try a hung or dropped connection again instead of calling it the end", () => {
    const p = watching();
    expect(p.loads.at(-1)?.[3]).toContain("network-timeout=30,stream-lavf-o=reconnect_on_network_error=1");
});

/** A player whose links are looked up only when the test answers. */
function waiting() {
    const p = longEpisode();
    p.lookups.held = true;
    p.lookups.urls.length = 0;
    return p;
}
const direct = "https://cdn.example/Example.S01E01.mkv?key=a,b";

test("the player gets the address behind the redirects, once it is known", () => {
    const p = waiting();
    const loads = p.loads.length;
    p.properties.set("percent-pos", 40);
    p.play({ ...payload, url: "https://addon.example/play" });
    // A second press does not start it over.
    p.play({ ...payload, url: "https://addon.example/play" });
    expect(p.lookups.urls).toEqual(["https://addon.example/play"]);
    // What is on screen goes on and keeps its own progress meanwhile.
    p.emit("mpv.time-pos.changed");
    expect(p.loads.length).toBe(loads);
    p.lookups.answers[0](`206 3 ${direct}\n`);
    // That reply does not arrive on IINA's main queue: it may only ask mpv for an event.
    expect(p.loads.length).toBe(loads);
    p.emit("mpv.client-message");
    expect(p.loads.at(-1)?.[0]).toBe(direct);
    p.emit("mpv.file-loaded");
    // The sidebar knows the row by the link it was given.
    expect((p.sidebarPosts.at(-1)?.data as { url: string }).url).toBe("https://addon.example/play");
});

test("the original link is played when following it leads nowhere usable", () => {
    for (const [stdout, status] of [
        ["", 28], ["403 2 https://cdn.example/x", 0], ["200 2 https://cdn.example/login", 0],
        ["206 1 file:///etc/hosts", 0], ["206 0 https://addon.example/play", 0]
    ] as const) {
        const p = waiting();
        p.play({ ...payload, url: "https://addon.example/play" });
        p.lookups.answers[0](stdout, status);
        p.emit("mpv.client-message");
        expect(p.loads.at(-1)?.[0]).toBe("https://addon.example/play");
    }
});

test("another stream picked during the lookup plays at once, and the late answer is ignored", () => {
    const p = waiting();
    p.play({ ...payload, url: "https://addon.example/first" });
    p.play({ ...payload, url: "https://addon.example/second" });
    expect(p.loads.at(-1)?.[0]).toBe("https://addon.example/second");
    const loads = p.loads.length;
    p.lookups.answers[0](`206 3 ${direct}`);
    p.emit("mpv.client-message");
    expect(p.loads.length).toBe(loads);
});

test("closing the window during the lookup starts nothing", () => {
    const p = waiting();
    p.play({ ...payload, url: "https://addon.example/play" });
    const loads = p.loads.length;
    p.emit("iina.window-will-close");
    p.lookups.answers[0](`206 3 ${direct}`);
    p.emit("mpv.client-message");
    expect(p.loads.length).toBe(loads);
});

test("jumps made while a new link is looked up decide where it starts, and going back cancels it", async () => {
    for (const back of [false, true]) {
        const p = watching();
        p.lookups.held = true;
        jumpFails(p);
        await p.answer("manifest.json", manifest);
        await p.answer("/stream/", { streams: [release("GROUP")] });
        p.emit("mpv.client-message");
        const loads = p.loads.length;
        p.properties.set("eof-reached", false);
        if (back) p.properties.set("demuxer-cache-time", 1100);
        moveTo(p, back ? 1050 : 1500);
        if (!back) jumpFails(p);
        p.lookups.answers[0](`206 3 ${direct}`);
        p.emit("mpv.client-message");
        expect(p.loads.length).toBe(back ? loads : loads + 1);
        if (!back) expect(p.loads.at(-1)?.[3]).toStartWith("start=1500,");
    }
});

test("a viewer who had paused stays paused on the new link", async () => {
    const p = watching();
    p.properties.set("pause", true);
    p.emit("mpv.pause.changed");
    linkDies(p, 3600, 1100);
    await p.answer("manifest.json", manifest);
    await p.answer("/stream/", { streams: [release("GROUP")] });
    p.emit("mpv.client-message");
    expect(p.loads.at(-1)?.[3]).toStartWith("start=1000,");
    p.properties.set("eof-reached", false);
    p.emit("mpv.file-loaded");
    // IINA starts every file it loads, whatever the pause state was.
    p.properties.set("pause", false);
    p.emit("mpv.pause.changed");
    p.emit("mpv.playback-restart");
    expect(p.properties.get("pause")).toBe(true);
    // Only that once: pressing play afterwards is the viewer's.
    p.properties.set("pause", false);
    p.emit("mpv.playback-restart");
    expect(p.properties.get("pause")).toBe(false);
});

test("the real end of an episode is still its end", () => {
    const p = watching();
    const loads = p.loads.length;
    moveTo(p, 3598);
    linkDies(p, 3600);
    expect(p.loads.length).toBe(loads);
    expect(progress(p).watched).toBe(true);
});

test("going back to buffered video cancels the replacement", async () => {
    const p = watching();
    const loads = p.loads.length;
    linkDies(p, 3600, 1100);
    await p.answer("manifest.json", manifest);
    p.properties.set("eof-reached", false);
    p.properties.set("pause", false);
    moveTo(p, 1050);
    await p.answer("/stream/", { streams: [release("GROUP")] });
    p.emit("mpv.client-message");
    expect(p.loads.length).toBe(loads);
});

test("a stream that stops again at the same spot is handed to the viewer, not reloaded forever", async () => {
    const p = watching();
    linkDies(p, 1100);
    await p.answer("manifest.json", manifest);
    await p.answer("/stream/", { streams: [release("GROUP")] });
    p.emit("mpv.client-message");
    p.properties.set("eof-reached", false);
    p.emit("mpv.file-loaded");
    moveTo(p, 1100);
    const loads = p.loads.length;
    const shows = p.sidebar.shows;
    linkDies(p, 1101);
    expect(p.sidebar.shows).toBe(shows + 1);
    expect(p.sidebarPosts.at(-1)?.name).toBe(MESSAGE_NAMES.ShowNextEpisode);
    expect(p.loads.length).toBe(loads);
});

test("a dead link with no replacement opens the episode's own stream list", async () => {
    const p = watching();
    linkDies(p, 1100);
    await p.answer("manifest.json", manifest);
    await p.answer("/stream/", { streams: [] });
    const shows = p.sidebar.shows;
    p.emit("mpv.client-message");
    expect(p.sidebar.shows).toBe(shows + 1);
    expect((p.sidebarPosts.at(-1)?.data as { episode: { episode: number } }).episode.episode).toBe(1);
});

test("Skip Outro lands on the scene after the credits, where Next Episode takes over", async () => {
    const p = longEpisode();
    await p.answer("api.introdb.app", { outro: { start_sec: 3480, end_sec: 3570 } });
    moveTo(p, 3500);
    expect(p.view.content).toContain("Skip Outro");
    p.click("credits");
    expect(p.properties.get("time-pos")).toBe(3570.5);
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Next Episode");
});

test("complete chapters still ask for the recap only a database can supply", async () => {
    const p = player([
        { title: "Scene", start: 0 }, { title: "Opening", start: 100 }, { title: "Episode", start: 190 },
        { title: "Ending", start: 1300 }, { title: "Preview", start: 1390 }
    ]);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    await p.answer("api.introdb.app", { intro: { start_sec: 5, end_sec: 20 }, recap: { start_sec: 0, end_sec: 60 } });
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Skip Recap");
    // The file's own opening still wins over the database's.
    p.properties.set("time-pos", 110);
    p.emit("mpv.time-pos.changed");
    p.click("intro");
    expect(p.properties.get("time-pos")).toBe(190.5);
});

test("TheIntroDB fills what IntroDB lacks and never overrides it", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    await p.answer("theintrodb.org", {
        intro: [{ start_ms: null, end_ms: 80_000 }], credits: [{ start_ms: 1_300_000, end_ms: 1_390_000 }]
    });
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Skip Intro");
    await p.answer("api.introdb.app", { intro: { start_sec: 0, end_sec: 100 } });
    p.click("intro");
    expect(p.properties.get("time-pos")).toBe(100.5);
    p.properties.set("time-pos", 1350);
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Skip Outro");
});

test("credits only IntroDB ends early are the end of the episode, not an outro with a scene after it", async () => {
    const p = player();
    p.properties.set("duration", 2759.5);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    p.properties.set("time-pos", 2620);
    await p.answer("api.introdb.app", { outro: { start_sec: 2582.8, end_sec: 2705.3 } });
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Skip Outro");
    await p.answer("theintrodb.org", { credits: [{ start_ms: 2_594_526, end_ms: null }] });
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Next Episode");
});

test("TheIntroDB is asked by TVDB id only when it knows the show but not the episode's IMDb numbering", async () => {
    const media = { ...payload.playbackContext.media, tvdbId: "123" };
    const start = () => {
        const p = player();
        p.emit("iina.window-loaded");
        p.play({ ...payload, playbackContext: { ...payload.playbackContext, media } });
        p.emit("mpv.file-loaded");
        const url = p.requests.find((request) => request.url.includes("theintrodb.org"))!.url;
        expect(url).toContain("imdb_id=tt9999999&season=1&episode=1");
        expect(url).toContain("duration_ms=1500000");
        return p;
    };
    // IINA does not document whether an error status resolves or rejects.
    for (const rejects of [false, true]) {
        const known = start();
        await known.answer("theintrodb.org", { error: "Failed to resolve episode mapping" }, 500, rejects);
        await known.answer("theintrodb.org/v4/media?tvdb_id=123", { intro: [{ start_ms: 0, end_ms: 90_000 }] });
        known.emit("mpv.time-pos.changed");
        expect(known.view.content).toContain("Skip Intro");

        // An unknown IMDb id can sit under a TVDB series that is a different show.
        const unknown = start();
        await unknown.answer("theintrodb.org", { error: "media not found", code: "media_not_found" }, 404, rejects);
        expect(asked(unknown, "theintrodb.org")).toBe(false);

        const limited = start();
        await limited.answer("theintrodb.org", { error: "slow down" }, 429, rejects);
        expect(asked(limited, "theintrodb.org")).toBe(false);
    }
});

test("turning lookups off keeps every skip service unasked", () => {
    const p = player();
    p.preferences.set("skipSegments", false);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    expect(p.requests.filter((request) => /introdb|aniskip/.test(request.url))).toEqual([]);
});

test("an implausible chapter does not block the interval a database has", async () => {
    const p = player([{ title: "Intro", start: 0 }, { title: "Ending", start: 1300 }]);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    await p.answer("api.introdb.app", { intro: { start_sec: 0, end_sec: 90 } });
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Skip Intro");
});

test("late skip replies cannot touch the overlay after the window closes", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    p.emit("iina.window-will-close");
    const callsAfterClose = p.calls.length;
    await p.answer("api.introdb.app", { intro: { start_sec: 0, end_sec: 100 } });
    p.emit("mpv.time-pos.changed");
    p.emit("mpv.end-file");
    expect(p.calls.length).toBe(callsAfterClose);
    expect(p.view.visible).toBe(false);
});

const subtitleText = "1\n00:00:01,000 --> 00:00:02,000\nHello";
const english = { lang: "en", url: "https://subs.example/english" };

test("no automatic subtitles without a preference or when an unselected track matches", () => {
    for (const language of ["", "English"]) {
        const p = player();
        p.emit("iina.window-loaded");
        p.preferences.set("preferredSubtitle", language);
        if (language) {
            p.properties.set("track-list/count", 2);
            p.properties.set("track-list/1/type", "sub");
            p.properties.set("track-list/1/lang", "en-US");
        }
        p.play(payload);
        p.emit("mpv.file-loaded");
        expect(p.requests.some(({ url }) => url.includes("/subtitles/"))).toBe(false);
    }
});

test("loads the best English track, keeps alternatives in IINA and cleans up on EOF", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.preferences.set("preferredSubtitle", "English");
    p.preferences.set("addons", [
        { name: "Example", manifestUrl: "https://addon.example/manifest.json", enabled: true },
        { name: "Disabled", manifestUrl: "https://disabled.example/manifest.json", enabled: false }
    ]);
    p.play(payload);
    p.emit("mpv.file-loaded");
    expect(p.requests.filter(({ url }) => url.includes("manifest.json"))).toHaveLength(1);
    await p.answer("addon.example/manifest", { name: "Example", resources: [{ name: "subtitles" }] });
    await p.answer("opensubtitles-v3", { subtitles: [english] });
    await p.answer("addon.example/subtitles/series/tt9999999%3A1%3A1.json", { subtitles: [
        { ...english, url: "https://subs.example/exact", filename: "Example.S01E01.1080p.srt" }, english
    ] });
    p.emit("mpv.time-pos.changed");
    await p.answer("subs.example/exact", subtitleText);
    expect(p.subtitleCommands).toHaveLength(0);
    p.emit("mpv.time-pos.changed");
    expect(p.subtitleCommands[0].slice(1)).toEqual(["select", "Example · Example.S01E01.1080p", "eng"]);
    await p.answer("subs.example/english", subtitleText);
    p.emit("mpv.time-pos.changed");
    expect(p.subtitleCommands[1][1]).toBe("auto");
    expect(p.files.size).toBe(2);
    expect(p.calls.filter((call) => call.method === "sub-add").every((call) => call.context === "player")).toBe(true);
    expect(p.requests.some(({ url }) => url.includes("subs.example"))).toBe(false);
    p.emit("mpv.end-file");
    expect(p.files.size).toBe(0);
});

test("bad downloads fall through to a working subtitle", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.preferences.set("preferredSubtitle", "English");
    p.play(payload);
    p.emit("mpv.file-loaded");
    await p.answer("opensubtitles-v3", { subtitles: [english, { ...english, url: "https://subs.example/other" }] });
    p.emit("mpv.time-pos.changed");
    await p.answer("subs.example/english", "<html>error</html>");
    p.emit("mpv.time-pos.changed");
    await p.answer("subs.example/other", subtitleText);
    p.emit("mpv.time-pos.changed");
    expect(p.subtitleCommands[0][1]).toBe("select");
});

test("late subtitles cannot replace a manual choice or attach to the next file", async () => {
    for (const action of ["manual", "replace", "hidden"]) {
        const p = player();
        p.emit("iina.window-loaded");
        p.preferences.set("preferredSubtitle", "English");
        p.play(payload);
        p.emit("mpv.file-loaded");
        await p.answer("opensubtitles-v3", { subtitles: [english] });
        p.emit("mpv.time-pos.changed");
        if (action === "replace") p.play({ ...payload, url: "https://media.example/new" });
        if (action === "manual") p.properties.set("sid", "2");
        if (action === "hidden") p.properties.set("sub-visibility", true);
        await p.answer("subs.example/english", subtitleText);
        p.emit("mpv.time-pos.changed");
        expect(p.subtitleCommands).toHaveLength(0);
        expect(p.files.size).toBe(0);
    }
});

test("overlong tracks are skipped and a different cut remains manual after a viable track", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.preferences.set("preferredSubtitle", "English");
    p.play({ ...payload, releaseName: "Doctor.X.Mafia.in.White.S01E01.UHDTV.AC3.H.265.mkv" });
    p.emit("mpv.file-loaded");
    await p.answer("opensubtitles-v3", { subtitles: [
        { ...english, filename: "Doctor.X.S01E01.UHDTV.srt" },
        { ...english, url: "https://subs.example/other" },
        { ...english, filename: "Doctor.X.S01E01.WEB-DL.srt", url: "https://subs.example/web" }
    ] });
    p.emit("mpv.time-pos.changed");
    await p.answer("subs.example/english", subtitleText.replace("00:00:02", "00:42:02"));
    p.emit("mpv.time-pos.changed");
    await p.answer("subs.example/other", subtitleText);
    p.emit("mpv.time-pos.changed");
    await p.answer("subs.example/web", subtitleText);
    p.emit("mpv.time-pos.changed");
    expect(p.subtitleCommands.map((args) => args[1])).toEqual(["select", "auto"]);
    expect(p.subtitleCommands[1][2]).toBe("OpenSubtitles · Doctor.X.S01E01.WEB-DL · Different release");
});

test("two overlong results leave the original subtitle selection and menu untouched", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.preferences.set("preferredSubtitle", "English");
    p.properties.set("sid", "1");
    p.properties.set("duration", 0);
    p.play(payload);
    p.emit("mpv.file-loaded");
    await p.answer("opensubtitles-v3", { subtitles: [english, { ...english, url: "https://subs.example/second" }] });
    p.properties.set("duration", 1500);
    p.emit("mpv.time-pos.changed");
    for (const path of ["english", "second"]) {
        await p.answer("subs.example/" + path, subtitleText.replace("00:00:02", "00:42:02"));
        p.emit("mpv.time-pos.changed");
    }
    expect(p.properties.get("sid")).toBe("1");
    expect(p.files.size).toBe(0);
    expect(p.subtitleCommands).toHaveLength(0);
});

test("tries stream subtitles and another provider when timing rejects the first results", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.preferences.set("preferredSubtitle", "English");
    p.preferences.set("addons", [{ name: "Example", manifestUrl: "https://addon.example/manifest.json", enabled: true }]);
    p.play({ ...payload, subtitleTracks: [{
        ...english, url: "https://subs.example/stream", filename: "Example.S01E01.srt",
        movieReleaseName: "", season: 1, episode: 1, fps: 0
    }] });
    p.emit("mpv.file-loaded");
    await p.answer("addon.example/manifest", { name: "Example", resources: ["subtitles"] });
    await p.answer("opensubtitles-v3", { subtitles: Array.from({ length: 6 }, (_, i) => ({
        ...english, filename: "Example.S01E01.srt", url: "https://subs.example/open-" + i
    })) });
    await p.answer("addon.example/subtitles/", { subtitles: [{ ...english, movieReleaseName: "Release B" }] });
    p.emit("mpv.time-pos.changed");
    for (const path of ["stream", "open-0"]) {
        await p.answer("subs.example/" + path, subtitleText.replace("00:00:02", "00:42:02"));
        p.emit("mpv.time-pos.changed");
    }
    await p.answer("subs.example/english", subtitleText);
    p.emit("mpv.time-pos.changed");
    expect(p.subtitleCommands).toHaveLength(1);
    expect(p.subtitleCommands[0].slice(1)).toEqual(["select", "Example · Release B", "eng"]);
    expect(JSON.stringify(p.sidebarPosts)).not.toContain("subs.example/stream");
});

test("overlong English SRT aligns to the embedded cue without changing a viewer's secondary track", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.preferences.set("preferredSubtitle", "English");
    p.properties.set("sid", "1");
    p.properties.set("secondary-sid", "3");
    p.properties.set("secondary-sub-visibility", true);
    p.properties.set("duration", 3905.388);
    p.play({ ...payload, releaseName: "Example.S01E01.UHDTV.mkv" });
    p.emit("mpv.file-loaded");
    await p.answer("opensubtitles-v3", { subtitles: [{ ...english, filename: "Example.S01E01.WEB-DL.srt" }] });
    p.emit("mpv.time-pos.changed");
    const filler = Array.from({ length: 20 }, (_, i) =>
        `${i + 2}\n00:01:${10 + i},000 --> 00:01:${11 + i},000\nTest`);
    await p.answer("subs.example/english", [
        "1\n00:00:44,252 --> 00:00:47,964\nExample", ...filler,
        "22\n01:05:37,183 --> 01:05:42,188\nTest"
    ].join("\n\n"));
    p.emit("mpv.time-pos.changed");
    expect(p.files.size).toBe(1);
    expect([...p.tracks.values()]).toEqual(["OpenSubtitles · Example.S01E01.WEB-DL · Original timing"]);
    expect(p.properties.get("sid")).toBe("1");
    expect(p.subtitleCommands[0][1]).toBe("auto");
    p.properties.set("sub-start", 8.652);
    p.properties.set("sub-end", 12.364);
    p.emit("mpv.time-pos.changed");
    expect(p.subtitleCommands.at(-1)!.slice(1)).toEqual(["select", "OpenSubtitles · Example.S01E01.WEB-DL · Aligned", "eng"]);
    expect([...p.files.values()][0]).toContain("00:00:08,652 --> 00:00:12,364");
    expect(p.properties.get("secondary-sid")).toBe("3");
    expect(p.properties.get("secondary-sub-visibility")).toBe(true);
    expect([...p.tracks.values()]).toEqual(["OpenSubtitles · Example.S01E01.WEB-DL · Aligned"]);
    p.emit("mpv.end-file");
    expect(p.files.size).toBe(0);
});

const offsetSrt = [
    "1\n00:00:44,252 --> 00:00:47,964\nOpening",
    "2\n00:01:42,852 --> 00:01:45,021\nDialogue",
    "3\n00:30:36,501 --> 00:30:37,919\nShort",
    "4\n00:30:38,002 --> 00:30:39,338\nNext",
    ...Array.from({ length: 20 }, (_, i) => `${i + 5}\n00:40:${10 + i},000 --> 00:40:${11 + i},000\nTest`),
    "25\n01:05:37,183 --> 01:05:42,188\nEnd"
].join("\n\n");

function offsetPlayer(resumePercent?: number) {
    const p = player([{ title: "Intro", start: 0 }, { title: "Episode", start: 49 }]);
    p.emit("iina.window-loaded");
    p.preferences.set("preferredSubtitle", "English");
    p.properties.set("sid", "1");
    p.properties.set("secondary-sid", "no");
    p.properties.set("secondary-sub-visibility", true);
    p.properties.set("duration", 3905.388);
    p.play({ ...payload, resumePercent });
    p.emit("mpv.file-loaded");
    return p;
}

function cue(p: ReturnType<typeof player>, start: number, end: number) {
    p.properties.set("time-pos", start);
    const prefix = p.properties.get("secondary-sid") === "1" ? "secondary-sub-" : "sub-";
    p.properties.set(prefix + "start", start);
    p.properties.set(prefix + "end", end);
    p.emit("mpv.time-pos.changed");
}

test("skip intro before the opening cue and pause for five minutes before the first download", async () => {
    const p = offsetPlayer();
    p.click("intro");
    expect(p.properties.get("time-pos")).toBe(49.5);
    p.properties.set("pause", true);
    p.emit("mpv.pause.changed");
    await p.answer("opensubtitles-v3", { subtitles: [english] });
    p.advance(300000);
    p.properties.set("pause", false);
    p.emit("mpv.pause.changed");
    await p.answer("subs.example/english", offsetSrt);
    cue(p, 60.204, 65.167);
    expect(p.files.size).toBe(1);
    cue(p, 67.252, 69.421);
    expect(p.subtitleCommands.at(-1)![1]).toBe("select");
    expect([...p.files.values()][0]).toContain("00:01:07,252 --> 00:01:09,421");
});

test("resume captures short cues while the subtitle file is still downloading", async () => {
    const p = offsetPlayer(46);
    await p.answer("opensubtitles-v3", { subtitles: [english] });
    cue(p, 1800.901, 1802.319);
    cue(p, 1802.402, 1803.738);
    await p.answer("subs.example/english", offsetSrt);
    p.emit("mpv.time-pos.changed");
    expect(p.subtitleCommands.at(-1)![1]).toBe("select");
    expect([...p.files.values()][0]).toContain("00:30:00,901 --> 00:30:02,319");
});

test("alignment survives a long dialogue gap after download and respects a manual change", async () => {
    for (const manual of [false, true]) {
        const p = offsetPlayer(46);
        await p.answer("opensubtitles-v3", { subtitles: [english] });
        p.emit("mpv.time-pos.changed");
        await p.answer("subs.example/english", offsetSrt);
        p.emit("mpv.time-pos.changed");
        p.advance(180000);
        if (manual) p.properties.set("sid", "no");
        cue(p, 1800.901, 1802.319);
        cue(p, 1802.402, 1803.738);
        expect(p.subtitleCommands).toHaveLength(manual ? 1 : 2);
    }
});

test("a cue buffered before Skip Intro cannot select subtitles at the new position", async () => {
    const p = offsetPlayer();
    await p.answer("opensubtitles-v3", { subtitles: [english] });
    cue(p, 8.652, 12.364);
    p.click("intro");
    await p.answer("subs.example/english", offsetSrt);
    // mpv can briefly report the previous subtitle after moving the playhead.
    p.emit("mpv.time-pos.changed");
    expect(p.files.size).toBe(1);
    cue(p, 67.252, 69.421);
    expect(p.subtitleCommands.at(-1)![1]).toBe("select");
});

test("shows only download start and completion once across retries, timing alignment and alternatives", async () => {
    const p = offsetPlayer();
    const messages = () => p.notices.filter((text) => text.includes("subtitles"));
    expect(messages()).toEqual([]);
    await p.answer("opensubtitles-v3", { subtitles: [english, { ...english, url: "https://subs.example/retry" }] });
    expect(messages()).toEqual([]);
    p.emit("mpv.time-pos.changed");
    expect(messages()).toEqual(["Downloading English subtitles…"]);
    expect(p.view.content).toContain("Skip Intro");
    p.click("intro");
    await p.answer("subs.example/english", "<html>error</html>");
    p.emit("mpv.time-pos.changed");
    await p.answer("subs.example/retry", offsetSrt);
    expect(messages()).toEqual(["Downloading English subtitles…"]);
    cue(p, 60.204, 65.167);
    expect(messages()).toEqual(["Downloading English subtitles…", "English subtitles downloaded"]);
    expect(p.files.size).toBe(1);
    p.properties.set("pause", true);
    p.emit("mpv.pause.changed");
    expect(p.view.visible).toBe(false);
    p.properties.set("pause", false);
    p.emit("mpv.pause.changed");
    cue(p, 67.252, 69.421);
    expect(p.files.size).toBe(1);
    expect(messages()).toEqual(["Downloading English subtitles…", "English subtitles downloaded"]);
    expect(p.calls.every((call) => call.context === "player")).toBe(true);
});

test("empty, invalid and cancelled downloads never claim completion", async () => {
    for (const result of ["empty", "invalid", "replace", "manual"]) {
        const p = player();
        p.emit("iina.window-loaded");
        p.preferences.set("preferredSubtitle", "English");
        p.play(payload);
        p.emit("mpv.file-loaded");
        await p.answer("opensubtitles-v3", { subtitles: result === "empty" ? [] : [english] });
        p.emit("mpv.time-pos.changed");
        if (result === "replace") p.play(payload);
        if (result === "manual") p.properties.set("sid", "3");
        if (result !== "empty") await p.answer("subs.example/english", result === "invalid" ? "invalid" : subtitleText);
        p.emit("mpv.time-pos.changed");
        expect(p.notices.filter((text) => text.includes("subtitles"))).toEqual(
            result === "empty" ? [] : ["Downloading English subtitles…"]
        );
    }
});

test("English is selected during matching and switching it off cancels replacement", async () => {
    const p = offsetPlayer();
    await p.answer("opensubtitles-v3", { subtitles: [english, { ...english, url: "https://subs.example/other" }] });
    p.emit("mpv.time-pos.changed");
    for (const name of ["english", "other"]) {
        await p.answer("subs.example/" + name, offsetSrt);
        p.emit("mpv.time-pos.changed");
    }
    expect(p.tracks.size).toBe(1);
    const [id] = p.tracks.keys();
    expect(p.properties.get("sid")).toBe(id);
    expect(p.properties.get("secondary-sid")).toBe("1");
    expect(p.properties.get("secondary-sub-visibility")).toBe(false);
    p.properties.set("sid", "no");
    cue(p, 67.252, 69.421);
    expect(p.properties.get("sid")).toBe("no");
    expect(p.properties.get("secondary-sid")).toBe("no");
    expect(p.properties.get("secondary-sub-visibility")).toBe(true);
    expect(p.tracks.get(id)).toContain("Original timing");
    expect(p.subtitleCommands).toHaveLength(1);
    p.emit("mpv.end-file");
    expect(p.files.size).toBe(0);
});

test("a better direct match replaces the original without waiting for dialogue", async () => {
    const p = offsetPlayer();
    await p.answer("opensubtitles-v3", { subtitles: [english, { ...english, url: "https://subs.example/other" }] });
    p.emit("mpv.time-pos.changed");
    await p.answer("subs.example/english", offsetSrt);
    p.emit("mpv.time-pos.changed");
    expect([...p.tracks.values()][0]).toContain("Original timing");
    await p.answer("subs.example/other", subtitleText);
    p.emit("mpv.time-pos.changed");
    cue(p, 67.252, 69.421);
    expect([...p.tracks.values()]).toEqual(["OpenSubtitles · Unverified"]);
    expect([...p.files.values()]).toEqual([subtitleText]);
    expect(p.properties.get("secondary-sid")).toBe("no");
    expect(p.properties.get("secondary-sub-visibility")).toBe(true);
    expect(p.notices.filter((message) => message.includes("downloaded"))).toHaveLength(1);
});

test("pending English uses only hidden reference cues and releases the slot on manual changes or EOF", async () => {
    for (const change of ["aligned", "secondary", "visibility", "end"]) {
        const p = offsetPlayer();
        await p.answer("opensubtitles-v3", { subtitles: [english] });
        p.emit("mpv.time-pos.changed");
        await p.answer("subs.example/english", offsetSrt);
        p.emit("mpv.time-pos.changed");
        p.properties.set("time-pos", 8.652);
        p.properties.set("sub-start", 8.652);
        p.properties.set("sub-end", 12.364);
        p.emit("mpv.time-pos.changed");
        expect(p.subtitleCommands).toHaveLength(1);
        if (change === "secondary") p.properties.set("secondary-sid", "4");
        if (change === "visibility") p.properties.set("sub-visibility", !p.properties.get("sub-visibility"));
        if (change !== "end") cue(p, 8.652, 12.364);
        if (change === "aligned") {
            expect(p.tracks.get(String(p.properties.get("sid")))).toContain("Aligned");
            expect(p.properties.get("secondary-sid")).toBe("1");
        } else {
            expect(p.subtitleCommands).toHaveLength(1);
        }
        p.emit("mpv.end-file");
        expect(p.properties.get("secondary-sid")).toBe(change === "secondary" ? "4" : "no");
        expect(p.properties.get("secondary-sub-visibility")).toBe(true);
    }
});

/** A connected Simkl account whose first pull, at window load, found nothing new. */
async function simklConnected() {
    const p = player();
    p.preferences.set("simkl", {
        clientId: "id", accessToken: "token", lastActivityAt: "2026-12-01T00:00:00Z", fullPullVersion: 99
    });
    p.emit("iina.window-loaded");
    await Bun.sleep(0);
    await p.answer("/sync/activities", { all: "2026-12-01T00:00:00Z" });
    await Bun.sleep(0);
    return p;
}

test("coming back to Popcorn pulls what other devices watched, at most every five minutes", async () => {
    for (const event of ["sidebar", "iina.window-main.changed"]) {
        const p = await simklConnected();
        const comeBack = async () => {
            if (event === "sidebar") { p.openSidebar(); await Bun.sleep(320); }
            else { p.emit(event); await Bun.sleep(0); }
        };
        p.advance(4 * 60_000);
        await comeBack();
        expect(asked(p, "/sync/activities")).toBe(false);
        if (event === "sidebar") p.openSidebar();
        p.advance(60_000);
        await comeBack();
        expect(asked(p, "/sync/activities")).toBe(true);
    }
});

test("a pull that failed is tried again without waiting five minutes", async () => {
    const p = await simklConnected();
    p.advance(5 * 60_000);
    p.emit("iina.window-main.changed");
    await Bun.sleep(0);
    await p.answer("/sync/activities", {}, 503);
    await Bun.sleep(0);
    p.advance(10_000);
    p.emit("iina.window-main.changed");
    await Bun.sleep(0);
    expect(asked(p, "/sync/activities")).toBe(false);
    p.advance(20_000);
    p.emit("iina.window-main.changed");
    await Bun.sleep(0);
    expect(asked(p, "/sync/activities")).toBe(true);
});

/** Loki S1E2 on record: credits from 3072s, though the first ones are on screen at 2910s. */
async function creditsOnRecord(speech: string | null) {
    const p = longEpisode();
    p.properties.set("duration", 3192);
    p.emit("mpv.file-loaded");
    await p.answer("api.introdb.app", {});
    await p.answer("api.introdb.app", { outro: { start_sec: 3072, end_sec: 3192 } });
    const see = async (seconds: number, text: string) => {
        p.screen.text = text;
        moveTo(p, seconds);
        await Bun.sleep(0);
        p.emit("mpv.time-pos.changed");
        return p.view.visible ? />([^<>]+)<\/button>/.exec(p.view.content)?.[1] : "none";
    };
    await see(2850, "");
    if (speech === null) await p.answer("opensubtitles", { subtitles: [] });
    else {
        await p.answer("opensubtitles", { subtitles: [{ lang: "eng", url: "https://subs.example/1.srt" }] });
        await p.answer("subs.example", speech);
    }
    await Bun.sleep(0);
    return { p, see };
}

test("Next Episode appears with the first credits on screen, not the ones on record", async () => {
    const { see, p } = await creditsOnRecord("1\n00:48:20,000 --> 00:48:21,000\nDamn it!\n");
    expect(await see(2890, "AUDIO COMPUTERS")).toBe("none");
    expect(await see(2910, "WRITTEN\nBY\nELISSA KARASIK")).toBe("none");
    expect(await see(2914, "EXECUTIVE PRODUCER\nLOUIS D'ESPOSITO")).toBe("Next Episode");
    // Going back before them hides it again, and the picture is not read twice.
    const reads = p.screen.reads;
    expect(await see(2912, "")).toBe("Next Episode");
    expect(await see(3100, "")).toBe("Next Episode");
    expect(p.screen.reads).toBe(reads);
    expect(await see(2700, "")).toBe("none");
});

test("credits nobody has on record are found too, unless something is said after them", async () => {
    for (const [said, expected] of [["00:48:20", "Next Episode"], ["00:52:50", "none"]]) {
        const p = longEpisode();
        p.properties.set("duration", 3192);
        p.emit("mpv.file-loaded");
        moveTo(p, 2895);
        await p.answer("opensubtitles", { subtitles: [{ lang: "eng", url: "https://subs.example/1.srt" }] });
        await p.answer("subs.example", `1\n${said},000 --> ${said},900\nHello?\n`);
        await Bun.sleep(0);
        for (const [at, text] of [[2910, "DIRECTED BY KATE HERRON"], [2915, "WRITTEN BY ERIC MARTIN"], [2920, ""]] as const) {
            p.screen.text = text;
            moveTo(p, at);
            await Bun.sleep(0);
        }
        expect(p.view.visible ? "Next Episode" : "none").toBe(expected);
    }
});

test("one credit laid over the closing scene is not the credits", async () => {
    const { see } = await creditsOnRecord(null);
    expect(await see(2910, "EXECUTIVE PRODUCER\nBRUNO HELLER")).toBe("none");
    expect(await see(2914, "EXECUTIVE PRODUCER\nBRUNO HELLER")).toBe("none");
    expect(await see(2990, "")).toBe("none");
    expect(await see(3073, "")).toBe("Next Episode");
});

test("a scene between two parts of the credits is not offered up for skipping", async () => {
    const { see, p } = await creditsOnRecord("1\n00:51:00,000 --> 00:51:02,000\nIs this Hel?\n");
    const { reads } = p.screen;
    await see(2910, "DIRECTED BY KATE HERRON");
    expect(await see(2914, "WRITTEN BY ERIC MARTIN")).toBe("none");
    // Nor is the picture touched while there are lines still to come.
    expect(p.screen.reads).toBe(reads);
    expect(await see(3073, "")).toBe("Next Episode");
});

test("a Mac that cannot read the picture keeps the credits on record", async () => {
    const { see, p } = await creditsOnRecord(null);
    p.screen.status = 1;
    for (let at = 2860; at < 2960; at += 5) expect(await see(at, "DIRECTED BY KATE HERRON " + at)).toBe("none");
    expect(p.screen.reads).toBeLessThan(6);
    expect(await see(3073, "")).toBe("Next Episode");
});

test("keeping the display awake does not hold up other commands", () => {
    // IINA answers a plugin's commands one after another, each once it has exited. Run directly,
    // caffeinate kept a paste or a read of the picture waiting for up to its 30 seconds.
    const p = longEpisode();
    const awake = p.commands.filter((command) => command.join(" ").includes("caffeinate"));
    expect(awake.length).toBeGreaterThan(0);
    for (const [file, flag, script] of awake) {
        expect([file, flag]).toEqual(["/bin/sh", "-c"]);
        expect(script).toMatch(/^\/usr\/bin\/caffeinate -d -t \d+ >\/dev\/null 2>&1 &$/);
    }
});
