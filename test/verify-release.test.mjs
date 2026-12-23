import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { deflateRawSync } from "node:zlib";

import { ROOT, findExecutable } from "../scripts/check.mjs";
import { LIMITS, main, parseTag, readZip, verifyRelease } from "../scripts/verify-release.mjs";
import { makeZip } from "./helpers/make-zip.mjs";

const ID = "idownergo-unofficial@community-bridge";
const RELEASES = "https://github.com/ppundsh/idownergo_firefox_extension/releases/download";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x0a, 1]);

const link = (version) => `${RELEASES}/v${version}/idownergo-firefox.xpi`;

function manifest({ version = "1.2.0", id = ID, updateUrl, ...rest } = {}) {
    return {
        manifest_version: 3,
        version,
        browser_specific_settings: {
            gecko: {
                id,
                update_url:
                    updateUrl ??
                    "https://raw.githubusercontent.com/ppundsh/idownergo_firefox_extension/main/updates.json"
            }
        },
        ...rest
    };
}

function updatesFor(versions, id = ID) {
    const updates = versions.map((version) => ({ version, update_link: link(version) }));
    return { addons: { [id]: { updates } } };
}

const SOURCE = {
    "manifest.json": JSON.stringify(manifest(), null, 4) + "\n",
    "background.js": "one();\ntwo();\n",
    "_locales/en/messages.json": '{\n  "a": 1\n}\n',
    "logo_16.png": PNG
};
const SIGNATURE = {
    "META-INF/cose.manifest": "cose manifest",
    "META-INF/cose.sig": "cose signature",
    "META-INF/manifest.mf": "mf",
    "META-INF/mozilla.sf": "sf",
    "META-INF/mozilla.rsa": "signature"
};

const zipOf = (files) => makeZip(Object.entries(files).map(([name, data]) => ({ name, data })));

// A release in which everything matches, with the given parts replaced.
function release({ source = {}, packed = {}, signature = SIGNATURE, xpi, updates = updatesFor(["1.2.0"]) } = {}) {
    const sourceFiles = { ...SOURCE, ...source };
    const packedFiles = { ...sourceFiles, "manifest.json": JSON.stringify(manifest(), null, 2), ...packed, ...signature };
    for (const files of [sourceFiles, packedFiles]) {
        for (const name of Object.keys(files)) if (files[name] === null) delete files[name];
    }
    return {
        source: new Map(Object.entries(sourceFiles).map(([name, data]) => [name, Buffer.from(data)])),
        xpi: xpi === undefined ? zipOf(packedFiles) : xpi,
        updates: updates === null ? null : Buffer.from(typeof updates === "string" ? updates : JSON.stringify(updates))
    };
}

function assertProblem(options, pattern, tag = "v1.2.0") {
    const problems = verifyRelease(tag, release(options));
    assert.ok(problems.some((problem) => pattern.test(problem)), `${pattern} not in ${JSON.stringify(problems)}`);
}

describe("tag", () => {
    test("vX.Y.Z gives the version", () => {
        assert.equal(parseTag("v0.0.0"), "0.0.0");
        assert.equal(parseTag("v1.20.300"), "1.20.300");
    });

    test("anything else is rejected", () => {
        const tags = [
            undefined, "", "v", "1.2.3", "V1.2.3", "v1.2", "v1.2.3.4", "v01.2.3", "v1.02.3", "v1.2.03",
            "v1.2.3-rc", "v1.2.3-rc.1", "v1.2.3+build", "v1.2.3\n", " v1.2.3", "v-1.2.3", "v1.2.x",
            "v1.2.1234567890", "v1.2.３", "v1.2.3/../x"
        ];
        for (const tag of tags) {
            assert.throws(() => parseTag(tag), /tag must be vX\.Y\.Z/, String(tag));
            assert.ok(verifyRelease(tag, release()).length > 0, String(tag));
        }
    });
});

