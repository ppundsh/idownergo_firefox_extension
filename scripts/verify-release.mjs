// Checks that the committed release files belong to a tag: node scripts/verify-release.mjs <vX.Y.Z>
//
// The Mozilla signature files are only checked for presence. The signature itself is not verified
// here; Firefox verifies it when the add-on is installed.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { crc32, inflateRawSync } from "node:zlib";

import { ROOT, findExecutable } from "./check.mjs";

const SOURCE_DIR = "idownergo/download-extension/";
const XPI_PATH = "release/idownergo-firefox.xpi";
const UPDATES_PATH = "updates.json";
const SIGNATURE_DIR = /^META-INF\//i;
// What AMO adds to a signed add-on.
const SIGNATURE_FILES = ["cose.manifest", "cose.sig", "manifest.mf", "mozilla.sf", "mozilla.rsa"].map(
    (name) => `META-INF/${name}`
);
const RELEASES = "https://github.com/ppundsh/idownergo_firefox_extension/releases/download";
const UPDATE_URL = "https://raw.githubusercontent.com/ppundsh/idownergo_firefox_extension/main/updates.json";

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_OUTPUT = 64 * 1024 * 1024;

export const LIMITS = { fileBytes: 8 * 1024 * 1024, totalBytes: 32 * 1024 * 1024, entries: 1000 };

// Firefox accepts neither pre-release suffixes, leading zeros nor more than nine digits.
const VERSION = /^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}$/;

export function parseTag(tag) {
    if (typeof tag !== "string" || !tag.startsWith("v") || !VERSION.test(tag.slice(1))) {
        throw new Error("tag must be vX.Y.Z without leading zeros or a suffix");
    }
    return tag.slice(1);
}

function compareVersions(a, b) {
    const left = a.split(".").map(Number);
    const right = b.split(".").map(Number);
    const index = left.findIndex((part, i) => part !== right[i]);
    return index === -1 ? 0 : left[index] - right[index];
}

// ---- ZIP ----

const END_BYTES = 22;
const CENTRAL_BYTES = 46;
const LOCAL_BYTES = 30;
const DESCRIPTOR_BYTES = 16;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const STORED = 0;
const DEFLATED = 8;

function decodeName(bytes) {
    let name;
    try {
        name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        throw new Error("a file name is not valid UTF-8");
    }
    const unsafe =
        /[\\:\p{Cc}]/u.test(name) || name.split("/").some((part) => part === "" || part === "." || part === "..");
    if (unsafe) throw new Error(`unsafe file name: ${JSON.stringify(name)}`);
    return name;
}

function readEnd(zip) {
    const at = zip.length - END_BYTES;
    // A comment is not supported, so the end record can only be at one position.
    if (at < 0 || zip.readUInt32LE(at) !== 0x06054b50 || zip.readUInt16LE(at + 20) !== 0) {
        throw new Error("no end record at the end of the file");
    }
    const count = zip.readUInt16LE(at + 10);
    const size = zip.readUInt32LE(at + 12);
    const offset = zip.readUInt32LE(at + 16);
    if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw new Error("ZIP64 is not supported");
    if (zip.readUInt32LE(at + 4) !== 0 || zip.readUInt16LE(at + 8) !== count) {
        throw new Error("central directory is split over several files");
    }
    if (count > LIMITS.entries) throw new Error("too many files");
    if (offset + size !== at) throw new Error("central directory is not where the end record says");
    return { count, offset, end: at };
}

