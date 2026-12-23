import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const LOCALES_DIR = new URL("../idownergo/download-extension/_locales/", import.meta.url);
const LOCALES = [
    "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "nl", "pt_BR", "ru", "tr", "vi", "zh_CN", "zh_TW"
];
const FAILURE_KEYS = ["invalidUrlTitle", "invalidUrlDesc", "nativeErrorTitle", "nativeErrorDesc", "failureDialogCloseBtn"];
const BUTTON_KEYS = ["downloadBtnLabel", "watchBtnTitle"];

const readLocale = (locale) => JSON.parse(readFileSync(new URL(`${locale}/messages.json`, LOCALES_DIR), "utf8"));

test("the extension has exactly the 16 supported locales", () => {
    assert.deepEqual(readdirSync(LOCALES_DIR).sort(), [...LOCALES].sort());
});

test("en contains the failure and button messages", () => {
    const en = readLocale("en");
    for (const key of [...FAILURE_KEYS, ...BUTTON_KEYS]) assert.ok(en[key], key);
});

for (const locale of LOCALES) {
    test(`${locale} has the same keys as en and no empty message`, () => {
        const en = readLocale("en");
        const messages = readLocale(locale);
        assert.deepEqual(Object.keys(messages).sort(), Object.keys(en).sort());
        for (const [key, { message }] of Object.entries(messages)) {
            assert.equal(typeof message, "string", key);
            assert.notEqual(message.trim(), "", key);
        }
    });

    test(`${locale} has its own translation of the failure messages`, () => {
        const en = readLocale("en");
        const messages = readLocale(locale);
        for (const key of FAILURE_KEYS) {
            assert.ok(messages[key], key);
            if (locale !== "en") assert.notEqual(messages[key].message, en[key].message, key);
        }
    });

    test(`${locale} has its own translation of the button messages`, () => {
        const en = readLocale("en");
        const messages = readLocale(locale);
        for (const key of BUTTON_KEYS) {
            assert.ok(messages[key], key);
            if (locale !== "en") assert.notEqual(messages[key].message, en[key].message, key);
        }
        assert.match(messages.watchBtnTitle.message, /iDownerGo/);
    });
}
