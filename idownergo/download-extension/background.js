"use strict";

/**
 * iDownerGo Firefox Extension (Unofficial Port)
 * Non-official community build ported for Mozilla Firefox.
 */

const NATIVE_HOST_NAME = "com.idownergo.bridge";
const PRODUCT_ID = "iDownerGo";
const BROWSER_TYPE = "firefox";
const MAX_URL_LENGTH = 2048;
const NATIVE_TIMEOUT_MS = 10_000;

function isPrivateIpv4([a, b]) {
    return (
        a === 0 ||
        a === 10 ||
        (a === 100 && b >= 64 && b <= 127) ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
    );
}

// Expands an IPv6 address serialized by `URL` (hexadecimal groups, at most one "::") to 8 numbers.
function parseIpv6(address) {
    const [left, right] = address.split("::").map((part) => (part ? part.split(":") : []));
    const groups = right ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
    return groups.map((group) => parseInt(group, 16));
}

function isPrivateIpv6(groups) {
    const leadingZeros = groups.findIndex((group) => group !== 0);
    if (leadingZeros === -1 || (leadingZeros === 7 && groups[7] === 1)) return true; // :: and ::1
    if ((groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xffc0) === 0xfe80) return true;
    // ::ffff:0:0/96 holds an IPv4 address in the last two groups.
    return leadingZeros === 5 && groups[5] === 0xffff && isPrivateIpv4([groups[6] >> 8, groups[6] & 0xff]);
}

// `hostname` must come from `URL`. It usually converts every IPv4 notation to dotted decimal, but some
// Firefox versions keep a number that is followed by a dot, such as "0x7f000001.".
function isLocalOrPrivateHost(hostname) {
    if (hostname.startsWith("[")) return isPrivateIpv6(parseIpv6(hostname.slice(1, -1)));
    const host = hostname.replace(/\.$/, "");
    const labels = host.split(".");
    const lastLabel = labels[labels.length - 1];
    if (lastLabel === "") return true; // An empty last label is not a valid name.
    if (/^(?:\d+|0x[\da-f]*)$/i.test(lastLabel)) {
        // The host is an IPv4 address. Reject it unless it is plain dotted decimal and public.
        const isDottedDecimal =
            labels.length === 4 && labels.every((label) => /^(?:0|[1-9]\d{0,2})$/.test(label) && Number(label) <= 255);
        return !isDottedDecimal || isPrivateIpv4(labels.map(Number));
    }
    return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local");
}

function validateMediaUrl(rawUrl) {
    if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
        return null;
    }
    if (/[\u0000-\u001F\u007F\s]/.test(rawUrl)) {
        return null;
    }
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            return null;
        }
        if (parsed.username || parsed.password) {
            return null;
        }
        if (isLocalOrPrivateHost(parsed.hostname)) {
            return null;
        }
        return parsed.toString();
    } catch (_) {
        return null;
    }
}

function encodeBase64Utf8(str) {
    const bytes = new TextEncoder().encode(str);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

function buildNativeParams(validatedUrl) {
    const searchParams = new URLSearchParams();
    searchParams.set("url", validatedUrl);
    searchParams.set("browser", BROWSER_TYPE);
    searchParams.set("product", PRODUCT_ID);
    return encodeBase64Utf8(searchParams.toString());
}

// Rejects when there is no answer in time. Firefox cannot cancel the message, so the host may still
// act on it; `Promise.race` ignores whatever it answers afterwards.
async function sendToNativeHost(payload) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Native host timeout")), NATIVE_TIMEOUT_MS);
    });
    try {
        return await Promise.race([browser.runtime.sendNativeMessage(NATIVE_HOST_NAME, payload), timeout]);
    } finally {
        clearTimeout(timer);
    }
}

function failureResult(code) {
    return { status: "error", success: false, message: code };
}

// Firefox has no error code for a missing native host, only this message text.
function classifyNativeError(error) {
    const message = error?.message;
    return typeof message === "string" && message.includes("No such native application")
        ? "not_found"
        : "native_error";
}

// Failure codes: "invalid_url", "not_found", "native_error". Nothing is logged here because
// both the URL and the error object can reveal which page the user visited.
async function launchDownloadUrl(targetUrl) {
    const validUrl = validateMediaUrl(targetUrl);
    if (!validUrl) return failureResult("invalid_url");
    try {
        const response = await sendToNativeHost({
            action: "open-url",
            params: buildNativeParams(validUrl)
        });
        if (response && (response.status === "ok" || response.success === true)) {
            return { status: "ok", success: true };
        }
        return failureResult("native_error");
    } catch (error) {
        return failureResult(classifyNativeError(error));
    }
}

function failureText(code) {
    const [titleKey, descKey] =
        code === "invalid_url"
            ? ["invalidUrlTitle", "invalidUrlDesc"]
            : code === "not_found"
              ? ["installDialogTitle", "installDialogDesc"]
              : ["nativeErrorTitle", "nativeErrorDesc"];
    return `${browser.i18n.getMessage(titleKey)}\n${browser.i18n.getMessage(descKey)}`;
}

// Null values restore the defaults from the manifest.
async function setTabBadge(tabId, text, title) {
    try {
        await Promise.all([browser.action.setBadgeText({ tabId, text }), browser.action.setTitle({ tabId, title })]);
    } catch (_) {
        // The tab was closed.
    }
}

async function isStillOnPage(tab) {
    try {
        return (await browser.tabs.get(tab.id)).url === tab.url;
    } catch (_) {
        return false; // The tab was closed.
    }
}

// True only when the content script confirms that it shows the dialog.
async function showDialogInPage(tabId, code) {
    try {
        const reply = await browser.tabs.sendMessage(tabId, { type: "showFailure", code });
        return reply?.shown === true;
    } catch (_) {
        return false; // No content script on this page.
    }
}

// The tab can change page during every wait, so the page is checked again before each result is shown.
async function showFailure(tab, code) {
    if (!(await isStillOnPage(tab))) return;
    const shown = await showDialogInPage(tab.id, code);
    if (!(await isStillOnPage(tab))) return;
    if (shown) {
        await setTabBadge(tab.id, null, null); // An older badge would show an outdated reason.
    } else {
        await setTabBadge(tab.id, "!", failureText(code));
    }
}

// 1. Handle Toolbar Icon Click (Browser Action)
browser.action.onClicked.addListener(async (tab) => {
    if (!tab) return;
    const result = await launchDownloadUrl(tab.url);
    if (result.success) {
        await setTabBadge(tab.id, null, null);
    } else {
        await showFailure(tab, result.message);
    }
});

// 2. Handle Messages from YouTube Content Script
browser.runtime.onMessage.addListener((message, sender) => {
    if (!sender || sender.id !== browser.runtime.id) {
        return Promise.resolve(failureResult("native_error"));
    }

    if (!message || typeof message !== "object" || message.type !== "openUrl") {
        return Promise.resolve(failureResult("native_error"));
    }

    const requestedUrl =
        typeof message.url === "string" && message.url.length > 0
            ? message.url
            : (sender.tab && sender.tab.url) || sender.url || "";

    return launchDownloadUrl(requestedUrl).then(async (result) => {
        if (result.success && sender.tab) await setTabBadge(sender.tab.id, null, null);
        return result;
    });
});
