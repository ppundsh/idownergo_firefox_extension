import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const manifest = JSON.parse(
    readFileSync(new URL("../idownergo/download-extension/manifest.json", import.meta.url), "utf8")
);

test("the icon is placed in the toolbar, where its badge is visible", () => {
    assert.equal(manifest.action.default_area, "navbar");
});

test("the extension requests only the approved permissions", () => {
    assert.deepEqual(manifest.permissions, ["nativeMessaging", "activeTab"]);
    for (const key of ["optional_permissions", "host_permissions", "optional_host_permissions"]) {
        assert.equal(manifest[key], undefined, key);
    }
});