describe("versions", () => {
    test("a matching release has no problems", () => {
        assert.deepEqual(verifyRelease("v1.2.0", release()), []);
    });

    test("a tag that differs from everything else fails", () => {
        assertProblem({}, /source manifest\.json version/, "v1.2.1");
        assertProblem({}, /xpi manifest\.json version/, "v1.2.1");
        assertProblem({}, /latest version in updates\.json/, "v1.2.1");
    });

    test("each single different version fails", () => {
        assertProblem({ source: { "manifest.json": JSON.stringify(manifest({ version: "1.1.0" })) } }, /source manifest\.json version/);
        assertProblem({ packed: { "manifest.json": JSON.stringify(manifest({ version: "1.1.0" })) } }, /xpi manifest\.json version/);
        assertProblem({ updates: updatesFor(["1.1.0"]) }, /latest version in updates\.json/);
    });

    test("the latest update is found by version, not by position", () => {
        for (const versions of [["1.2.0", "1.1.9"], ["1.1.9", "1.2.0"], ["0.9.99", "1.2.0", "1.0.10"]]) {
            assert.deepEqual(verifyRelease("v1.2.0", release({ updates: updatesFor(versions) })), []);
        }
        assertProblem({ updates: updatesFor(["1.2.0", "1.10.0"]) }, /latest version in updates\.json/);
        assertProblem({ updates: updatesFor(["1.10.0", "1.2.0"]) }, /latest version in updates\.json/);
    });
});

describe("updates.json", () => {
    test("the add-on id must be the one in the manifest", () => {
        assertProblem({ updates: updatesFor(["1.2.0"], "other@example") }, /add-on id/);
        const both = updatesFor(["1.2.0"]);
        both.addons["other@example"] = { updates: [] };
        assertProblem({ updates: both }, /add-on id/);
        const noId = manifest();
        delete noId.browser_specific_settings.gecko.id;
        assertProblem({ source: { "manifest.json": JSON.stringify(noId) } }, /gecko id/);
    });

    test("update_link must be the xpi of this tag in this repository", () => {
        const bad = [
            undefined,
            link("1.1.0"),
            link("1.2.0").replace("https:", "http:"),
            link("1.2.0").replace("ppundsh", "someone"),
            `${link("1.2.0")}?x`,
            `${link("1.2.0")} `,
            [link("1.2.0")]
        ];
        for (const update_link of bad) {
            const updates = { addons: { [ID]: { updates: [{ version: "1.2.0", update_link }] } } };
            assertProblem({ updates }, /update_link/);
        }
    });

    test("the latest update may only have version and update_link", () => {
        const updates = updatesFor(["1.1.0", "1.2.0"]);
        const [older, latest] = updates.addons[ID].updates;
        older.update_hash = "sha256:0";
        assert.deepEqual(verifyRelease("v1.2.0", release({ updates })), []);
        for (const key of ["update_hash", "browser_specific_settings", "Version"]) {
            latest[key] = "x";
            assertProblem({ updates }, /only have version and update_link/);
            delete latest[key];
        }
    });

    test("an unexpected structure fails", () => {
        const entries = (updates) => ({ addons: { [ID]: { updates } } });
        const bad = [
            null, "", "{", "null", "[]", "{}", { addons: null }, { addons: [] }, { addons: { [ID]: null } },
            entries({}), entries([]), entries([null]), entries([{}]), entries([{ version: 1.2 }]),
            entries([{ version: "1.2" }]), entries([{ version: "1.2.0-rc" }]),
            updatesFor(["1.2.0", "1.2.0"])
        ];
        for (const updates of bad) assertProblem({ updates }, /updates\.json/);
    });

    test("update_url must point to updates.json in the repository root", () => {
        const updateUrl = "https://raw.githubusercontent.com/ppundsh/idownergo_firefox_extension/main/release/updates.json";
        const changed = JSON.stringify(manifest({ updateUrl }));
        assertProblem({ source: { "manifest.json": changed }, packed: { "manifest.json": changed } }, /update_url/);
    });
});

