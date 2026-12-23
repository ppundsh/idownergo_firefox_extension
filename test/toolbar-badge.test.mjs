import assert from "node:assert/strict";
import { test } from "node:test";

import { createFakePage } from "./helpers/fake-dom.mjs";
import { createFakeBrowser, createFakeConsole, loadScripts } from "./helpers/load-extension.mjs";

const TAB_ID = 7;
const SITE_URL = "https://video.example.com/v/1";

const NATIVE = {
    ok: async () => ({ status: "ok" }),
    not_found: async () => {
        throw new Error("No such native application com.idownergo.bridge");
    },
    native_error: async () => ({ status: "error" })
};

const TITLE = {
    invalid_url: /^Page Not Supported\n.*cannot be sent/,
    not_found: /^Desktop App Not Installed\n.*install the desktop application/,
    native_error: /^No Successful Response from the Desktop App\n.*make sure it is installed/
};

// A background script with one tab. `tab` can be changed to imitate navigation; null means closed.
// Every tab API rejects for a closed tab, as Firefox does.
function setUp({ url = SITE_URL, native = NATIVE.ok } = {}) {
    const browser = createFakeBrowser();
    const console = createFakeConsole();
    const state = { tab: { id: TAB_ID, url }, badge: null, title: null };
    const requireTab = (tabId) => {
        if (!state.tab || tabId !== state.tab.id) throw new Error(`Invalid tab ID: ${tabId}`);
    };
    browser.runtime.sendNativeMessage.impl = native;
    browser.tabs.get.impl = async (tabId) => {
        requireTab(tabId);
        return { ...state.tab };
    };
    browser.tabs.sendMessage.impl = async () => {
        throw new Error("Could not establish connection. Receiving end does not exist.");
    };
    browser.action.setBadgeText.impl = async ({ tabId, text }) => {
        requireTab(tabId);
        state.badge = text;
    };
    browser.action.setTitle.impl = async ({ tabId, title }) => {
        requireTab(tabId);
        state.title = title;
    };
    loadScripts(["background.js"], { browser, console });
    const click = () => Promise.all(browser.action.onClicked.emit({ ...state.tab }));
    return { browser, console, state, click };
}

function assertNoBadge({ browser, state }) {
    assert.equal(state.badge, null);
    assert.equal(state.title, null);
    assert.ok(browser.action.setBadgeText.calls.every(([{ text }]) => text === null));
}

for (const code of Object.keys(TITLE)) {
    test(`a site without the content script gets a badge for ${code}`, async () => {
        const url = code === "invalid_url" ? "http://192.168.0.1/" : SITE_URL;
        const { state, click, console } = setUp({ url, native: NATIVE[code] });
        await click();
        assert.equal(state.badge, "!");
        assert.match(state.title, TITLE[code]);
        assert.ok(!state.title.includes(url));
        assert.deepEqual(console.calls, []);
    });
}

test("a tab whose URL Firefox does not reveal gets the invalid_url badge", async () => {
    const { state, click } = setUp();
    state.tab.url = undefined;
    await click();
    assert.equal(state.badge, "!");
    assert.match(state.title, TITLE.invalid_url);
});

test("the next success in the tab clears the badge and restores the title", async () => {
    const { browser, state, click } = setUp({ native: NATIVE.native_error });
    await click();
    assert.equal(state.badge, "!");
    browser.runtime.sendNativeMessage.impl = NATIVE.ok;
    await click();
    assert.equal(state.badge, null);
    assert.equal(state.title, null);
});

test("a success from the page button also clears the badge", async () => {
    const { browser, state, click } = setUp({ native: NATIVE.native_error });
    await click();
    assert.equal(state.badge, "!");
    browser.runtime.sendNativeMessage.impl = NATIVE.ok;
    const sender = { id: browser.runtime.id, tab: { id: TAB_ID } };
    const [reply] = browser.runtime.onMessage.emit({ type: "openUrl", url: SITE_URL }, sender);
    assert.equal((await reply).success, true);
    assert.equal(state.badge, null);
    assert.equal(state.title, null);
});

