import assert from "node:assert/strict";
import { test } from "node:test";

import { createFakePage } from "./helpers/fake-dom.mjs";
import { createFakeBrowser, loadScripts } from "./helpers/load-extension.mjs";

const HOME = "https://www.youtube.com/";
const WATCH = "https://www.youtube.com/watch?v=abc123";
const WATCH_BTN = "itdl-watch-btn";
const FLOAT_BTN = "itdl-btn";
const SCRIPTS = ["config.js", "common.js", "youtube.js"];

function element(page, tagName, id = "", children = []) {
    const node = page.document.createElement(tagName);
    node.id = id;
    for (const child of children) node.appendChild(child);
    return node;
}

// The chain below is the part of a watch page that leads to the button row.
function createRow(page) {
    return element(page, "div", "top-level-buttons-computed", [
        element(page, "like-button", "like"),
        element(page, "div", "share")
    ]);
}
const createContainer = (page, row = createRow(page)) => element(page, "ytd-menu-renderer", "", [row]);
const createMenu = (page) => element(page, "div", "menu", [createContainer(page)]);
const createMetadata = (page) => element(page, "div", "above-the-fold", [createMenu(page)]);
const createApp = (page) => element(page, "ytd-app", "", [createMetadata(page)]);

function open(href, { withApp = false, getMessage } = {}) {
    const page = createFakePage(href);
    const browser = createFakeBrowser();
    if (getMessage) browser.i18n.getMessage.impl = getMessage;
    const app = withApp ? page.document.body.appendChild(createApp(page)) : null;
    loadScripts(SCRIPTS, { browser, page });
    page.settle();
    return { page, browser, app };
}

const row = (page) => page.document.querySelector("#above-the-fold #top-level-buttons-computed");
const byId = (page, suffix) => page.document.body.all().filter((node) => node.id.endsWith(suffix));
const watchButtons = (page) => byId(page, WATCH_BTN);
const floatButtons = (page) => page.document.body.all().filter((node) => node.id.endsWith(`-${FLOAT_BTN}`));
const addApp = (page) => page.document.body.appendChild(createApp(page));

function assertPlaced(page) {
    const buttons = watchButtons(page);
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].parentNode, row(page).parentNode);
    assert.equal(buttons[0].nextElementSibling, row(page));
    assert.deepEqual(row(page).children.map((child) => child.id), ["like", "share"]);
    assert.equal(floatButtons(page).length, 0);
}

function assertIdle(page) {
    assert.equal(page.activeObservers().length, 0);
    assert.equal(page.timerCount(), 0);
}

// One observer that never watches the whole body once the row is there.
function assertNarrow(page) {
    assert.equal(page.activeObservers().length, 1);
    assert.ok([...page.activeObservers()[0].targets.values()].every((options) => !options.subtree));
    assert.equal(page.timerCount(), 0);
    assert.equal(page.maxActiveObservers(), 1);
}

test("the button is placed before the row, outside of it", () => {
    const { page } = open(WATCH, { withApp: true });
    assertPlaced(page);
    assertNarrow(page);
    assert.deepEqual(row(page).parentNode.style, {});
    assert.deepEqual(row(page).style, {});
});

test("the button cannot be squeezed by a flex parent", () => {
    const { page } = open(WATCH, { withApp: true });
    const css = page.document.head.children.map((child) => child.textContent).join("");
    assert.match(css, /flex-shrink:\s*0 !important/);
});

test("the button is centred like the buttons in the row", () => {
    const { page } = open(WATCH, { withApp: true });
    const css = page.document.head.children.map((child) => child.textContent).join("");
    assert.match(css, /align-self:\s*center !important/);
});

test("the button appears when the row is added later", () => {
    const { page } = open(WATCH);
    assert.equal(watchButtons(page).length, 0);
    assert.equal(page.activeObservers().length, 1);
    assert.deepEqual([...page.activeObservers()[0].targets.keys()], [page.document.body]);
    addApp(page);
    page.settle();
    assertPlaced(page);
    assertNarrow(page);
});

