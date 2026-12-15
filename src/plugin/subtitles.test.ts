import { expect, test } from "bun:test";
import { subtitleCandidates, subtitleFormat, subtitleLanguage } from "./subtitles";

test("subtitle tags support two-letter, regional and ISO 639-2 codes", () => {
    expect(["en-US", "eng", "English"].map(subtitleLanguage)).toEqual(["English", "English", "English"]);
    expect(subtitleLanguage("pt_BR")).toBe("Portuguese");
    expect(subtitleLanguage("fre")).toBe("French");
});

test("filters invalid tracks and ranks release, source and frame rate matches", () => {
    const track = { lang: "eng", url: "https://subs.example/1" };
    const results = subtitleCandidates({ subtitles: [
        null, {}, { ...track, lang: "fra" }, { ...track, url: "file:///etc/passwd" },
        { ...track, url: "https://" }, { ...track, url: "https://example.org/\n" },
        { ...track, fps: "25", filename: "Example.BluRay" },
        { ...track, fpsMilli: 23976, movieReleaseName: "Example.WEB-DL" },
        { ...track, subtitleFileName: "Example.WEB-DL.2160p.srt" }
    ] }, "Provider", "English", "Example.WEB-DL.2160p.mkv", 23.976);
    expect(results).toHaveLength(3);
    expect(results[2].score).toBeGreaterThan(results[1].score);
    expect(results[1].score).toBeGreaterThan(results[0].score);
    expect(subtitleCandidates({}, "Provider", "English", "", 0)).toEqual([]);
});

test("accepts timed text only", () => {
    expect(subtitleFormat("1\n00:00:01,000 --> 00:00:02,000\nExample")).toBe("srt");
    expect(subtitleFormat("WEBVTT\n\n00:01.000 --> 00:02.000\nExample")).toBe("vtt");
    expect(subtitleFormat("[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default")).toBe("ass");
    expect(subtitleFormat("<html>Rate limited</html>")).toBe("");
});

test("Doctor X UHDTV prefers the exact file, excludes wrong episodes and flags conflicting cuts", () => {
    const release = "Doctor.X.Mafia.in.White.S01E01.UHDTV.AC3.H.265.mkv";
    const results = subtitleCandidates({ subtitles: [
        { filename: "Doctor.X.Mafia.in.White.S01E02.UHDTV.AC3.H.265.srt" },
        { filename: "Doctor X Mafia in White 2x01.srt" },
        { episode: 2 },
        { filename: "Doctor.X.Mafia.in.White.S01E01.WEB-DL.AC3.H.265.srt" },
        { filename: "Doctor.X.Mafia.in.White.S01E01.UHDTV.AAC.H.264.srt" },
        { filename: "Doctor.X.Mafia.in.White.S01E01.UHDTV.AC3.H.265.en.srt" },
        { filename: "Doctor.X.Mafia.in.White.S01E01.UHDTV.Extended.srt" },
        { filename: release, fpsMilli: 25000 }
    ].map((item, i) => ({ ...item, lang: "eng", url: "https://subs.example/" + i })) },
    "Example", "English", release, 23.976).sort((a, b) => b.score - a.score);
    expect(results).toHaveLength(5);
    expect(results[0].url).toBe("https://subs.example/5");
    expect(results[0].match).toBe("Filename match");
    expect(results[1].match).toBe("UHDTV");
    expect(results.map((result) => result.automatic)).toEqual([true, true, false, false, false]);
});

test("uses release names for track labels without exposing private URLs or paths", () => {
    const [track] = subtitleCandidates({ subtitles: [{
        lang: "eng", url: "https://subs.example/1", subtitleFileName: "https://subs.example/private.srt",
        filename: "local/path.srt", movieReleaseName: "Example.S01E01.WEB-DL"
    }] }, "https://addon.example/private", "English", "", 0);
    expect(track.provider).toBe("Addon");
    expect(track.release).toBe("Example.S01E01.WEB-DL");
});
