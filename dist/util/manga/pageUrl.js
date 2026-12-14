"use strict";
// src/util/manga/pageUrl.ts
Object.defineProperty(exports, "__esModule", { value: true });
exports.isSafePageUrl = isSafePageUrl;
exports.sanitizePageUrls = sanitizePageUrls;
const ALLOWED_PROTOCOLS = new Set(["https:", "http:"]);
/**
 * True only for absolute http(s) URLs. discord.js treats any attachment string that is
 * not an http(s) URL as a local file path and uploads it, so an upstream entry such as
 * "/proc/self/environ" or "file:///app/.env" must never reach `files: [{ attachment }]`.
 */
function isSafePageUrl(value) {
    if (typeof value !== "string" || value.length === 0)
        return false;
    try {
        return ALLOWED_PROTOCOLS.has(new URL(value).protocol);
    }
    catch {
        return false;
    }
}
/** Keep only safe http(s) page URLs from an untrusted upstream image list. */
function sanitizePageUrls(images) {
    return images.filter(isSafePageUrl);
}
