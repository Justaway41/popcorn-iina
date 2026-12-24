/**
 * JSON over IINA's HTTP API. Kept apart from the plugin entry so the modules that only need
 * to fetch something do not have to reach into it.
 */

export function safeJson(value: unknown): unknown {
    if (typeof value !== "string") return value ?? null;
    try {
        return JSON.parse(value) as unknown;
    } catch {
        return null;
    }
}

export interface JsonClient {
    getJson(url: string): Promise<unknown>;
    postJson(url: string, body: unknown): Promise<unknown>;
}

export function createJsonClient(http: IINA.API.HTTP): JsonClient {
    const read = (response: { statusCode: number; data?: unknown; text?: string }): unknown => {
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new Error(`Request failed with HTTP ${response.statusCode}.`);
        }
        const data = safeJson(response.data ?? response.text);
        if (data === null) throw new Error("Response was not valid JSON.");
        return data;
    };
    return {
        async getJson(url) {
            return read(await http.get(url, {
                params: {},
                headers: { Accept: "application/json" },
                data: {}
            }));
        },
        async postJson(url, body) {
            return read(await http.post(url, {
                params: {},
                headers: { Accept: "application/json", "Content-Type": "application/json" },
                data: body
            }));
        }
    };
}

/**
 * Asks for one byte, so a video of any size costs nothing. Bounded, because IINA runs a plugin's
 * commands one at a time: about 20s at worst.
 */
const CURL_ARGS = [
    "-sLg", "-A", "libmpv", "-r", "0-0", "-o", "/dev/null",
    "--proto", "=http,https", "--proto-redir", "=http,https",
    "--connect-timeout", "4", "--max-time", "10",
    "--retry", "3", "--retry-delay", "1", "--retry-max-time", "12", "--retry-connrefused",
    "-w", "%{http_code} %{num_redirects} %{url_effective}"
];

/**
 * Finds the address a stream link redirects to. FFmpeg follows every redirect again each time it
 * connects, so a link with three of them needs 12 requests to open and 4 for every jump. `found` gets
 * the link itself when there is nothing better, and does not run on IINA's main queue.
 * ponytail: an address that works only once would not open; if one turns up, ask for it twice here.
 */
export function followRedirects(utils: IINA.API.Utils, url: string, found: (address: string) => void): void {
    try {
        void utils.exec("/usr/bin/curl", [...CURL_ARGS, url]).then(({ status, stdout }) => {
            // 206 is a server that can jump to any part of the video; an error page is not one.
            const address = status === 0 ? /^206 [1-9]\d* (https?:\/\/\S+)\s*$/i.exec(String(stdout ?? ""))?.[1] : null;
            found(address ?? url);
        }, () => found(url));
    } catch {
        found(url);
    }
}