describe("xpi content", () => {
    test("a missing or damaged xpi fails", () => {
        assertProblem({ xpi: null }, /xpi is missing/);
        assertProblem({ xpi: Buffer.from("not a zip") }, /not a valid xpi/);
    });

    test("each missing or empty signature file fails", () => {
        for (const name of Object.keys(SIGNATURE)) {
            const expected = [`xpi signature file is missing or empty: "${name}"`];
            const { [name]: removed, ...others } = SIGNATURE;
            assert.deepEqual(verifyRelease("v1.2.0", release({ signature: others })), expected);
            assert.deepEqual(verifyRelease("v1.2.0", release({ signature: { ...SIGNATURE, [name]: "" } })), expected);
        }
    });

    test("any other file in META-INF fails, even when the source has it", () => {
        for (const name of ["META-INF/extra.js", "META-INF/sub/mozilla.rsa", "META-INF/Mozilla.rsa", "meta-inf/mozilla.rsa"]) {
            const expected = [`xpi has an unexpected signature file: "${name}"`];
            assert.deepEqual(verifyRelease("v1.2.0", release({ signature: { ...SIGNATURE, [name]: "x" } })), expected);
            assertProblem({ source: { [name]: "x" } }, /unexpected signature file/);
        }
    });

    test("missing and additional files fail", () => {
        assertProblem({ packed: { "background.js": null } }, /missing from the xpi: "background\.js"/);
        assertProblem({ packed: { "logo_16.png": null } }, /missing from the xpi: "logo_16\.png"/);
        assertProblem({ packed: { "extra.js": "x" } }, /not in the source: "extra\.js"/);
        assertProblem({ packed: { "Background.js": "x" } }, /not in the source: "Background\.js"/);
        assertProblem({ packed: { "META-INF-2/x": "x" } }, /not in the source/);
    });

    test("a missing or invalid manifest fails", () => {
        assertProblem({ source: { "manifest.json": null }, packed: { "manifest.json": null } }, /manifest\.json/);
        for (const text of ["", "{", "null", "[]", "1"]) {
            assertProblem({ packed: { "manifest.json": text } }, /xpi manifest\.json/);
            assertProblem({ source: { "manifest.json": text } }, /source manifest\.json/);
        }
    });

    test("the manifest may be formatted differently but not differ in content", () => {
        const reordered = Object.fromEntries(Object.entries(manifest()).reverse());
        assert.deepEqual(verifyRelease("v1.2.0", release({ packed: { "manifest.json": JSON.stringify(reordered) } })), []);
        for (const extra of [{ permissions: ["tabs"] }, { manifest_version: "3" }]) {
            const changed = JSON.stringify({ ...manifest(), ...extra });
            assertProblem({ packed: { "manifest.json": changed } }, /differs from the source: "manifest\.json"/);
        }
    });

    test("text that git checked out with CRLF is the same content", () => {
        const packed = { "background.js": "one();\r\ntwo();\r\n" };
        assert.deepEqual(verifyRelease("v1.2.0", release({ packed })), []);
    });

    test("any other difference in text fails", () => {
        const changes = [
            "one();\ntwo(); \n", "one();\ntwo();", "one();\r\ntwo();\n", "one();\rtwo();\r", "one();\r\r\ntwo();\r\r\n",
            "one();\n\ntwo();\n", "\ufeffone();\ntwo();\n", ""
        ];
        for (const text of changes) {
            assertProblem({ packed: { "background.js": text } }, /differs from the source: "background\.js"/);
        }
    });

    test("a source file that contains CR must be packed unchanged", () => {
        const source = { "a.txt": "one\r\ntwo\n" };
        assert.deepEqual(verifyRelease("v1.2.0", release({ source })), []);
        for (const text of ["one\r\r\ntwo\r\n", "one\r\ntwo\r\n", "one\ntwo\n"]) {
            assertProblem({ source, packed: { "a.txt": text } }, /differs from the source: "a\.txt"/);
        }
    });

    test("line endings are not converted in binary files", () => {
        const converted = Buffer.from(PNG.toString("latin1").replace(/\r?\n/g, "\r\n"), "latin1");
        assert.notDeepEqual(converted, PNG);
        assertProblem({ packed: { "logo_16.png": converted } }, /differs from the source: "logo_16\.png"/);
        const lf = Buffer.from([0, 1, 0x0a, 2]);
        const crlf = Buffer.from([0, 1, 0x0d, 0x0a, 2]);
        assertProblem({ source: { "a.bin": lf }, packed: { "a.bin": crlf } }, /differs from the source: "a\.bin"/);
    });
});

