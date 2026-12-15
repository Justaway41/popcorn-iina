import { expect, test } from "bun:test";
import { createCueMatcher, shiftSrt } from "./subtitle-sync";

const timings = [
    ["00:00:44,252", "00:00:47,964"],
    ["00:01:42,852", "00:01:45,021"],
    ["00:01:46,689", "00:01:48,900"],
    ["01:03:23,174", "01:03:24,675"],
    ["01:03:25,635", "01:03:28,054"],
    ["01:05:37,183", "01:05:42,188"]
];

const srt = [...timings, ...Array.from({ length: 15 }, (_, i) =>
    [`00:20:${10 + i},000`, `00:20:${11 + i},000`]
)].map(([a, b], i) => `${i + 1}\n${a} --> ${b}\nTest`).join("\n\n");

test("matches a runtime-supported cue, then needs two agreeing cues to move after an edit or seek", () => {
    const match = createCueMatcher(srt, 3905.388)!;
    expect(match(8652, 12364)).toBe(35600);
    expect(match(3766374, 3767874, 35600)).toBeUndefined();
    expect(match(3766374, 3767874, 35600)).toBeUndefined();
    expect(match(3768835, 3771254, 35600)).toBe(36800);
    expect(match(67252, 69421, 36800)).toBeUndefined();
    expect(match(71089, 73300, 36800)).toBe(35600);
});

test("ignores wrong runtimes, sparse files, ambiguous or unrelated cues", () => {
    expect(createCueMatcher(srt, 1500)).toBeNull();
    expect(createCueMatcher(srt, 3942)).toBeNull();
    expect(createCueMatcher("1\n01:05:37,183 --> 01:05:42,188\nTest", 3905)).toBeNull();
    const match = createCueMatcher(srt, 3905)!;
    expect(match(8652, 12300)).toBeUndefined();
    expect(match(1174000, 1175000)).toBeUndefined();
    const ambiguous = createCueMatcher(srt + "\n\n22\n00:00:43,252 --> 00:00:46,964\nTest", 3905)!;
    expect(ambiguous(8652, 12364)).toBeUndefined();
});

test("retimes SRT blocks without changing dialogue, clipping or dropping cues before zero", () => {
    const text = "1\r\n00:00:01,000 --> 00:00:03,000\r\nEarly\r\n\r\n" +
        "2\r\n00:00:34,500 --> 00:00:37,001\r\nTest\r\nLine 2\r\n\r\n" +
        "3\r\n01:00:44,252 --> 01:00:47,964\r\nLine 3";
    expect(shiftSrt(text, 35600)).toBe("2\n00:00:00,000 --> 00:00:01,401\nTest\nLine 2\n\n" +
        "3\n01:00:08,652 --> 01:00:12,364\nLine 3\n");
});

test("a new playback position cannot confirm a short cue from before a seek", () => {
    const sample = srt + "\n\n22\n00:00:37,100 --> 00:00:38,200\nTest" +
        "\n\n23\n00:10:37,100 --> 00:10:38,200\nTest" +
        "\n\n24\n00:10:39,100 --> 00:10:40,200\nTest";
    const match = createCueMatcher(sample, 3905.388)!;
    expect(match(1500, 2600)).toBeUndefined();
    expect(match(601500, 602600)).toBeUndefined();
    expect(match(603500, 604600)).toBe(35600);
    expect(match(1500, 2600)).toBeUndefined();
});
