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
    const requests: Array<{ url: string; answer: (data: unknown) => void }> = [];
    const notices: string[] = [];
    const subtitleCommands: string[][] = [];
    const tracks = new Map<string, string>();
    let nextId = 10;
    const files = new Map<string, string>();
    const clipboardReads: Array<(result: unknown) => void> = [];
    const calls: Array<{ method: string; context: string }> = [];
    const sidebarPosts: Array<{ name: string; data: unknown }> = [];
    const uiVisibility: boolean[] = [];
    const clickableValues: boolean[] = [];
    const view = { modes: 0, visible: false, content: "", clickable: false };
    // IINA 1.4.4 reports only built-in settings sidebars; plugin sidebars return null.
    const window = { sidebar: null as string | null, frame: { x: 0, y: 0, width: 1280, height: 720 } };
    let context = "network";
    const record = (method: string) => calls.push({ method, context });
    const onPlayer = (callback: () => void) => {
        context = "player";
        try { callback(); } finally { context = "network"; }
    };
    const request = (url: string) => new Promise((resolve) => {
        requests.push({ url, answer: (data) => resolve({ statusCode: 200, data, text: data }) });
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
            global: { getLabel: () => label, onMessage: noop },
            core: { getChapters: () => chapters, osd: (message: string) => { notices.push(message); record("osd"); }, setUIVisibility: (hidden: boolean) => uiVisibility.push(hidden), window },
            mpv: {
                getNumber: (key: string) => Number(properties.get(key) ?? 0),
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
                    if (command === "loadfile") properties.set("path", args[0]);
                }
            },
            sidebar: {
                loadFile: noop, show: noop, hide: noop,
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
                exec: (file: string, args: string[]) => file === "/usr/bin/pbpaste"
                    ? new Promise((resolve) => { expect(args).toEqual([]); clipboardReads.push(resolve); })
                    : Promise.resolve({ status: 0 }),
                ask: noop
            }
        }
    });
    return {
        notices, requests, files, tracks, subtitleCommands, view, window, calls, preferences, properties, events, messages, sidebarPosts, clipboardReads, uiVisibility, clickableValues,
        advance: (ms: number) => { now += ms; },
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
        async answer(host: string, data: unknown) {
            const index = requests.findIndex((request) => request.url.includes(host));
            expect(index).toBeGreaterThanOrEqual(0);
            requests.splice(index, 1)[0].answer(data);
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
    await p.answer("introdb.app", { intro: { start_sec: 0, end_sec: 100 } });
    p.emit("mpv.time-pos.changed");
    expect(p.view.content).toContain("Skip Intro");
    expect(p.view.clickable).toBe(false);
    p.click("intro");
    expect(p.properties.get("time-pos")).toBe(100.5);
    expect(p.view.visible).toBe(false);
    p.play(payload);
    p.properties.set("time-pos", 10);
    p.emit("mpv.file-loaded");
    await p.answer("introdb.app", { intro: { start_sec: 0, end_sec: 90 } });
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
    await p.answer("introdb.app", { intro: { start_sec: 0, end_sec: 100 } });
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

test("HTTP next-episode results wait for a player event before touching the overlay", async () => {
    const p = player();
    p.preferences.set("addons", [{ name: "Example", manifestUrl: "https://addon.example/manifest.json", enabled: true }]);
    p.emit("iina.window-loaded");
    p.play(payload);
    p.properties.set("time-pos", 1490);
    p.emit("mpv.file-loaded");
    await p.answer("manifest.json", { name: "Example", resources: ["stream"], types: ["series"] });
    const callsBeforeReply = p.calls.length;
    await p.answer("/stream/", { streams: [{ url: "https://media.example/next.mkv", title: "Example.S01E02.1080p" }] });
    expect(p.calls.length).toBe(callsBeforeReply);
    p.emit("mpv.time-pos.changed");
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

test("late skip replies cannot touch the overlay after the window closes", async () => {
    const p = player();
    p.emit("iina.window-loaded");
    p.play(payload);
    p.emit("mpv.file-loaded");
    p.emit("iina.window-will-close");
    const callsAfterClose = p.calls.length;
    await p.answer("introdb.app", { intro: { start_sec: 0, end_sec: 100 } });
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
