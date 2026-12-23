import assert from "node:assert/strict";
import { test } from "node:test";

import { createFakePage } from "./helpers/fake-dom.mjs";
import { createFakeBrowser, createFakeConsole, loadScripts } from "./helpers/load-extension.mjs";

const PAGE_URL = "https://www.youtube.com/watch?v=abc123";
const NOT_FOUND_MESSAGE = "No such native application com.idownergo.bridge";

// Sends one message as the content script would. `native` replaces the native host.
async function request(native, message = { type: "openUrl", url: PAGE_URL }, sender) {
    const browser = createFakeBrowser();
    const console = createFakeConsole();
    browser.runtime.sendNativeMessage.impl = native;
    loadScripts(["background.js"], { browser, console });
    const [reply] = browser.runtime.onMessage.emit(message, sender ?? { id: browser.runtime.id });
    return { reply: { ...(await reply) }, browser, console };
}

const failure = (message) => ({ status: "error", success: false, message });

test("an accepted request is reported as success", async () => {
    for (const response of [{ status: "ok" }, { success: true }, { status: "ok", success: true }]) {
        const { reply } = await request(async () => response);
        assert.deepEqual(reply, { status: "ok", success: true });
    }
});

test("a missing native host is reported as not_found", async () => {
    for (const message of [NOT_FOUND_MESSAGE, `Error: ${NOT_FOUND_MESSAGE}`]) {
        const { reply } = await request(async () => {
            throw new Error(message);
        });
        assert.deepEqual(reply, failure("not_found"));
    }
});

test("every other exception is reported as native_error", async () => {
    const thrown = [
        new Error("An unexpected error occurred"),
        new Error("Native application tried to send a message of 9999999 bytes"),
        new Error(""),
        new Error("x".repeat(1_000_000)),
        { message: 42 },
        { message: null },
        { message: [NOT_FOUND_MESSAGE] },
        Object.create(null),
        NOT_FOUND_MESSAGE,
        undefined,
        null,
        0
    ];
    for (const error of thrown) {
        const { reply } = await request(async () => {
            throw error;
        });
        assert.deepEqual(reply, failure("native_error"));
    }
});

test("a synchronous exception is classified like a rejection", async () => {
    const { reply } = await request(() => {
        throw new Error(NOT_FOUND_MESSAGE);
    });
    assert.deepEqual(reply, failure("not_found"));
});

test("an unexpected response is reported as native_error", async () => {
    const responses = [
        undefined, null, true, false, 0, 1, "", "ok", "x".repeat(1_000_000), [], ["ok"], {},
        { status: "error" },
        { status: "OK" },
        { status: ["ok"] },
        { status: { toString: "ok" } },
        { status: null, success: null },
        { success: false },
        { success: "true" },
        { success: 1 },
        { message: "not_found" },
        { status: "error", message: NOT_FOUND_MESSAGE },
        Object.create(null)
    ];
    for (const response of responses) {
        const { reply } = await request(async () => response);
        assert.deepEqual(reply, failure("native_error"));
    }
});

test("an invalid URL is reported as invalid_url and never reaches the native host", async () => {
    for (const url of ["about:addons", "http://127.0.0.1/", "http://[::1]/", "x".repeat(5000)]) {
        const { reply, browser } = await request(async () => ({ status: "ok" }), { type: "openUrl", url });
        assert.deepEqual(reply, failure("invalid_url"));
        assert.equal(browser.runtime.sendNativeMessage.calls.length, 0);
    }
});

test("a rejected message uses a defined result code and never reaches the native host", async () => {
    const cases = [
        [{ type: "openUrl", url: PAGE_URL }, { id: "other@extension" }],
        [{ type: "other", url: PAGE_URL }],
        [null],
        ["openUrl"]
    ];
    for (const [message, sender] of cases) {
        const { reply, browser } = await request(async () => ({ status: "ok" }), message, sender);
        assert.deepEqual(reply, failure("native_error"));
        assert.equal(browser.runtime.sendNativeMessage.calls.length, 0);
    }
});

test("background.js writes nothing to the console", async () => {
    const outcomes = [
        async () => ({ status: "ok" }),
        async () => ({ status: "error", url: PAGE_URL }),
        async () => {
            throw new Error(`failed for ${PAGE_URL}`);
        }
    ];
    for (const native of outcomes) {
        for (const url of [PAGE_URL, "http://192.168.0.1/private"]) {
            const { console } = await request(native, { type: "openUrl", url });
            assert.deepEqual(console.calls, []);
        }
    }
});

