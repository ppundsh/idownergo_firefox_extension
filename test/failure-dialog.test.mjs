import assert from "node:assert/strict";
import { test } from "node:test";

import { computeStyle, contrast, parseCss } from "./helpers/css.mjs";
import { createFakePage } from "./helpers/fake-dom.mjs";
import { createFakeBrowser, createFakeConsole, loadScripts } from "./helpers/load-extension.mjs";

const PAGE_URL = "https://www.youtube.com/watch?v=abc123";
const OVERLAY_ID = "itdl-install-overlay";

const KEYS = ["Tab", "Enter", " ", "Escape", "k", "f", "ArrowLeft"];

const TEXT = {
    invalid_url: ["Page Not Supported", /cannot be sent/],
    not_found: ["Desktop App Not Installed", /install the desktop application/],
    native_error: ["No Successful Response from the Desktop App", /make sure it is installed/]
};

function loadPage() {
    const browser = createFakeBrowser();
    const page = createFakePage(PAGE_URL);
    const console = createFakeConsole();
    const context = loadScripts(["config.js", "common.js"], { browser, page, console });
    const overlays = () => page.document.body.children.filter((element) => element.id.endsWith(OVERLAY_ID));
    return { browser, page, console, context, overlays };
}

function show(loaded, code) {
    loaded.browser.runtime.onMessage.emit({ type: "showFailure", code });
    const [dialog] = loaded.overlays();
    const find = (tag) => dialog.all().find((element) => element.tagName === tag);
    return { dialog, find };
}

// A focused control of the page, as after a click on the download button.
function focusPageButton(page) {
    const button = page.document.body.appendChild(page.document.createElement("button"));
    button.focus();
    return button;
}

function assertDialog(page, overlays, code) {
    assert.equal(overlays().length, 1);
    const elements = overlays()[0].all();
    const only = (tag) => elements.filter((element) => element.tagName === tag);
    const [title, description] = TEXT[code];
    assert.deepEqual(only("H2").map((element) => element.textContent), [title]);
    assert.match(only("P")[0].textContent, description);
    assert.deepEqual(only("BUTTON").map((element) => element.textContent), ["Close"]);
    assert.deepEqual(
        only("A").map((element) => element.href),
        code === "not_found" ? ["https://download.idownergo.com/idownergo.exe"] : []
    );
    only("BUTTON")[0].click();
    page.settle();
    assert.equal(overlays().length, 0);
}

for (const code of Object.keys(TEXT)) {
    test(`the page button shows the dialog for ${code}`, async () => {
        const { browser, page, context, overlays } = loadPage();
        browser.runtime.sendMessage.impl = async () => ({ status: "error", success: false, message: code });
        await context.handleDownloadClick();
        assert.deepEqual({ ...browser.runtime.sendMessage.calls[0][0] }, { type: "openUrl", url: PAGE_URL });
        assertDialog(page, overlays, code);
    });

    test(`a toolbar failure message shows the dialog for ${code}`, async () => {
        const { browser, page, overlays } = loadPage();
        const [reply] = browser.runtime.onMessage.emit({ type: "showFailure", code });
        assert.deepEqual({ ...(await reply) }, { shown: true });
        assertDialog(page, overlays, code);
    });
}

test("the page button shows no dialog after success", async () => {
    for (const response of [{ status: "ok" }, { success: true }]) {
        const { browser, context, overlays } = loadPage();
        browser.runtime.sendMessage.impl = async () => response;
        await context.handleDownloadClick();
        assert.equal(overlays().length, 0);
    }
});

test("an unknown code or response shows the general error without a download link", async () => {
    const codes = [undefined, null, 0, "", "NOT_FOUND", "not_found ", ["not_found"], {}, "constructor", "__proto__"];
    const responses = [undefined, null, "ok", [], ...codes.map((message) => ({ status: "error", message }))];
    for (const response of responses) {
        const { browser, page, context, overlays } = loadPage();
        browser.runtime.sendMessage.impl = async () => response;
        await context.handleDownloadClick();
        assertDialog(page, overlays, "native_error");
    }
    for (const code of codes) {
        const { browser, page, overlays } = loadPage();
        browser.runtime.onMessage.emit({ type: "showFailure", code });
        assertDialog(page, overlays, "native_error");
    }
});

test("the page button shows the general error when the message cannot be sent", async () => {
    const fail = () => {
        throw new Error(`Extension context invalidated: ${PAGE_URL}`);
    };
    for (const impl of [fail, async () => fail()]) {
        const { browser, page, console, context, overlays } = loadPage();
        browser.runtime.sendMessage.impl = impl;
        await context.handleDownloadClick();
        assertDialog(page, overlays, "native_error");
        assert.deepEqual(console.calls, []);
    }
});