test("continuous changes do not postpone the button", () => {
    const { page } = open(WATCH);
    addApp(page);
    for (let i = 0; i < 4; i++) {
        page.advance(100);
        page.document.body.appendChild(element(page, "div"));
    }
    assert.equal(watchButtons(page).length, 1);
});

for (const event of ["yt-navigate-finish", "popstate"]) {
    test(`${event} starts and stops the watching`, () => {
        const { page } = open(HOME);
        assertIdle(page);
        page.navigate(WATCH);
        page.emit(event);
        assert.equal(page.activeObservers().length, 1);
        addApp(page);
        page.settle();
        assertPlaced(page);

        page.navigate(HOME);
        page.emit(event);
        assert.equal(watchButtons(page).length, 0);
        assertIdle(page);
    });
}

test("leaving /watch clears a pending timer", () => {
    const { page } = open(WATCH);
    page.document.body.appendChild(element(page, "div"));
    page.advance(0);
    assert.equal(page.timerCount(), 1);
    page.navigate(HOME);
    page.emit("yt-navigate-finish");
    assertIdle(page);
});

test("a delayed run after leaving /watch without an event adds nothing and stops", () => {
    const { page } = open(WATCH);
    addApp(page);
    page.advance(0);
    page.navigate(HOME);
    page.settle();
    assert.equal(watchButtons(page).length, 0);
    assertIdle(page);
});

test("repeated events keep one button and one observer", () => {
    const { page } = open(WATCH, { withApp: true });
    for (const url of [WATCH, "/watch?v=other", WATCH]) {
        page.navigate(url);
        page.emit("popstate");
        page.emit("yt-navigate-finish");
        page.settle();
        assertPlaced(page);
        assertNarrow(page);
    }
});

test("a removed button comes back", () => {
    const { page } = open(WATCH, { withApp: true });
    for (let i = 0; i < 3; i++) {
        watchButtons(page)[0].remove();
        page.settle();
        assertPlaced(page);
        assertNarrow(page);
    }
});

test("updated row content keeps the one button", () => {
    const { page } = open(WATCH, { withApp: true });
    const [button] = watchButtons(page);
    for (const child of [...row(page).children]) child.remove();
    row(page).appendChild(element(page, "like-button", "like"));
    row(page).appendChild(element(page, "div", "share"));
    page.settle();
    assertPlaced(page);
    assert.equal(watchButtons(page)[0], button);
});

test("a row re-added before the button gets the button in front of it again", () => {
    const { page } = open(WATCH, { withApp: true });
    const container = row(page).parentNode;
    row(page).remove();
    container.insertBefore(createRow(page), container.firstChild);
    page.settle();
    assertPlaced(page);
});

test("an element inserted between the button and the row is left alone", () => {
    const { page } = open(WATCH, { withApp: true });
    const target = row(page);
    target.parentNode.insertBefore(element(page, "div", "other"), target);
    page.settle();
    assert.equal(watchButtons(page).length, 1);
    assert.equal(watchButtons(page)[0].nextElementSibling.id, "other");
});

const REPLACEMENTS = {
    "the row": [(page) => row(page), createRow],
    "the container": [(page) => row(page).parentNode, createContainer],
    "the parent of the container": [(page) => row(page).parentNode.parentNode, createMenu],
    "#above-the-fold": [(page) => page.document.querySelector("#above-the-fold"), createMetadata],
    "a distant ancestor": [(page) => page.document.body.firstChild, createApp]
};