describe("zip reader", () => {
    const one = (entry, options) => makeZip([{ name: "a.txt", data: "hello hello hello", ...entry }], options);
    const rejects = (bytes, pattern) => assert.throws(() => readZip(bytes), pattern);

    test("deflated and stored files are read, with and without a data descriptor", () => {
        const zip = makeZip([
            { name: "a.txt", data: "hello" },
            { name: "dir/b.txt", data: "stored", method: 0 },
            { name: "c.txt", data: "sizes in the local header", flags: 0 },
            { name: "é.txt", data: "", flags: 0x0808 }
        ]);
        const files = Object.fromEntries([...readZip(zip)].map(([name, data]) => [name, data.toString()]));
        assert.deepEqual(files, { "a.txt": "hello", "dir/b.txt": "stored", "c.txt": "sizes in the local header", "é.txt": "" });
    });

    test("every truncation is rejected", () => {
        const zip = zipOf({ ...SOURCE, ...SIGNATURE });
        for (let length = 0; length < zip.length; length++) rejects(zip.subarray(0, length), /./);
    });

    test("data that is not a zip is rejected", () => {
        for (const bytes of [Buffer.alloc(0), Buffer.alloc(22), Buffer.alloc(5000, 0x50), Buffer.from("<html>".repeat(50))]) {
            rejects(bytes, /end record/);
        }
        rejects(Buffer.alloc(LIMITS.fileBytes + 1), /larger than/);
    });

    test("trailing data, comments and data between entries are rejected", () => {
        rejects(Buffer.concat([one(), Buffer.from("x")]), /end record/);
        rejects(one({}, { end: { comment: "comment" } }), /end record/);
        rejects(one({}, { end: { commentLength: 1 } }), /end record/);
        rejects(one({}, { beforeDirectory: Buffer.from("hidden") }), /unexpected data/);
        rejects(makeZip([{ name: "a" }, { name: "b", gap: Buffer.from("hidden") }]), /unexpected data between/);
        rejects(one({}, { directoryTail: Buffer.from("hidden") }), /central directory is larger/);
        rejects(one({ central: { offset: 1 } }), /local header/);
    });

    test("directory positions and sizes outside the file are rejected", () => {
        for (const end of [
            { directoryOffset: 0xfffffff0 }, { directoryOffset: 0 }, { directorySize: 0xfffffff0 }, { directorySize: 0 },
            { directorySize: 46 }, { entries: 0 }, { entries: 2 }, { entries: 0xfffe }
        ]) {
            rejects(one({}, { end }), /central directory|too many/);
        }
        rejects(one({ central: { nameLength: 0xffff } }), /central directory is damaged/);
        rejects(one({ central: { offset: 0xfffffff0 } }), /local header/);
        rejects(one({ central: { packedSize: 0x7fffffff } }), /outside|sizes/);
    });

    test("duplicate names are rejected", () => {
        rejects(makeZip([{ name: "a", data: "1" }, { name: "a", data: "2" }]), /duplicate/);
    });

    test("two directory entries for the same data are rejected", () => {
        rejects(makeZip([{ name: "a", data: "1" }, { name: "a", data: "1", central: { name: "b", offset: 0 } }]), /name|unexpected data/);
    });

    test("unsafe names are rejected", () => {
        const names = [
            "", "/a", "../a", "a/../b", "a/..", "./a", "a//b", "a/", "a\\b", "..\\a", "C:/a", "c:a", "a\0b", "a\nb", "\u007f"
        ];
        for (const name of names) rejects(one({ name }), /unsafe file name/);
        rejects(one({ name: Buffer.from([0x61, 0xff]) }), /not valid UTF-8/);
    });

    test("encryption and unsupported features are rejected", () => {
        rejects(one({ flags: 0x0009 }), /encrypted/);
        rejects(one({ flags: 0x0040 }), /unsupported flags/);
        for (const method of [1, 9, 12, 14, 99]) rejects(one({ method }), /unsupported compression/);
    });

    test("ZIP64 is rejected", () => {
        rejects(one({}, { end: { entries: 0xffff } }), /ZIP64/);
        rejects(one({}, { end: { directoryOffset: 0xffffffff } }), /ZIP64/);
        rejects(one({ central: { size: 0xffffffff } }), /ZIP64/);
        rejects(one({ central: { offset: 0xffffffff } }), /ZIP64/);
        const extra = Buffer.from([1, 0, 0, 0]);
        rejects(one({ central: { extra } }), /extra field/);
        rejects(one({ local: { extra } }), /extra field/);
    });

    test("a local header that differs from the directory is rejected", () => {
        rejects(one({ local: { name: "b.txt" } }), /name/);
        rejects(one({ local: { name: "a.txt.exe" } }), /name/);
        rejects(one({ local: { method: 0 } }), /local header/);
        rejects(one({ local: { flags: 0x0808 } }), /local header/);
        rejects(one({ flags: 0, local: { size: 1 } }), /local header/);
        rejects(one({ flags: 0, local: { crc: 1 } }), /local header/);
        rejects(one({ descriptor: { size: 1 } }), /data descriptor/);
        rejects(one({ descriptor: { crc: 1 } }), /data descriptor/);
    });

    test("wrong declared sizes and checksums are rejected", () => {
        const wrong = (fields) => one({ central: fields, descriptor: fields });
        rejects(wrong({ size: 16 }), /size/);
        rejects(wrong({ size: 18 }), /size/);
        rejects(wrong({ size: 0 }), /size/);
        rejects(wrong({ crc: 1 }), /checksum/);
        rejects(one({ method: 0, central: { size: 3 }, descriptor: { size: 3 } }), /size/);
    });

    test("damaged compressed data is rejected", () => {
        rejects(one({ packed: Buffer.from([0xff, 0xff, 0xff]) }), /cannot be decompressed/);
        rejects(one({ packed: Buffer.alloc(0) }), /cannot be decompressed/);
        const trailing = Buffer.concat([deflateRawSync("hello hello hello"), Buffer.from("hidden")]);
        rejects(one({ packed: trailing }), /after the compressed data/);
    });

    test("decompression bombs stop at the limit", { timeout: 20_000 }, () => {
        const bomb = deflateRawSync(Buffer.alloc(200 * 1024 * 1024));
        const small = { size: 10 };
        rejects(one({ packed: bomb, central: small, descriptor: small }), /larger than its declared size/);
        const large = { size: 200 * 1024 * 1024 };
        rejects(one({ packed: bomb, central: large, descriptor: large }), /decompressed data is larger/);
        // Each file is below the limit, all of them together are not.
        const part = Buffer.alloc(LIMITS.totalBytes / 4);
        rejects(makeZip([1, 2, 3, 4, 5].map((n) => ({ name: `f${n}`, data: part }))), /decompressed data is larger/);
        rejects(makeZip(Array.from({ length: LIMITS.entries + 1 }, (_, n) => ({ name: `f${n}` }))), /too many/);
    });

    // Any single changed byte is either rejected or, for fields that carry no content, harmless.
    test("a changed byte never changes the content that is read", { timeout: 60_000 }, () => {
        const files = { "a.txt": "hello hello hello", "b/c.bin": PNG };
        const zip = zipOf(files);
        const names = Object.keys(files).join();
        for (let position = 0; position < zip.length; position++) {
            for (const mask of [0x01, 0x80, 0xff]) {
                const changed = Buffer.from(zip);
                changed[position] ^= mask;
                let result;
                try {
                    result = readZip(changed);
                } catch (error) {
                    assert.equal(error.constructor, Error, `${position}: ${error.stack}`);
                    continue;
                }
                assert.equal([...result.keys()].join(), names, `byte ${position}`);
                for (const [name, data] of result) assert.deepEqual(data, Buffer.from(files[name]), `byte ${position}`);
            }
        }
    });
});