test("only the install dialog uses the label of the install dialog's close button", () => {
    for (const [code, expected] of [
        ["not_found", "installDialogCloseBtn"],
        ["invalid_url", "failureDialogCloseBtn"],
        ["native_error", "failureDialogCloseBtn"],
        ["unknown", "failureDialogCloseBtn"]
    ]) {
        const { browser, overlays } = loadPage();
        browser.i18n.getMessage.impl = (key) => key;
        browser.runtime.onMessage.emit({ type: "showFailure", code });
        const buttons = overlays()[0].all().filter((element) => element.tagName === "BUTTON");
        assert.deepEqual(buttons.map((button) => button.textContent), [expected], code);
    }
});

test("a new failure replaces the open dialog", () => {
    const { browser, page, overlays } = loadPage();
    browser.runtime.onMessage.emit({ type: "showFailure", code: "not_found" });
    browser.runtime.onMessage.emit({ type: "showFailure", code: "invalid_url" });
    assertDialog(page, overlays, "invalid_url");
});

test("the dialog is modal and described by its title and text", () => {
    for (const code of Object.keys(TEXT)) {
        const loaded = loadPage();
        const { dialog, find } = show(loaded, code);
        assert.equal(dialog.tagName, "DIALOG");
        assert.equal(dialog.open, true);
        const { document } = loaded.page;
        assert.equal(document.getElementById(dialog.getAttribute("aria-labelledby")), find("H2"));
        assert.equal(document.getElementById(dialog.getAttribute("aria-describedby")), find("P"));
        for (const element of dialog.all()) assert.match(element.id, /^(idownergo-.+)?$/);
        assert.equal(find("IMG").alt, "");
        assert.equal(document.activeElement, find("BUTTON"));
    }
});

test("the close button, a click outside and the browser's own close all remove the dialog", () => {
    for (const close of [
        ({ find }) => find("BUTTON").click(),
        ({ dialog }) => dialog.click(),
        // What the browser does for Esc.
        ({ dialog }) => dialog.close()
    ]) {
        const loaded = loadPage();
        const button = focusPageButton(loaded.page);
        close(show(loaded, "native_error"));
        loaded.page.settle();
        assert.equal(loaded.overlays().length, 0);
        assert.equal(loaded.page.document.activeElement, button);
    }
});

test("a click inside the dialog does not close it", () => {
    const loaded = loadPage();
    const { dialog, find } = show(loaded, "not_found");
    for (const element of [find("H2"), find("P"), find("IMG"), find("A"), ...dialog.children]) element.click();
    loaded.page.settle();
    assert.deepEqual(loaded.overlays(), [dialog]);
    assert.equal(dialog.open, true);
});

test("the focus returns to the page after repeated failures", () => {
    const loaded = loadPage();
    const button = focusPageButton(loaded.page);
    for (const code of ["not_found", "invalid_url", "native_error"]) show(loaded, code);
    loaded.page.settle();
    assert.equal(loaded.overlays().length, 1);
    const [dialog] = loaded.overlays();
    assert.equal(dialog.open, true);
    dialog.close();
    loaded.page.settle();
    assert.equal(loaded.page.document.activeElement, button);
});

test("a dialog that the browser does not open is removed and reported as not shown", async () => {
    for (const showModal of [
        () => {
            throw new Error("InvalidStateError");
        },
        () => {}
    ]) {
        const { browser, page, overlays } = loadPage();
        const { createElement } = page.document;
        page.document.createElement = (tag) => Object.assign(createElement(tag), tag === "dialog" ? { showModal } : {});
        const [reply] = browser.runtime.onMessage.emit({ type: "showFailure", code: "native_error" });
        assert.deepEqual({ ...(await reply) }, { shown: false });
        assert.equal(overlays().length, 0);
    }
});

test("keys pressed in the dialog keep their function and do not reach the page", () => {
    const loaded = loadPage();
    const seen = [];
    for (const type of ["keydown", "keypress", "keyup"]) {
        loaded.page.document.addEventListener(type, () => seen.push(`document ${type}`));
        loaded.page.window.addEventListener(type, () => seen.push(`window ${type}`));
    }
    const { dialog, find } = show(loaded, "not_found");
    for (const target of [find("BUTTON"), find("A"), dialog]) {
        for (const type of ["keydown", "keypress", "keyup"]) {
            for (const key of KEYS) assert.equal(target.dispatch(type, { key }).defaultPrevented, false);
        }
    }
    assert.deepEqual(seen, []);
    loaded.page.document.body.dispatch("keydown", { key: "k" });
    assert.deepEqual(seen, ["document keydown", "window keydown"]);
});

