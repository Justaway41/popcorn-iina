import { expect, test } from "bun:test";

import { extendCredits, isCreditText, lastSpoken } from "./credits";

test("tells credit cards from other writing on screen", () => {
    // Read by macOS from real frames, mistakes included.
    for (const text of [
        "WRITTEN\nBY\nELISSA KARASIK",
        "EXECUTIVE PRODUCER\nLOUIS D'ESPOSITO",
        "directed by bert & bertie",
        "O-EXECUTIVE PRODUCER\nREBECCA KIRSCH",
        "DIRECTOR\nOF\nPHOTOGRAPHY\nAUTUMN DURALD ARKAPAW",
        "FIRST ASSISTANT DIRECTOR\nRICHARD GRAVES",
        "BASED ON THE GAME\nLEAGUE OF LEGENDS",
        "Teleplay by CHRISTOPHER YOST"
    ]) expect(isCreditText(text)).toBe(true);
    for (const text of [
        "",
        "AUDIO\nCOMPUTERS\nPS GA",
        "COMPUTERS CAPPLIANCES SMPUTERS DESKTOPS LAPTOPS TOWERS",
        "HAWKINS POWER AND LIGHT 0808-88",
        "IV APOCALYPTIC EVENT REPORT EVENT DETAILS",
        "E64-1383"
    ]) expect(isCreditText(text)).toBe(false);
});

const srt = (...cues: Array<[string, string]>) => cues
    .map(([from, text], index) => `${index + 1}\n00:${from},000 --> 00:${from},900\n${text}\n`).join("\n");

test("the picture is left alone until the last line before the known credits", () => {
    // Loki S1E4: a song over the first credits, then a scene, then the rest at 45:12.
    const scene = srt(["42:27", "Should tumble from the sky"], ["44:33", "Let it happen"], ["44:50", "Is this Hel?"], ["45:01", "Come with us."], ["45:20", "After."]);
    expect(lastSpoken(scene, 2712)).toBe(2701);
    // Sounds, music, and what a deaf viewer is told about them are not speech.
    expect(lastSpoken(srt(["48:20", "Damn it!"], ["50:40", "(THEME MUSIC PLAYING)"], ["50:50", "♪ la la ♪"], ["51:00", "[door shuts]"]), 3072)).toBe(2900);
    expect(lastSpoken("", 3072)).toBe(0);
});

test("found credits start earlier but keep the end the databases gave", () => {
    expect(extendCredits({ start: 3072, end: 3192 }, 2910, 3192)).toEqual({ start: 2910, end: 3192 });
    expect(extendCredits(null, 2910, 3192)).toEqual({ start: 2910, end: 3192 });
    // With a scene afterwards the stretch stays short enough to be offered as an outro.
    expect(extendCredits({ start: 2571, end: 2800 }, 2425, 3000)).toEqual({ start: 2500, end: 2800 });
});