test("no badge is set when the page shows the dialog", async () => {
    const env = setUp({ native: NATIVE.not_found });
    env.browser.tabs.sendMessage.impl = async () => ({ shown: true });
    await env.click();
    const [tabId, message] = env.browser.tabs.sendMessage.calls[0];
    assert.equal(tabId, TAB_ID);
    assert.deepEqual({ ...message }, { type: "showFailure", code: "not_found" });
    assertNoBadge(env);
});

test("a shown dialog clears the older badge in the tab", async () => {
    const { browser, state, click } = setUp({ native: NATIVE.native_error });
    await click();
    assert.equal(state.badge, "!");
    browser.tabs.sendMessage.impl = async () => ({ shown: true });
    await click();
    assert.equal(state.badge, null);
    assert.equal(state.title, null);
});

test("a shown dialog leaves the badge alone when the tab has changed page", async () => {
    const { browser, state, click } = setUp({ native: NATIVE.not_found });
    browser.tabs.sendMessage.impl = async () => {
        Object.assign(state, { badge: "!", title: "newer failure" });
        state.tab.url = "https://other.example.com/";
        return { shown: true };
    };
    await click();
    assert.equal(state.badge, "!");
    assert.equal(state.title, "newer failure");
});

test("a page that does not confirm the dialog gets the badge", async () => {
    for (const reply of [undefined, null, {}, true, "shown", { shown: false }, { shown: "true" }]) {
        const { browser, state, click } = setUp({ native: NATIVE.not_found });
        browser.tabs.sendMessage.impl = async () => reply;
        await click();
        assert.equal(state.badge, "!");
    }
});

test("nothing is shown when the tab changes page while the native host is working", async () => {
    for (const url of ["https://other.example.com/", undefined]) {
        const env = setUp();
        env.browser.runtime.sendNativeMessage.impl = async () => {
            env.state.tab.url = url;
            return { status: "error" };
        };
        await env.click();
        assert.equal(env.browser.tabs.sendMessage.calls.length, 0);
        assertNoBadge(env);
    }
});

test("no badge is set when the tab changes page while the content script is asked", async () => {
    const env = setUp({ native: NATIVE.native_error });
    env.browser.tabs.sendMessage.impl = async () => {
        env.state.tab.url = "https://other.example.com/";
        throw new Error("Receiving end does not exist.");
    };
    await env.click();
    assertNoBadge(env);
});

test("closing the tab at any point causes no unhandled exception", async () => {
    for (const native of [NATIVE.ok, NATIVE.native_error, NATIVE.not_found]) {
        const env = setUp();
        env.browser.runtime.sendNativeMessage.impl = (...args) => {
            env.state.tab = null;
            return native(...args);
        };
        await env.click();
        assertNoBadge(env);
    }
    const env = setUp({ native: NATIVE.native_error });
    const { impl } = env.browser.action.setBadgeText;
    env.browser.action.setBadgeText.impl = (details) => {
        env.state.tab = null;
        return impl(details);
    };
    await env.click();
    assert.equal(env.browser.action.setBadgeText.calls.length, 1);
    assert.equal(env.state.badge, null);
    assert.equal(env.state.title, null);
});

test("background.js and common.js agree on the failure message", async () => {
    const url = "https://www.youtube.com/watch?v=abc123";
    const env = setUp({ url, native: NATIVE.not_found });
    const pageBrowser = createFakeBrowser();
    const page = createFakePage(url);
    const content = loadScripts(["config.js", "common.js"], { browser: pageBrowser, page });
    env.browser.tabs.sendMessage.impl = async (_tabId, message) => pageBrowser.runtime.onMessage.emit(message)[0];
    pageBrowser.runtime.sendMessage.impl = async (message) =>
        env.browser.runtime.onMessage.emit(message, { id: env.browser.runtime.id, tab: { id: TAB_ID, url } })[0];
    const links = () => page.document.body.all().filter((element) => element.tagName === "A").length;

    await env.click();
    assert.equal(links(), 1);
    assertNoBadge(env);

    page.document.body.textContent = "";
    await content.handleDownloadClick();
    assert.equal(links(), 1);

    env.browser.runtime.sendNativeMessage.impl = NATIVE.native_error;
    await content.handleDownloadClick();
    assert.match(page.document.body.textContent, /No Successful Response/);
    assert.equal(links(), 0);
});