function readDirectory(zip, { count, offset, end }) {
    const entries = [];
    const names = new Set();
    let at = offset;
    for (let i = 0; i < count; i++) {
        if (at + CENTRAL_BYTES > end || zip.readUInt32LE(at) !== 0x02014b50) {
            throw new Error("central directory is damaged");
        }
        const nameEnd = at + CENTRAL_BYTES + zip.readUInt16LE(at + 28);
        if (nameEnd > end) throw new Error("central directory is damaged");
        const nameBytes = zip.subarray(at + CENTRAL_BYTES, nameEnd);
        const entry = {
            name: decodeName(nameBytes),
            nameBytes,
            flags: zip.readUInt16LE(at + 8),
            method: zip.readUInt16LE(at + 10),
            crc: zip.readUInt32LE(at + 16),
            packedSize: zip.readUInt32LE(at + 20),
            size: zip.readUInt32LE(at + 24),
            offset: zip.readUInt32LE(at + 42)
        };
        const label = JSON.stringify(entry.name);
        if ([entry.packedSize, entry.size, entry.offset].includes(0xffffffff)) {
            throw new Error(`ZIP64 is not supported: ${label}`);
        }
        // Extra fields can replace sizes and names. AMO writes neither extra fields nor comments.
        if (zip.readUInt32LE(at + 30) !== 0) throw new Error(`extra field or comment is not supported: ${label}`);
        if (zip.readUInt16LE(at + 34) !== 0) throw new Error("central directory is split over several files");
        if (entry.flags & FLAG_ENCRYPTED) throw new Error(`file is encrypted: ${label}`);
        if (entry.flags & ~(FLAG_DESCRIPTOR | FLAG_UTF8)) throw new Error(`unsupported flags: ${label}`);
        if (entry.method !== STORED && entry.method !== DEFLATED) {
            throw new Error(`unsupported compression method: ${label}`);
        }
        if (names.has(entry.name)) throw new Error(`duplicate file name: ${label}`);
        names.add(entry.name);
        entries.push(entry);
        at = nameEnd;
    }
    if (at !== end) throw new Error("central directory is larger than its entries");
    return entries;
}

// Checks the local header against the directory. Returns the position of the data and of its end.
function locate(zip, entry, limit) {
    const label = JSON.stringify(entry.name);
    const { offset, nameBytes, flags } = entry;
    const start = offset + LOCAL_BYTES + nameBytes.length;
    if (start > limit || zip.readUInt32LE(offset) !== 0x04034b50) throw new Error(`no local header: ${label}`);
    if (
        zip.readUInt16LE(offset + 26) !== nameBytes.length ||
        !zip.subarray(offset + LOCAL_BYTES, start).equals(nameBytes)
    ) {
        throw new Error(`file name differs in the local header: ${label}`);
    }
    if (zip.readUInt16LE(offset + 28) !== 0) throw new Error(`extra field is not supported: ${label}`);

    const sameSizes = (at) =>
        zip.readUInt32LE(at) === entry.crc &&
        zip.readUInt32LE(at + 4) === entry.packedSize &&
        zip.readUInt32LE(at + 8) === entry.size;
    const streamed = (flags & FLAG_DESCRIPTOR) !== 0;
    const emptySizes = zip.subarray(offset + 14, offset + 26).every((byte) => byte === 0);
    if (
        zip.readUInt16LE(offset + 6) !== flags ||
        zip.readUInt16LE(offset + 8) !== entry.method ||
        !(sameSizes(offset + 14) || (streamed && emptySizes))
    ) {
        throw new Error(`local header differs from the central directory: ${label}`);
    }

    const dataEnd = start + entry.packedSize;
    const end = dataEnd + (streamed ? DESCRIPTOR_BYTES : 0);
    if (end > limit) throw new Error(`data is outside the file: ${label}`);
    if (streamed && (zip.readUInt32LE(dataEnd) !== 0x08074b50 || !sameSizes(dataEnd + 4))) {
        throw new Error(`data descriptor differs from the central directory: ${label}`);
    }
    return { start, dataEnd, end };
}

function unpack(packed, entry) {
    const label = JSON.stringify(entry.name);
    let data = packed;
    if (entry.method === DEFLATED) {
        let result;
        try {
            // Output beyond the declared size stops the decompression.
            result = inflateRawSync(packed, { maxOutputLength: Math.max(entry.size, 1), info: true });
        } catch (error) {
            if (error.code === "ERR_BUFFER_TOO_LARGE") throw new Error(`data is larger than its declared size: ${label}`);
            throw new Error(`data cannot be decompressed: ${label}`);
        }
        if (result.engine.bytesWritten !== packed.length) {
            throw new Error(`unexpected bytes after the compressed data: ${label}`);
        }
        data = result.buffer;
    }
    if (data.length !== entry.size) throw new Error(`data does not have its declared size: ${label}`);
    if (crc32(data) !== entry.crc) throw new Error(`checksum is wrong: ${label}`);
    return data;
}

