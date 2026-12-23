"use strict";

/**
 * iDownerGo Firefox Extension (Unofficial Port)
 * Specifically handles download button injection on YouTube watch and shorts pages.
 */

function injectWatchBtnStyle() {
    const styleId = nsId("itd_watch_btn_style");
    const btnId = nsId("itdl-watch-btn");
    if (document.getElementById(styleId) || !document.head) return;

    const cssText = `
        /* YouTube Native Action Button Style (Icon-only circle button) */
        #${btnId} {
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            width: 36px !important;
            height: 36px !important;
            min-width: 36px !important;
            flex-shrink: 0 !important;
            align-self: center !important;
            padding: 0 !important;
            margin: 0 6px 0 0 !important;
            cursor: pointer !important;
            border: none !important;
            border-radius: 18px !important;
            box-sizing: border-box !important;
            vertical-align: middle !important;
            user-select: none !important;
            text-decoration: none !important;
            box-shadow: none !important;
            outline: none !important;
            background-color: var(--yt-spec-badge-chip-background, rgba(255, 255, 255, 0.1)) !important;
            color: var(--yt-spec-text-primary, #f1f1f1) !important;
            transition: background-color 0.2s cubic-bezier(0.05, 0, 0, 1) !important;
        }
        #${btnId}:hover {
            background-color: var(--yt-spec-button-chip-background-hover, rgba(255, 255, 255, 0.2)) !important;
        }
        #${btnId}:active {
            background-color: rgba(255, 255, 255, 0.25) !important;
        }
        #${btnId} svg {
            width: 20px !important;
            height: 20px !important;
            fill: currentColor !important;
            display: block !important;
            pointer-events: none !important;
        }
    `;

    const styleEl = document.createElement("style");
    styleEl.id = styleId;
    styleEl.textContent = cssText;
    document.head.appendChild(styleEl);
}

function createDownloadIcon() {
    const SVG_NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("focusable", "false");
    svg.setAttribute("aria-hidden", "true");

    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", "M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z");
    svg.appendChild(path);
    return svg;
}

function createWatchBtn() {
    const btn = document.createElement("button");
    btn.id = nsId("itdl-watch-btn");
    btn.type = "button";
    const title = getMessage("watchBtnTitle", "Download with iDownerGo");
    btn.setAttribute("title", title);
    btn.setAttribute("aria-label", title);
    btn.appendChild(createDownloadIcon());

    btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleDownloadClick();
    });

    return btn;
}

const ROW_SELECTOR = "#above-the-fold #top-level-buttons-computed";
const SYNC_DELAY_MS = 300;

// The only observer. It is connected on /watch only.
const pageObserver = new MutationObserver(scheduleSync);
let syncTimer = null;

// A pending run is not postponed, so a page that keeps changing cannot delay it forever.
function scheduleSync() {
    if (syncTimer === null) syncTimer = setTimeout(syncPage, SYNC_DELAY_MS);
}

function removeById(id) {
    document.getElementById(id)?.remove();
}

// The button is a sibling in front of the row: the row's children stay as YouTube made them.
function placeWatchBtn(row) {
    const existing = document.getElementById(nsId("itdl-watch-btn"));
    // Anything that sits between the button and the row is left there, to avoid a fight over the place.
    for (let node = existing?.nextElementSibling; node; node = node.nextElementSibling) {
        if (node === row) return;
    }
    injectWatchBtnStyle();
    row.parentNode.insertBefore(existing ?? createWatchBtn(), row);
}

function syncWatchPage() {
    removeById(nsId("itdl-btn"));
    // Disconnected first, so that our own changes are not reported back.
    pageObserver.disconnect();

    const row = document.querySelector(ROW_SELECTOR);
    if (!row) {
        pageObserver.observe(document.body, { childList: true, subtree: true });
        return;
    }
    placeWatchBtn(row);

    // Watched: the children of the row's container and of every ancestor of that container. An observer
    // does not report the removal of its own target, but replacing the row, the container or any
    // ancestor changes the child list of a node in this chain. Changes deeper in the page are ignored.
    for (let node = row.parentNode; node && node !== document; node = node.parentNode) {
        pageObserver.observe(node, { childList: true });
    }
}

// Brings the page to the state that belongs to the current address. Safe to run at any time.
function syncPage() {
    clearTimeout(syncTimer);
    syncTimer = null;

    const { pathname } = window.location;
    if (pathname === "/watch") {
        syncWatchPage();
        return;
    }

    pageObserver.disconnect();
    removeById(nsId("itdl-watch-btn"));
    if (pathname.startsWith("/shorts/")) {
        createDlBtn();
    } else {
        removeById(nsId("itdl-btn"));
    }
}

syncPage();

// YouTube changes pages without loading a new document. Its own event is caught in the capture phase,
// which works whether it is dispatched on the window or anywhere inside the page.
window.addEventListener("yt-navigate-finish", syncPage, true);
window.addEventListener("popstate", syncPage);
