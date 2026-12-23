"use strict";

/**
 * iDownerGo Firefox Extension (Unofficial Port)
 * Non-official community build ported for Mozilla Firefox.
 */

// Pure standalone SVG icon (resolves missing image display bug)
const DOWNLOAD_SVG_DATA_URL =
    "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyMCIgaGVpZ2h0PSIyMCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSIjRkE4QTAzIj48cGF0aCBkPSJNMTIgMTZsLTUtNWgzVjRoNHY3aDNsLTUgNXptLTcgMmgxNHYySDV2LTJ6Ii8+PC9zdmc+";

const THEME = Object.freeze({
    iconUrl: DOWNLOAD_SVG_DATA_URL,
    dlNormalColor: "#FA8A03",
    dlHoveredColor: "#fa9b26",
    // Darker than the page button: white text needs a contrast of 4.5:1.
    dialogDlNormalColor: "#B45309",
    dialogDlHoveredColor: "#92400E",
    productUrl: "https://download.idownergo.com/idownergo.exe",
    productUrlMac: "https://download.idownergo.com/idownergo.dmg"
});

const currentProduct = IDOWNERGO_CONFIG.productId;

function nsId(suffix) {
    const prefix = IDOWNERGO_CONFIG.idPrefix || currentProduct.toLowerCase();
    return prefix + "-" + suffix;
}

function detectPlatform() {
    if (navigator.userAgentData && navigator.userAgentData.platform) {
        return navigator.userAgentData.platform === "macOS" ? "mac" : "windows";
    }
    const ua = navigator.userAgent.toLowerCase();
    return ua.indexOf("mac os") !== -1 || ua.indexOf("macintosh") !== -1 ? "mac" : "windows";
}

function isAllowedInstallerUrl(urlStr) {
    try {
        const parsed = new URL(urlStr);
        return (
            parsed.protocol === "https:" &&
            IDOWNERGO_CONFIG.allowedDownloadHosts.includes(parsed.hostname.toLowerCase())
        );
    } catch (_) {
        return false;
    }
}

function getMessage(key, fallback) {
    try {
        const msg = browser.i18n.getMessage(key);
        return msg || fallback;
    } catch (_) {
        return fallback;
    }
}

// Resolves to null on success, otherwise to a failure code.
async function launchNativeApp(targetUrl) {
    try {
        const response = await browser.runtime.sendMessage({ type: "openUrl", url: targetUrl });
        if (response && (response.status === "ok" || response.success === true)) return null;
        return response?.message ?? "native_error";
    } catch (_) {
        // The background script cannot be reached, for example after the extension was updated.
        return "native_error";
    }
}

async function handleDownloadClick() {
    const failureCode = await launchNativeApp(window.location.href);
    if (failureCode !== null) showFailureDialog(failureCode);
}

function repositionFloatingBtns() {
    const buttons = document.querySelectorAll('[id$="-itdl-btn"]');
    if (buttons.length <= 1) return;
    const baseBottom = 30;
    const step = 70;
    for (let i = 0; i < buttons.length; i++) {
        buttons[i].style.bottom = baseBottom + i * step + "px";
    }
}

function createDlBtn(customClickHandler) {
    const btnId = nsId("itdl-btn");
    const styleId = nsId("itd_btn_style");

    if (document.getElementById(btnId)) {
        return;
    }

    const cssText = `
    #${btnId} {
        position: fixed;
        bottom: 30px;
        z-index: 99999;
        right: 30px;
        font-size: 20px;
        padding: 4px 18px 4px 4px;
        cursor: pointer;
        background: ${THEME.dlNormalColor};
        color: white;
        border-radius: 25px;
        border: none;
        box-shadow: 0 4px 8px 0 rgba(0, 0, 0, 0.2), 0 6px 20px 0 rgba(0, 0, 0, 0.19);
        display: flex;
        align-items: center;
        gap: 8px;
    }
    #${btnId}:hover { background-color: ${THEME.dlHoveredColor}; }
    #${btnId}:focus { outline: none; }

    #${btnId} .itdl-btn-icon-circle {
        width: 38px;
        height: 38px;
        border-radius: 50%;
        background: #fff;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
    }
    #${btnId} .itdl-btn-icon-circle img {
        width: 22px;
        height: 22px;
        display: block;
    }
    `;

    if (!document.getElementById(styleId) && document.head) {
        const styleEl = document.createElement("style");
        styleEl.id = styleId;
        styleEl.textContent = cssText;
        document.head.appendChild(styleEl);
    }

    if (!document.body) return;

    const label = getMessage("downloadBtnLabel", "Download");

    const btn = document.createElement("button");
    btn.id = btnId;
    btn.type = "button";

    const iconSpan = document.createElement("span");
    iconSpan.className = "itdl-btn-icon-circle";

    const iconImg = document.createElement("img");
    iconImg.src = THEME.iconUrl;
    iconImg.alt = label;
    iconSpan.appendChild(iconImg);

    const labelSpan = document.createElement("span");
    labelSpan.textContent = label;

    btn.appendChild(iconSpan);
    btn.appendChild(labelSpan);
    btn.addEventListener("click", typeof customClickHandler === "function" ? customClickHandler : handleDownloadClick);

    document.body.appendChild(btn);
    repositionFloatingBtns();
}