// Returns a Map of file name to content. Accepts only the plain layout that AMO writes: entries
// follow each other without gaps, and anything unusual is an error.
export function readZip(zip) {
    if (zip.length > LIMITS.fileBytes) throw new Error(`file is larger than ${LIMITS.fileBytes} bytes`);
    const end = readEnd(zip);
    const entries = readDirectory(zip, end);
    const total = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (total > LIMITS.totalBytes) throw new Error(`decompressed data is larger than ${LIMITS.totalBytes} bytes`);

    const files = new Map();
    let position = 0;
    for (const entry of entries.sort((a, b) => a.offset - b.offset)) {
        const range = locate(zip, entry, end.offset);
        if (entry.offset !== position) throw new Error("unexpected data between files");
        files.set(entry.name, unpack(zip.subarray(range.start, range.dataEnd), entry));
        position = range.end;
    }
    if (position !== end.offset) throw new Error("unexpected data before the central directory");
    return files;
}

// ---- Release ----

function parseObject(bytes, label) {
    let value;
    try {
        value = JSON.parse(bytes.toString("utf8"));
    } catch {
        throw new Error(`${label} is not valid JSON`);
    }
    if (!isObject(value)) throw new Error(`${label} is not a JSON object`);
    return value;
}

function isObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

// True when `packed` is what git can check out for `source`: the same bytes, or, for text that has
// only LF line endings, the same text with every line ending as CRLF (core.autocrlf).
function isCheckoutOf(source, packed) {
    if (source.equals(packed)) return true;
    if (source.includes(0) || source.includes("\r")) return false;
    return Buffer.from(source.toString("latin1").replaceAll("\n", "\r\n"), "latin1").equals(packed);
}

function latestUpdate(updates, id) {
    const { addons } = updates;
    if (!isObject(addons) || !isDeepStrictEqual(Object.keys(addons), [id])) {
        throw new Error("updates.json: the add-on id must be the gecko id of the source manifest.json, and the only one");
    }
    const list = addons[id]?.updates;
    if (!Array.isArray(list) || list.length === 0) throw new Error("updates.json has no updates");
    for (const update of list) {
        if (typeof update?.version !== "string" || !VERSION.test(update.version)) {
            throw new Error("updates.json: every version must be X.Y.Z");
        }
    }
    const sorted = [...list].sort((a, b) => compareVersions(b.version, a.version));
    if (sorted[0].version === sorted[1]?.version) throw new Error("updates.json has the latest version twice");
    return sorted[0];
}

function checkSourceManifest(source, version, problems) {
    if (!source.has("manifest.json")) throw new Error("source manifest.json is missing");
    const manifest = parseObject(source.get("manifest.json"), "source manifest.json");
    if (manifest.version !== version) problems.push("source manifest.json version differs from the tag");
    const gecko = manifest.browser_specific_settings?.gecko;
    if (gecko?.update_url !== UPDATE_URL) problems.push(`source manifest.json: update_url must be ${UPDATE_URL}`);
    if (typeof gecko?.id !== "string") problems.push("source manifest.json has no gecko id");
    return manifest;
}

function checkUpdates(updates, id, tag, version, problems) {
    if (!updates) throw new Error("updates.json is missing");
    const latest = latestUpdate(parseObject(updates, "updates.json"), id);
    if (latest.version !== version) problems.push("latest version in updates.json differs from the tag");
    if (Object.keys(latest).some((key) => key !== "version" && key !== "update_link")) {
        problems.push("updates.json: the latest version may only have version and update_link");
    }
    const link = `${RELEASES}/${tag}/idownergo-firefox.xpi`;
    if (latest.update_link !== link) problems.push(`updates.json: update_link of the latest version must be ${link}`);
}