for (const [name, [find, create]] of Object.entries(REPLACEMENTS)) {
    test(`replacing ${name} keeps one button`, () => {
        const { page } = open(WATCH, { withApp: true });
        // Twice: the watching must have moved to the new nodes.
        for (let i = 0; i < 2; i++) {
            find(page).replaceWith(create(page));
            page.settle();
            assertPlaced(page);
            assertNarrow(page);
        }
    });

    test(`removing ${name} and adding it later brings the button back`, () => {
        const { page } = open(WATCH, { withApp: true });
        const old = find(page);
        const parent = old.parentNode;
        old.remove();
        page.settle();
        assert.equal(page.activeObservers().length, 1);
        parent.appendChild(create(page));
        page.settle();
        assertPlaced(page);
        assertNarrow(page);
    });
}

test("nodes of the previous video that are replaced after the event get a button", () => {
    const { page } = open(WATCH, { withApp: true });
    page.navigate("/watch?v=next");
    page.emit("yt-navigate-finish");
    assertPlaced(page);
    page.document.body.firstChild.replaceWith(createApp(page));
    page.settle();
    assertPlaced(page);
});

test("Shorts has the floating button and no observer", () => {
    const { page } = open(WATCH, { withApp: true });
    page.navigate("/shorts/xyz");
    page.emit("yt-navigate-finish");
    page.emit("popstate");
    page.settle();
    assert.equal(watchButtons(page).length, 0);
    assert.equal(floatButtons(page).length, 1);
    assertIdle(page);

    page.navigate(WATCH);
    page.emit("yt-navigate-finish");
    page.settle();
    assertPlaced(page);
});

test("only the path decides what is a Shorts page", () => {
    for (const url of ["/results?search_query=/shorts/", "/?next=/shorts/a", "/@name/shorts/", "/#/shorts/a"]) {
        const { page } = open(new URL(url, HOME).href);
        assert.equal(floatButtons(page).length, 0, url);
        assertIdle(page);
    }
});

test("a click sends the address at the time of the click", async () => {
    const { page, browser } = open(WATCH, { withApp: true });
    page.navigate("/watch?v=abc123&t=42");
    watchButtons(page)[0].click();
    assert.equal(browser.runtime.sendMessage.calls[0][0].url, "https://www.youtube.com/watch?v=abc123&t=42");
});

// [title, aria-label] of the watch button, [label, icon alt] of the floating button.
function buttonTexts(getMessage) {
    const [watch] = watchButtons(open(WATCH, { withApp: true, getMessage }).page);
    const [float] = floatButtons(open("https://www.youtube.com/shorts/xyz", { getMessage }).page);
    const [icon, label] = float.children;
    return {
        watch: [watch.getAttribute("title"), watch.getAttribute("aria-label")],
        float: [label.textContent, icon.children[0].alt]
    };
}

test("the button texts come from the locale files", () => {
    assert.deepEqual(buttonTexts((key) => `[${key}]`), {
        watch: ["[watchBtnTitle]", "[watchBtnTitle]"],
        float: ["[downloadBtnLabel]", "[downloadBtnLabel]"]
    });
});

test("the button texts fall back to English", () => {
    const fail = () => {
        throw new Error("no i18n");
    };
    for (const getMessage of [() => "", fail]) {
        assert.deepEqual(buttonTexts(getMessage), {
            watch: ["Download with iDownerGo", "Download with iDownerGo"],
            float: ["Download", "Download"]
        });
    }
});

test("the icon of the watch button is built with the SVG namespace", () => {
    const { page } = open(WATCH, { withApp: true });
    const [button] = watchButtons(page);
    const nodes = button.all().slice(1);
    assert.deepEqual(nodes.map((node) => node.tagName), ["SVG", "PATH"]);
    for (const node of nodes) assert.equal(node.namespaceURI, "http://www.w3.org/2000/svg");
    const [svg, path] = nodes;
    assert.equal(svg.getAttribute("viewBox"), "0 0 24 24");
    assert.equal(svg.getAttribute("focusable"), "false");
    assert.equal(svg.getAttribute("aria-hidden"), "true");
    assert.equal(path.getAttribute("d"), "M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z");
});
