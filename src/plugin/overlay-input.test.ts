import { expect, test } from "bun:test";
import { createOverlayInput } from "./overlay-input";

test("targets fullscreen coordinates in points and consumes only an owned release", () => {
    let button = { action: "next" as const, revision: 1, frame: { width: 1920, height: 1080 } };
    const actions: string[] = [];
    const input = createOverlayInput(() => button, action => actions.push(action));
    const point = { x: 1750, y: 145 };
    expect(input.up(point)).toBe(false);
    expect(input.down(point)).toBe(true);
    expect(input.up(point)).toBe(true);
    expect(actions).toEqual(["next"]);
    expect(input.up(point)).toBe(false);
    input.down(point);
    button = { ...button, frame: { width: 1800, height: 1080 } };
    expect(input.up(point)).toBe(true);
    expect(actions).toEqual(["next"]);
    input.down({ x: 1630, y: 145 });
    expect(input.up({ x: 100, y: 100 })).toBe(true);
    expect(actions).toEqual(["next"]);
});

test("rejects invalid coordinates and invalid or absent window geometry", () => {
    let frame = { width: 640, height: 480 };
    const input = createOverlayInput(() => ({ action: "intro", revision: 1, frame }), () => {
        throw new Error("Invalid geometry must not activate the overlay");
    });
    expect(input.down({ x: NaN, y: 80 })).toBe(false);
    expect(input.down({ x: 545, y: Infinity })).toBe(false);
    for (const width of [0, -1, Infinity, NaN]) {
        frame = { width, height: 480 };
        expect(input.down({ x: 545, y: 80 })).toBe(false);
    }
    const hidden = createOverlayInput(() => null, () => {});
    expect(hidden.down({ x: 545, y: 80 })).toBe(false);
    expect(hidden.cancel()).toBe(false);
});