function checkXpi(xpi, source, manifest, version, problems) {
    if (!xpi) throw new Error(`xpi is missing: ${XPI_PATH}`);
    let files;
    try {
        files = readZip(xpi);
    } catch (error) {
        throw new Error(`not a valid xpi: ${error.message}`);
    }
    for (const name of SIGNATURE_FILES) {
        if (!files.get(name)?.length) problems.push(`xpi signature file is missing or empty: ${JSON.stringify(name)}`);
    }

    const packed = new Map();
    for (const [name, content] of files) {
        if (!SIGNATURE_DIR.test(name)) packed.set(name, content);
        else if (!SIGNATURE_FILES.includes(name)) {
            problems.push(`xpi has an unexpected signature file: ${JSON.stringify(name)}`);
        }
    }
    for (const name of packed.keys()) {
        if (!source.has(name)) problems.push(`xpi has a file that is not in the source: ${JSON.stringify(name)}`);
    }
    for (const [name, content] of source) {
        if (!packed.has(name)) {
            problems.push(`source file is missing from the xpi: ${JSON.stringify(name)}`);
        } else if (name !== "manifest.json" && !isCheckoutOf(content, packed.get(name))) {
            problems.push(`xpi content differs from the source: ${JSON.stringify(name)}`);
        }
    }

    if (!packed.has("manifest.json")) return;
    // AMO reformats manifest.json, so its parsed content is compared.
    const packedManifest = parseObject(packed.get("manifest.json"), "xpi manifest.json");
    if (packedManifest.version !== version) problems.push("xpi manifest.json version differs from the tag");
    if (manifest && !isDeepStrictEqual(packedManifest, manifest)) {
        problems.push('xpi content differs from the source: "manifest.json"');
    }
}

// Returns the list of problems; an empty list means that the release files match the tag.
// source: Map of file name to content; xpi and updates: content, or a nullish value when missing.
export function verifyRelease(tag, { source, xpi, updates }) {
    const problems = [];
    const attempt = (check) => {
        try {
            return check();
        } catch (error) {
            problems.push(error.message);
        }
    };
    const version = attempt(() => parseTag(tag));
    if (version === undefined) return problems;
    const manifest = attempt(() => checkSourceManifest(source, version, problems));
    const id = manifest?.browser_specific_settings?.gecko?.id;
    attempt(() => checkUpdates(updates, id, tag, version, problems));
    attempt(() => checkXpi(xpi, source, manifest, version, problems));
    return problems;
}

// Reads the release files from the HEAD commit, so uncommitted and untracked files have no effect.
function readCommitted(root) {
    const program = findExecutable("git", { root });
    const env = { ...process.env };
    // Set inside git hooks; git must act on `root`.
    for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
    const git = (args, input) =>
        execFileSync(program, ["--no-replace-objects", ...args], {
            cwd: root,
            env,
            input,
            maxBuffer: GIT_MAX_OUTPUT,
            timeout: GIT_TIMEOUT_MS,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true
        });

    const listed = git(["ls-tree", "-r", "-z", "--full-tree", "HEAD", "--", SOURCE_DIR, XPI_PATH, UPDATES_PATH]);
    const blobs = listed
        .toString("utf8")
        .split("\0")
        .filter(Boolean)
        .map((line) => {
            const tab = line.indexOf("\t");
            const [mode, , id] = line.slice(0, tab).split(" ");
            const path = line.slice(tab + 1);
            if (mode !== "100644" && mode !== "100755") throw new Error(`not a regular file: ${JSON.stringify(path)}`);
            return { path, id };
        });

    const output = git(["cat-file", "--batch"], blobs.map(({ id }) => `${id}\n`).join(""));
    const files = new Map();
    let at = 0;
    for (const { path } of blobs) {
        const lineEnd = output.indexOf("\n", at);
        const size = Number(output.toString("latin1", at, lineEnd).split(" ")[2]);
        files.set(path, output.subarray(lineEnd + 1, lineEnd + 1 + size));
        at = lineEnd + 1 + size + 1;
    }
    const source = [...files]
        .filter(([path]) => path.startsWith(SOURCE_DIR))
        .map(([path, content]) => [path.slice(SOURCE_DIR.length), content]);
    return { source: new Map(source), xpi: files.get(XPI_PATH), updates: files.get(UPDATES_PATH) };
}

export function main(argv, { root = ROOT, log = console.log } = {}) {
    if (argv.length !== 1) {
        log("usage: node scripts/verify-release.mjs <vX.Y.Z>");
        return 2;
    }
    let problems;
    try {
        problems = verifyRelease(argv[0], readCommitted(root));
    } catch (error) {
        problems = [error.message];
    }
    for (const problem of problems) log(`FAIL ${problem}`);
    if (problems.length === 0) log(`PASS the committed release files match ${argv[0]}`);
    return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
    process.exitCode = main(process.argv.slice(2));
}
