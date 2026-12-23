// Loads the extension's classic scripts into a node:vm context with a fake `browser` object.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const EXTENSION_DIR = new URL("../../idownergo/download-extension/", import.meta.url);
const EN_MESSAGES = JSON.parse(readFileSync(new URL("_locales/en/messages.json", EXTENSION_DIR), "utf8"));

// A recording function: `.calls` holds the argument lists, `.impl` decides what a call returns
// (assign an async function to set a response, or make it throw).
function fakeFunction(impl = async () => undefined) {
    const fn = (...args) => {
        fn.calls.push(args);
        return fn.impl(...args);
    };
    fn.calls = [];
    fn.impl = impl;
    return fn;
}

// A WebExtension event: `.emit(...)` calls every listener and returns their return values.
function fakeEvent() {
    const listeners = [];
    return {
        addListener: (listener) => listeners.push(listener),
        emit: (...args) => listeners.map((listener) => listener(...args))
    };
}

export function createFakeBrowser() {
    return {
        runtime: {
            id: "extension@test",
            sendMessage: fakeFunction(),
            sendNativeMessage: fakeFunction(),
            onMessage: fakeEvent()
        },
        i18n: { getMessage: fakeFunction((key) => EN_MESSAGES[key]?.message ?? "") },
        action: { onClicked: fakeEvent(), setBadgeText: fakeFunction(), setTitle: fakeFunction() },
        tabs: { get: fakeFunction(), sendMessage: fakeFunction() }
    };
}

// Records every console call in `.calls`, whichever method is used.
export function createFakeConsole() {
    const calls = [];
    return new Proxy({ calls }, {
        get: (target, method) => (method === "calls" ? calls : (...args) => void calls.push([method, ...args]))
    });
}

// `files` are relative to the extension directory and share one global scope, as in Firefox.
// Objects created by the scripts belong to the vm realm: copy them before deepStrictEqual.
// Console output is discarded unless `console` is given. `page` adds the globals of a web page,
// and its timers replace the real ones.
export function loadScripts(files, { browser, console = createFakeConsole(), page = {} }) {
    const context = vm.createContext({
        setTimeout,
        clearTimeout,
        ...page,
        browser,
        console,
        URL,
        URLSearchParams,
        TextEncoder,
        btoa
    });
    for (const file of files) {
        const source = readFileSync(new URL(file, EXTENSION_DIR), "utf8");
        vm.runInContext(source, context, { filename: file, timeout: 1000 });
    }
    return context;
}
