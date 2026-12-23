// Runs release/install_host.bat with every external location redirected to temporary folders.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
    copyFileSync,
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { ROOT, findExecutable } from "../scripts/check.mjs";

const SCRIPT = fileURLToPath(new URL("../release/install_host.bat", import.meta.url));
const EXTENSION = new URL("../idownergo/download-extension/manifest.json", import.meta.url);
const KEY = "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\com.idownergo.bridge";
const TIMEOUT_MS = 60_000;

// The stand-in for reg.exe is node.exe. The script calls `reg.exe add <key> ...`, so node runs the
// file named "add" in the working directory, which records the arguments it was given.
const FAKE_REG = `
    require("node:fs").writeFileSync("reg-args.json", JSON.stringify(process.argv.slice(2)));
    process.exit(Number(process.env.FAKE_REG_EXIT));
`;

let base;
let systemRoot;

function setUp() {
    base = mkdtempSync(join(tmpdir(), "install-host-"));
    // No space here: chcp.com misreads its own quoted path when that contains one.
    systemRoot = join(base, "windows");
    const system32 = join(systemRoot, "System32");
    mkdirSync(system32, { recursive: true });
    copyFileSync(join(process.env.SystemRoot, "System32", "chcp.com"), join(system32, "chcp.com"));
    // node.exe stands in for reg.exe, and Node 26.15 aborts at start when it cannot load
    // rsaenh.dll from %SystemRoot%\System32.
    copyFileSync(join(process.env.SystemRoot, "System32", "rsaenh.dll"), join(system32, "rsaenh.dll"));
    const reg = join(system32, "reg.exe");
    try {
        linkSync(process.execPath, reg);
    } catch {
        copyFileSync(process.execPath, reg);
    }
}

// A working directory holding the script, and a separate folder used as LOCALAPPDATA.
function sandbox({ name = "Local", desktopApp = true } = {}) {
    const root = mkdtempSync(join(base, "case-"));
    const cwd = join(root, "download");
    const local = join(root, name);
    const service = join(local, "MediaBridge", "idownergo", "service");
    const box = {
        cwd,
        local,
        exe: join(service, "iDownerGoDownloadService.exe"),
        folder: join(local, "idownergo-firefox"),
        manifest: join(local, "idownergo-firefox", "native_host_manifest.json"),
        regArgs: () => {
            const file = join(cwd, "reg-args.json");
            return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
        }
    };
    mkdirSync(cwd);
    mkdirSync(local);
    copyFileSync(SCRIPT, join(cwd, "install_host.bat"));
    writeFileSync(join(cwd, "add"), FAKE_REG);
    if (desktopApp) {
        mkdirSync(service, { recursive: true });
        writeFileSync(box.exe, "");
    }
    return box;
}

// PATH holds only the working directory, so the real reg.exe cannot be reached by name either.
function run(box, { regExit = 0, root = systemRoot } = {}) {
    const cmd = join(process.env.SystemRoot, "System32", "cmd.exe");
    const env = {
        SystemRoot: root,
        LOCALAPPDATA: box.local,
        PATH: box.cwd,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        FAKE_REG_EXIT: String(regExit)
    };
    return new Promise((resolve, reject) => {
        // windowsHide gives each run its own console, so changing its code page affects nothing else.
        const options = { cwd: box.cwd, env, timeout: TIMEOUT_MS, windowsHide: true };
        const child = execFile(cmd, ["/d", "/c", "install_host.bat"], options, (error, stdout, stderr) => {
            if (error?.killed) reject(new Error(`timed out\n${stdout}${stderr}`));
            else resolve({ code: error ? error.code : 0, output: stdout + stderr });
        });
        child.stdin.end();
    });
}

function assertInstalled(box, { code, output }) {
    assert.equal(code, 0, output);
    // JSON.parse rejects a byte order mark, and the fatal decoder rejects invalid UTF-8.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(box.manifest));
    const extension = JSON.parse(readFileSync(EXTENSION, "utf8"));
    assert.deepEqual(JSON.parse(text), {
        name: "com.idownergo.bridge",
        description: "iDownerGo Browser Bridge - Native Messaging Host (Unofficial Firefox Build)",
        path: box.exe,
        type: "stdio",
        allowed_extensions: [extension.browser_specific_settings.gecko.id]
    });
    assert.deepEqual(box.regArgs(), [KEY, "/ve", "/t", "REG_SZ", "/d", box.manifest, "/f"]);
}