// Unknown codes get the general error text.
function failureText(code) {
    if (code === "invalid_url") {
        return {
            title: getMessage("invalidUrlTitle", "Page Not Supported"),
            desc: getMessage("invalidUrlDesc", "This page address cannot be sent to the desktop application.")
        };
    }
    if (code === "not_found") {
        return {
            title: getMessage("installDialogTitle", "Desktop App Not Installed"),
            desc: getMessage("installDialogDesc", "Please install the desktop application to start downloading.")
        };
    }
    return {
        title: getMessage("nativeErrorTitle", "No Successful Response from the Desktop App"),
        desc: getMessage(
            "nativeErrorDesc",
            "The desktop application did not respond or reported an error. " +
                "Please make sure it is installed, then try again."
        )
    };
}

function createInstallerLink() {
    const platform = detectPlatform();
    const candidateUrl = platform === "mac" && THEME.productUrlMac ? THEME.productUrlMac : THEME.productUrl;
    if (!isAllowedInstallerUrl(candidateUrl)) return null;

    const downloadLink = document.createElement("a");
    downloadLink.href = candidateUrl;
    downloadLink.target = "_blank";
    downloadLink.rel = "noopener noreferrer";
    downloadLink.textContent = getMessage("installDialogDownloadBtn", "Download Installer");
    downloadLink.className = "itdl-dialog-install";
    return downloadLink;
}

// `!important` and the id keep the page's styles from hiding the text or the focus ring.
// The dialog covers the page and is the shade; the browser's own look of <dialog> is reset.
function failureDialogCss(dialogId) {
    return `
    #${dialogId} {
        position: fixed !important;
        inset: 0 !important;
        width: 100% !important;
        height: 100% !important;
        max-width: none !important;
        max-height: none !important;
        margin: 0 !important;
        padding: 0 !important;
        border: none !important;
        background-color: rgba(0, 0, 0, 0.6) !important;
    }
    #${dialogId}[open] { display: flex !important; }
    #${dialogId}::backdrop { background-color: transparent !important; }

    #${dialogId} .itdl-dialog-panel {
        margin: auto !important;
        padding: 32px 40px !important;
        min-width: 340px !important;
        max-width: 420px !important;
        background-color: #fff !important;
        border-radius: 16px !important;
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.3) !important;
        font-family: "Roboto", "Arial", sans-serif !important;
        text-align: center !important;
        outline: none !important;
    }
    #${dialogId} .itdl-dialog-icon {
        width: 48px !important;
        height: 48px !important;
        margin: 0 auto 16px !important;
        border-radius: 50% !important;
        background-color: #FFF0E0 !important;
        display: flex !important;
        align-items: center !important;
        justify-content: center !important;
    }
    #${dialogId} .itdl-dialog-icon img {
        width: 28px !important;
        height: 28px !important;
        background-color: transparent !important;
    }
    #${dialogId} h2 {
        margin: 0 0 8px !important;
        font-size: 20px !important;
        color: #333 !important;
        background-color: transparent !important;
    }
    #${dialogId} p {
        margin: 0 0 24px !important;
        font-size: 14px !important;
        line-height: 1.5 !important;
        color: #666 !important;
        background-color: transparent !important;
    }
    #${dialogId} .itdl-dialog-actions {
        display: flex !important;
        gap: 12px !important;
        justify-content: center !important;
        background-color: transparent !important;
    }
    #${dialogId} .itdl-dialog-close,
    #${dialogId} .itdl-dialog-install {
        flex: 1 !important;
        padding: 10px 20px !important;
        border-radius: 20px !important;
        font-size: 14px !important;
        text-align: center !important;
        text-decoration: none !important;
        white-space: nowrap !important;
        cursor: pointer !important;
    }
    #${dialogId} .itdl-dialog-close {
        border: 1px solid #767676 !important;
        color: #595959 !important;
        background-color: transparent !important;
    }
    #${dialogId} .itdl-dialog-close:hover {
        border-color: #595959 !important;
        color: #333 !important;
    }
    #${dialogId} .itdl-dialog-install {
        color: #fff !important;
        background-color: ${THEME.dialogDlNormalColor} !important;
    }
    #${dialogId} .itdl-dialog-install:hover { background-color: ${THEME.dialogDlHoveredColor} !important; }
    #${dialogId} .itdl-dialog-close:focus-visible,
    #${dialogId} .itdl-dialog-install:focus-visible {
        outline: 3px solid #333 !important;
        outline-offset: 2px !important;
    }
    `;
}