describe("repository", () => {
    const git = findExecutable("git", { root: ROOT });
    const tempDirs = [];
    after(() => tempDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

    function repository({ xpi, updates, source }) {
        const dir = mkdtempSync(join(tmpdir(), "verify-release-"));
        tempDirs.push(dir);
        const files = { "updates.json": updates, "README.md": "not part of the extension" };
        for (const [name, data] of source) files[`idownergo/download-extension/${name}`] = data;
        if (xpi) files["release/idownergo-firefox.xpi"] = xpi;
        for (const [name, data] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, name)), { recursive: true });
            writeFileSync(join(dir, name), data);
        }
        const run = (...args) => execFileSync(git, ["-c", "core.autocrlf=false", ...args], { cwd: dir, stdio: "ignore" });
        const commit = () => {
            run("add", "-A");
            run("-c", "user.name=t", "-c", "user.email=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=none",
                "commit", "-q", "-m", "t");
        };
        run("init", "-q");
        commit();
        return { dir, commit, run };
    }

    function run(dir, ...argv) {
        const lines = [];
        return { code: main(argv, { root: dir, log: (line) => lines.push(line) }), output: lines.join("\n") };
    }

    test("the committed files are verified, not the working folder", () => {
        const { dir, commit } = repository(release());
        const source = join(dir, "idownergo", "download-extension");
        const clean = run(dir, "v1.2.0");
        assert.equal(clean.code, 0, clean.output);
        writeFileSync(join(source, "untracked.js"), "x");
        writeFileSync(join(source, "background.js"), "changed");
        assert.equal(run(dir, "v1.2.0").code, 0);
        commit();
        const { code, output } = run(dir, "v1.2.0");
        assert.equal(code, 1);
        assert.match(output, /"untracked\.js"/);
        assert.match(output, /"background\.js"/);
    });

    test("a symbolic link in the extension folder fails", () => {
        const repo = repository(release());
        const id = execFileSync(git, ["rev-parse", "HEAD:updates.json"], { cwd: repo.dir, encoding: "utf8" }).trim();
        repo.run("update-index", "--add", "--cacheinfo", `120000,${id},idownergo/download-extension/link`);
        repo.run("-c", "user.name=t", "-c", "user.email=t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "t");
        const { code, output } = run(repo.dir, "v1.2.0");
        assert.equal(code, 1);
        assert.match(output, /not a regular file/);
    });

    test("a missing xpi, a wrong tag and wrong usage fail", () => {
        const { dir } = repository(release({ xpi: null }));
        const missing = run(dir, "v1.2.0");
        assert.equal(missing.code, 1);
        assert.match(missing.output, /xpi is missing/);
        assert.equal(run(dir, "v1.2.0-rc.1").code, 1);
        for (const argv of [[], ["v1.2.0", "x"]]) assert.equal(run(dir, ...argv).code, 2);
    });

    test("a folder without a commit fails", () => {
        const dir = mkdtempSync(join(tmpdir(), "verify-release-"));
        tempDirs.push(dir);
        execFileSync(git, ["init", "-q"], { cwd: dir });
        assert.equal(run(dir, "v1.2.0").code, 1);
    });
});