// Lets every pending promise callback run.
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A native host that answers only when `resolve` or `reject` is called, and a background script on a
// fake clock. `clock.advance(ms)` moves the time; `clock.timerCount()` counts the pending timers.
function setUpSilentHost() {
    const browser = createFakeBrowser();
    const clock = createFakePage(PAGE_URL);
    const console = createFakeConsole();
    const host = {};
    browser.runtime.sendNativeMessage.impl = () =>
        new Promise((resolve, reject) => Object.assign(host, { resolve, reject }));
    const { setTimeout, clearTimeout } = clock;
    loadScripts(["background.js"], { browser, console, page: { setTimeout, clearTimeout } });
    // Sends one message as the content script would. `replies` collects every result.
    const send = () => {
        const replies = [];
        const [reply] = browser.runtime.onMessage.emit({ type: "openUrl", url: PAGE_URL }, { id: browser.runtime.id });
        reply.then((result) => replies.push({ ...result }));
        return replies;
    };
    return { browser, clock, console, host, send };
}

const LATE_ANSWERS = [
    ["success", (host) => host.resolve({ status: "ok" })],
    ["error response", (host) => host.resolve({ status: "error" })],
    ["rejection", (host) => host.reject(new Error(NOT_FOUND_MESSAGE))]
];

test("a silent native host is reported as native_error after 10 seconds, not before", async () => {
    const { clock, send } = setUpSilentHost();
    const replies = send();
    clock.advance(9999);
    await flush();
    assert.deepEqual(replies, []);
    clock.advance(1);
    await flush();
    assert.deepEqual(replies, [failure("native_error")]);
    assert.equal(clock.timerCount(), 0);
});

test("an answer within the limit is unchanged and leaves no timer", async () => {
    const expected = [{ status: "ok", success: true }, failure("native_error"), failure("not_found")];
    for (const [index, [, answer]] of LATE_ANSWERS.entries()) {
        const { clock, host, send } = setUpSilentHost();
        const replies = send();
        clock.advance(9999);
        answer(host);
        await flush();
        assert.deepEqual(replies, [expected[index]]);
        assert.equal(clock.timerCount(), 0);
    }
});

test("a synchronous exception leaves no timer", async () => {
    const { browser, clock, send } = setUpSilentHost();
    browser.runtime.sendNativeMessage.impl = () => {
        throw new Error(NOT_FOUND_MESSAGE);
    };
    const replies = send();
    await flush();
    assert.deepEqual(replies, [failure("not_found")]);
    assert.equal(clock.timerCount(), 0);
});

// An unhandled rejection fails the test run by itself.
for (const [name, answer] of LATE_ANSWERS) {
    test(`a late ${name} produces no second result`, async () => {
        const { clock, console, host, send } = setUpSilentHost();
        const replies = send();
        clock.advance(10_000);
        await flush();
        answer(host);
        await flush();
        assert.deepEqual(replies, [failure("native_error")]);
        assert.deepEqual(console.calls, []);
    });
}

test("the page button shows the dialog when the native host stays silent", async () => {
    const env = setUpSilentHost();
    const pageBrowser = createFakeBrowser();
    const page = createFakePage(PAGE_URL);
    const content = loadScripts(["config.js", "common.js"], { browser: pageBrowser, page });
    pageBrowser.runtime.sendMessage.impl = async (message) =>
        env.browser.runtime.onMessage.emit(message, { id: env.browser.runtime.id })[0];

    const clicked = content.handleDownloadClick();
    await flush();
    env.clock.advance(10_000);
    await clicked;
    assert.match(page.document.body.textContent, /No Successful Response/);
});

// Clicks the toolbar icon of one tab and lets the time limit pass without an answer.
async function clickAndTimeOut({ dialog }) {
    const env = setUpSilentHost();
    const tab = { id: 7, url: PAGE_URL };
    env.browser.tabs.get.impl = async () => ({ ...tab });
    env.browser.tabs.sendMessage.impl = async () => ({ shown: dialog });
    const clicked = Promise.all(env.browser.action.onClicked.emit({ ...tab }));
    await flush();
    env.clock.advance(10_000);
    await clicked;
    return env;
}

test("the toolbar icon asks the page for the dialog when the native host stays silent", async () => {
    const { browser } = await clickAndTimeOut({ dialog: true });
    assert.deepEqual({ ...browser.tabs.sendMessage.calls[0][1] }, { type: "showFailure", code: "native_error" });
});

test("the toolbar icon shows the badge when the native host stays silent, and a late success keeps it", async () => {
    const { browser, host } = await clickAndTimeOut({ dialog: false });
    const badgeTexts = () => browser.action.setBadgeText.calls.map(([{ text }]) => text);
    assert.deepEqual(badgeTexts(), ["!"]);
    host.resolve({ status: "ok" });
    await flush();
    assert.deepEqual(badgeTexts(), ["!"]);
});