// Returns whether the dialog is shown. An open dialog is replaced so that the latest reason is visible.
function showFailureDialog(code) {
    if (!document.body) return false;
    const dialogId = nsId("itdl-install-overlay");
    const previous = document.getElementById(dialogId);
    // Closing gives the focus back to the page first, so that the new dialog returns it to the same place.
    if (previous?.open) previous.close();
    previous?.remove();

    const { title, desc } = failureText(code);
    const installerLink = code === "not_found" ? createInstallerLink() : null;

    const dialog = document.createElement("dialog");
    dialog.id = dialogId;

    const styleEl = document.createElement("style");
    styleEl.textContent = failureDialogCss(dialogId);

    const panel = document.createElement("div");
    panel.className = "itdl-dialog-panel";
    // Takes the focus after a click on the text. It would go to the page's body otherwise, and so would the keys.
    panel.tabIndex = -1;

    const iconBox = document.createElement("div");
    iconBox.className = "itdl-dialog-icon";
    const iconImg = document.createElement("img");
    iconImg.src = THEME.iconUrl;
    iconImg.alt = "";
    iconBox.appendChild(iconImg);

    const titleEl = document.createElement("h2");
    titleEl.id = nsId("itdl-dialog-title");
    titleEl.textContent = title;
    dialog.setAttribute("aria-labelledby", titleEl.id);

    const descEl = document.createElement("p");
    descEl.id = nsId("itdl-dialog-desc");
    descEl.textContent = desc;
    dialog.setAttribute("aria-describedby", descEl.id);

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "itdl-dialog-close";
    closeBtn.autofocus = true;
    closeBtn.textContent = getMessage(
        code === "not_found" ? "installDialogCloseBtn" : "failureDialogCloseBtn",
        "Close"
    );
    closeBtn.addEventListener("click", () => dialog.close());

    const actionsRow = document.createElement("div");
    actionsRow.className = "itdl-dialog-actions";
    actionsRow.appendChild(closeBtn);
    if (installerLink) actionsRow.appendChild(installerLink);

    panel.appendChild(iconBox);
    panel.appendChild(titleEl);
    panel.appendChild(descEl);
    panel.appendChild(actionsRow);

    dialog.appendChild(styleEl);
    dialog.appendChild(panel);
    dialog.addEventListener("click", (event) => {
        if (event.target === dialog) dialog.close();
    });
    // Also fired when the browser closes the dialog, for example with Esc.
    dialog.addEventListener("close", () => dialog.remove());
    // Keeps the page's shortcuts from running. Listeners of the page in the capture phase still see the keys.
    for (const type of ["keydown", "keypress", "keyup"]) {
        dialog.addEventListener(type, (event) => event.stopPropagation());
    }

    document.body.appendChild(dialog);
    try {
        dialog.showModal();
    } catch (_) {
        // Handled below: the dialog is not open.
    }
    if (!dialog.open) dialog.remove();
    return dialog.open;
}

browser.runtime.onMessage.addListener((message) => {
    // The background script uses the toolbar badge unless this reply confirms the dialog.
    if (message && message.type === "showFailure") {
        return Promise.resolve({ shown: showFailureDialog(message.code) });
    }
});