test("a click on the text keeps the focus inside the dialog", () => {
    // The browser focuses the nearest focusable ancestor, or the body, whose keys YouTube handles.
    const { find } = show(loadPage(), "not_found");
    for (const tag of ["H2", "P", "IMG"]) {
        let element = find(tag);
        while (element && !element.focusable) element = element.parent;
        assert.notEqual(element, null, tag);
        assert.equal(element.tabIndex, -1, "not a stop for the Tab key");
    }
});

// What a page could do to the dialog. `!important` everywhere is the worst case.
const HOSTILE_PAGE_CSS = `
    * { color: #fff !important; background-color: #fff !important; border-color: #fff !important; }
    button { color: #eee !important; }
    button:focus-visible { outline: none !important; }
    a:hover { color: #000 !important; }
    a:focus-visible { outline-width: 0 !important; }
`;

for (const [name, pageCss] of [["", ""], [" on a page with conflicting styles", HOSTILE_PAGE_CSS]]) {
    test(`the dialog has enough contrast${name}`, () => {
        const loaded = loadPage();
        const { document } = loaded.page;
        const pageStyle = document.head.appendChild(document.createElement("style"));
        pageStyle.textContent = pageCss;
        const { find } = show(loaded, "not_found");
        const sheets = document.documentElement.all().filter((element) => element.tagName === "STYLE");
        const css = sheets.map((element) => element.textContent).join("\n");
        const style = (element, ...states) => computeStyle(css, element, states);
        // The first painted background, starting with the element itself.
        const background = (element, ...states) => {
            const color = style(element, ...states)["background-color"];
            return color && color !== "transparent" ? color : background(element.parent);
        };
        const atLeast = (minimum, a, b, what) => {
            assert.ok(contrast(a, b) >= minimum, `${what}: ${a} on ${b} is ${contrast(a, b).toFixed(2)}:1`);
        };

        for (const tag of ["H2", "P"]) atLeast(4.5, style(find(tag)).color, background(find(tag)), tag);
        for (const tag of ["BUTTON", "A"]) {
            const control = find(tag);
            const around = background(control.parent);
            for (const states of [[], ["hover"], ["focus-visible"], ["hover", "focus-visible"]]) {
                const what = `${tag} ${states}`;
                const own = style(control, ...states);
                const fill = background(control, ...states);
                atLeast(4.5, own.color, fill, `${what} text`);
                // The visible edge is the border, or the fill of a button without one.
                atLeast(3, own["border-color"] && tag === "BUTTON" ? own["border-color"] : fill, around, `${what} edge`);
                if (!states.includes("focus-visible")) continue;
                assert.equal(own["outline-style"], "solid", what);
                assert.ok(parseFloat(own["outline-width"]) >= 2, what);
                // The gap puts the panel on both sides of the ring.
                assert.ok(parseFloat(own["outline-offset"]) >= 1, what);
                atLeast(3, own["outline-color"], around, `${what} ring`);
            }
        }
    });
}

test("the dialog's styles apply to nothing else and disappear with it", () => {
    const loaded = loadPage();
    const { document } = loaded.page;
    const styles = () => document.documentElement.all().filter((element) => element.tagName === "STYLE");
    const { dialog } = show(loaded, "not_found");
    const rules = styles().flatMap((element) => parseCss(element.textContent));
    assert.notEqual(rules.length, 0);
    for (const { selector } of rules) assert.match(`${selector} `, new RegExp(`^#${dialog.id}[ [:]`));
    dialog.close();
    loaded.page.settle();
    assert.deepEqual(styles(), []);
});

test("the content script reports that a page without a body shows no dialog", async () => {
    const { browser, page } = loadPage();
    page.document.body = null;
    const [reply] = browser.runtime.onMessage.emit({ type: "showFailure", code: "native_error" });
    assert.deepEqual({ ...(await reply) }, { shown: false });
});

test("the content script ignores other messages", () => {
    const { browser, overlays } = loadPage();
    for (const message of [undefined, null, "showFailure", {}, { type: "openUrl" }]) {
        assert.deepEqual(browser.runtime.onMessage.emit(message), [undefined]);
    }
    assert.equal(overlays().length, 0);
});