test("the script has CRLF line endings, no byte order mark, and only ASCII before the code page change", () => {
    const bytes = readFileSync(SCRIPT);
    const text = bytes.toString("utf8");
    assert.doesNotMatch(text, /(?<!\r)\n/);
    assert.match(text, /\r\n$/);
    assert.notEqual(bytes[0], 0xef);
    const change = text.indexOf("65001");
    assert.ok(change > 0);
    assert.match(text.slice(0, change), /^[\x00-\x7f]*$/);
});

// cmd.exe misreads this script when it has LF line endings. A checkout with core.autocrlf hides LF
// in the committed file, but the release is built from a checkout without it.
test("the script is committed with CRLF line endings", () => {
    const git = findExecutable("git", { root: ROOT });
    const args = ["ls-files", "--eol", "--", "release/install_host.bat"];
    assert.match(execFileSync(git, args, { cwd: ROOT, encoding: "utf8" }), /^i\/crlf\s/);
});

describe("install_host.bat", { concurrency: 4, skip: process.platform !== "win32" && "needs cmd.exe" }, () => {
    before(setUp);
    after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

    for (const name of [
        "Local",
        "with space",
        "a&b (x86) & (c",
        "100%PATH%5%",
        "wow!PATH!x!",
        "caret^^ ^& ;,='`~",
        "使用者 é ß 許功蓋 😀"
    ]) {
        test(`registers a valid manifest under ${name}`, async () => {
            const box = sandbox({ name });
            assertInstalled(box, await run(box));
        });
    }

    test("writes nothing next to the script and starts no program from there", async () => {
        const box = sandbox();
        for (const program of ["reg", "chcp"]) {
            writeFileSync(join(box.cwd, `${program}.bat`), `@echo x>"%~dp0planted-${program}"\r\n`);
        }
        assertInstalled(box, await run(box));
        assert.deepEqual(readdirSync(box.cwd).sort(), [
            "add", "chcp.bat", "install_host.bat", "reg-args.json", "reg.bat"
        ]);
    });

    test("stops when the desktop app is missing", async () => {
        const box = sandbox({ desktopApp: false });
        const { code, output } = await run(box);
        assert.equal(code, 1, output);
        assert.match(output, /找不到 iDownerGo 桌面版/);
        assert.ok(output.includes(box.exe), output);
        assert.equal(existsSync(box.folder), false);
        assert.equal(box.regArgs(), null);
    });

    test("does not register when the manifest folder cannot be created", async () => {
        const box = sandbox();
        writeFileSync(box.folder, "");
        const { code, output } = await run(box);
        assert.equal(code, 1, output);
        assert.match(output, /無法寫入設定檔/);
        assert.equal(box.regArgs(), null);
    });

    test("does not register when the manifest cannot be written", async () => {
        const box = sandbox();
        mkdirSync(box.manifest, { recursive: true });
        const { code, output } = await run(box);
        assert.equal(code, 1, output);
        assert.match(output, /無法寫入設定檔/);
        assert.equal(box.regArgs(), null);
    });

    test("does not register when the code page cannot be changed", async () => {
        const box = sandbox();
        const { code, output } = await run(box, { root: join(base, "missing") });
        assert.equal(code, 1, output);
        assert.match(output, /UTF-8/);
        assert.equal(existsSync(box.folder), false);
    });

    test("reports a failed registration, and running again succeeds", async () => {
        const box = sandbox();
        for (const regExit of [1, 5]) {
            const { code, output } = await run(box, { regExit });
            assert.equal(code, 1, output);
            assert.match(output, /無法寫入登錄檔/);
            assert.doesNotMatch(output, /完成|管理員/);
        }
        // Longer leftover content must be replaced as a whole.
        writeFileSync(box.manifest, "x".repeat(5000));
        assertInstalled(box, await run(box));
    });
});
