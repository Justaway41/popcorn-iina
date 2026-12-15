import type { OverlayAction } from "./intro";

// One layout drives CSS and native hit-testing, in window points (not Retina pixels).
const layout = {
    right: [12, 6, 120],
    bottom: [64, 12, 120],
    width: [128, 27, 210],
    height: [32, 6, 50]
} as const;

export const OVERLAY_BUTTON_LAYOUT = Object.entries(layout).map(([property, [min, vmin, max]]) =>
    `${property}: clamp(${min}px, ${vmin}vmin, ${max}px);`
).join("\n");

interface Point { x: number; y: number }
interface Button {
    action: OverlayAction;
    revision: number;
    frame: { width: number; height: number };
}

function contains(point: Point, { frame }: Button): boolean {
    if (![point.x, point.y, frame.width, frame.height].every(Number.isFinite) ||
        frame.width <= 0 || frame.height <= 0) return false;
    const unit = Math.min(frame.width, frame.height) / 100;
    const size = ([min, vmin, max]: readonly number[]) => Math.max(min, Math.min(vmin * unit, max));
    const right = frame.width - size(layout.right);
    const bottom = size(layout.bottom);
    return point.x >= right - size(layout.width) && point.x <= right &&
        point.y >= bottom && point.y <= bottom + size(layout.height);
}

/** Avoid IINA's synchronous WebKit hitTest run loop; the overlay itself stays non-clickable. */
export function createOverlayInput(current: () => Button | null, activate: (action: OverlayAction) => void) {
    let pressed: { button: Button; point: Point; cancelled: boolean } | null = null;
    return {
        down(point: Point): boolean {
            pressed = null;
            const button = current();
            if (!button || !contains(point, button)) return false;
            pressed = { button, point, cancelled: false };
            return true;
        },
        up(point: Point): boolean {
            const start = pressed;
            pressed = null;
            if (!start) return false;
            const button = current();
            if (!start.cancelled && button && button.action === start.button.action && button.revision === start.button.revision &&
                button.frame.width === start.button.frame.width && button.frame.height === start.button.frame.height &&
                Math.hypot(point.x - start.point.x, point.y - start.point.y) <= 6 && contains(point, button)) {
                activate(button.action);
            }
            // A release outside the button must not become IINA's pause/fullscreen click.
            return true;
        },
        cancel(): boolean {
            // Still consume the release if hiding/dragging cancelled a press we already owned.
            if (pressed) pressed.cancelled = true;
            return false;
        }
    };
}
