import assert from "node:assert/strict";
import { test } from "node:test";

import { createFakeBrowser, loadScripts } from "./helpers/load-extension.mjs";

const PAGE_URL = "https://www.youtube.com/watch?v=abc123&t=42&q=%E6%B8%AC";

function assertSentToNativeHost(browser) {
    const { calls } = browser.runtime.sendNativeMessage;
    assert.equal(calls.length, 1);
    const [host, payload] = calls[0];
    assert.equal(host, "com.idownergo.bridge");
    assert.equal(payload.action, "open-url");
    const params = new URLSearchParams(Buffer.from(payload.params, "base64").toString("utf8"));
    assert.deepEqual(Object.fromEntries(params), {
        url: PAGE_URL,
        browser: "firefox",
        product: "iDownerGo"
    });
}

test("background.js sends a valid URL from the content script to the native host", async () => {
    const browser = createFakeBrowser();
    browser.runtime.sendNativeMessage.impl = async () => ({ status: "ok" });
    loadScripts(["background.js"], { browser });

    const [reply] = browser.runtime.onMessage.emit(
        { type: "openUrl", url: PAGE_URL },
        { id: browser.runtime.id }
    );

    assert.deepEqual({ ...(await reply) }, { status: "ok", success: true });
    assertSentToNativeHost(browser);
});

test("background.js sends the tab URL when the toolbar icon is clicked", async () => {
    const browser = createFakeBrowser();
    browser.runtime.sendNativeMessage.impl = async () => ({ success: true });
    loadScripts(["background.js"], { browser });

    await Promise.all(browser.action.onClicked.emit({ id: 7, url: PAGE_URL }));

    assertSentToNativeHost(browser);
    assert.equal(browser.tabs.sendMessage.calls.length, 0);
});

test("a configured exception from the native host reaches the script", async () => {
    const browser = createFakeBrowser();
    browser.runtime.sendNativeMessage.impl = async () => {
        throw new Error("No such native application");
    };
    browser.tabs.get.impl = async (id) => ({ id, url: PAGE_URL });
    loadScripts(["background.js"], { browser });

    await Promise.all(browser.action.onClicked.emit({ id: 7, url: PAGE_URL }));

    assert.equal(browser.tabs.sendMessage.calls.length, 1);
    assert.equal(browser.tabs.sendMessage.calls[0][0], 7);
});
