import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
    ROOT,
    findExecutable,
    findPersonalPaths,
    killAll,
    lintStep,
    main,
    runProcess,
    stepsFor,
    testStep
} from "../scripts/check.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/check.mjs", import.meta.url));
const GIT = findExecutable("git", { root: ROOT });
const EXE = process.platform === "win32" ? ".exe" : "";
// Generous limits: process start-up is slow on a loaded machine.
const SLOW = { timeout: 90_000 };

// Built from parts so that this file does not contain what it tests for.
const BS = "\\";
const win = (...parts) => parts.join(BS);
const nix = (...parts) => parts.join("/");

const tempDirs = [];
after(() => tempDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function tempDir(files = {}) {
    const dir = mkdtempSync(join(tmpdir(), "check-test-"));
    tempDirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), content);
    }
    return dir;
}

async function tempRepo(files) {
    const dir = tempDir(files);
    for (const args of [["init", "-q"], ["add", "-A"]]) {
        const result = await runProcess(GIT, args, { cwd: dir });
        assert.equal(result.ok, true, result.output);
    }
    return dir;
}

// Runs check.mjs as a program without blocking the tests that run at the same time.
function runScript(...args) {
    return new Promise((resolve) => {
        execFile(process.execPath, [SCRIPT, ...args], { timeout: SLOW.timeout }, (error, stdout, stderr) =>
            resolve({ code: error ? error.code : 0, output: stdout + stderr })
        );
    });
}

async function runMain(argv, options) {
    const lines = [];
    const code = await main(argv, { ...options, log: (line) => lines.push(line) });
    return { code, output: lines.join("\n") };
}

async function assertGone(pid) {
    for (let i = 0; i < 50; i++) {
        try {
            process.kill(pid, 0);
        } catch {
            return;
        }
        await sleep(100);
    }
    process.kill(pid);
    assert.fail(`process ${pid} is still running`);
}

test("each level runs its own steps", () => {
    const names = (level) => stepsFor(level, ROOT).map((step) => step.name);
    assert.deepEqual(names("docs"), ["personal paths"]);
    assert.deepEqual(names("core"), ["personal paths", "tests"]);
    assert.deepEqual(names("full"), ["personal paths", "tests", "web-ext lint"]);
});

test("steps run in parallel, all finish, and one failure fails the run", async () => {
    let release;
    const released = new Promise((resolve) => (release = resolve));
    const steps = [
        { name: "waits", run: async () => (await released, { ok: true, output: "waited" }) },
        { name: "throws", run: async () => { throw new Error("boom"); } },
        { name: "releases", run: async () => (release(), { ok: true, output: "" }) }
    ];
    const { code, output } = await runMain(["docs"], { steps });
    assert.equal(code, 1);
    assert.match(output, /PASS waits/);
    assert.match(output, /FAIL throws[^]*boom/);
    assert.match(output, /PASS releases/);
});

test("personal paths are detected", () => {
    const samples = [
        win("C:", "Users", "someone", "file"),
        ["c:", "users", "someone"].join(BS + BS),
        nix("C:", "Users", "someone"),
        "file:///" + nix("C:", "Users", "someone"),
        nix("", "Users", "someone", "x"),
        nix("", "home", "someone"),
        `"${nix("", "c", "Users", "someone")}"`,
        win("D:", "Workspace", ""),
        ["D:", "Workspace", "repo"].join(BS + BS),
        nix("d:", "Workspace", "repo")
    ];
    for (const sample of samples) {
        const found = findPersonalPaths(`first line\r\nprefix ${sample}`);
        assert.deepEqual(found.map((hit) => hit.line), [2], sample);
    }
});

test("placeholders and unrelated text are not personal paths", () => {
    const samples = [
        win("C:", "Users", "<name>", "file"),
        win("C:", "Users", "%USERNAME%"),
        win("C:", "Users", "$env:USERNAME"),
        nix("", "Users", "<name>"),
        nix("", "home", "$USER"),
        nix("~", "dev-standards"),
        win("%LOCALAPPDATA%", "idownergo-firefox"),
        nix("https:", "", "example.com", "home", "page"),
        nix("", "api", "users", "1")
    ];
    for (const sample of samples) assert.deepEqual(findPersonalPaths(sample), [], sample);
});

test("hostile input is scanned in bounded time", { timeout: 20_000 }, () => {
    const size = 1_000_000;
    for (const text of [
        "C:" + "/".repeat(size),
        nix("C:", "Users") + BS.repeat(size),
        "C:/".repeat(size / 3),
        "/a".repeat(size / 2),
        "\n".repeat(size)
    ]) {
        assert.deepEqual(findPersonalPaths(text), []);
    }
});

test("an executable inside the repository is never chosen", () => {
    const root = tempDir({ [`git${EXE}`]: "", [`tools/git${EXE}`]: "", "bin/git.cmd": "" });
    const outside = tempDir({ [`git${EXE}`]: "" });
    const link = join(tempDir(), "link");
    symlinkSync(join(root, "tools"), link, "junction");
    const inside = [".", "tools", "", root, join(root, "tools"), link];
    const find = (entries) =>
        findExecutable("git", { root, pathEnv: entries.join(process.platform === "win32" ? ";" : ":") });

    assert.equal(find([...inside, `"${outside}"`]), join(outside, `git${EXE}`));
    assert.throws(() => find(inside), /git/);
});

// Starts a detached grandchild, records its pid in the file named by argv[1], then stays alive.
const SPAWNER = `
    const child = require("node:child_process").spawn(
        process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    require("node:fs").writeFileSync(process.argv[1], child.pid + ";");
    setTimeout(() => {}, 60000);
`;

async function readPid(file) {
    for (let i = 0; i < 300; i++) {
        try {
            const match = /(\d+);/.exec(readFileSync(file, "utf8"));
            if (match) return Number(match[1]);
        } catch {
            // not written yet
        }
        await sleep(100);
    }
    assert.fail("the grandchild was not started");
}

// These start processes and do not depend on each other. The limit keeps the machine
// responsive; the longest tests come first so that they overlap with the rest.
describe("slow independent tests", { concurrency: 4 }, () => {
    test("lint passes with warnings shown and fails on an error", SLOW, async () => {
        const broken = tempDir({ "idownergo/download-extension/manifest.json": '{"manifest_version": 3}' });
        const [good, bad] = await Promise.all([lintStep(ROOT).run(), lintStep(broken).run()]);

        assert.equal(good.ok, true, good.output);
        assert.match(good.output, /warnings\s+2/);
        assert.equal(bad.ok, false, bad.output);
    });

    test("a timeout fails the process and leaves no descendants", SLOW, async () => {
        const file = join(tempDir(), "pid");
        const result = await runProcess(process.execPath, ["-e", SPAWNER, file], { timeoutMs: 10_000 });
        assert.equal(result.ok, false);
        assert.match(result.output, /timed out/);
        await assertGone(await readPid(file));
    });

    test("unknown, missing or extra arguments exit with a non-zero code", async () => {
        for (const argv of [[], [""], ["all"], ["DOCS"], ["docs "], ["__proto__"], ["constructor"], ["docs", "full"]]) {
            assert.equal((await runMain(argv)).code, 2, JSON.stringify(argv));
        }
        for (const args of [["nope"], []]) assert.equal((await runScript(...args)).code, 2, JSON.stringify(args));
    });

    test("docs passes on this repository", async () => {
        const { code, output } = await runScript("docs");
        assert.equal(code, 0, output);
    });

    test("docs reports tracked text files only, without echoing the path", async () => {
        const bad = win("C:", "Users", "someone", "x");
        const utf16 = Buffer.from("\ufeff" + bad, "utf16le");
        const root = await tempRepo({
            "notes.md": bad,
            "settings.reg": utf16,
            "image.bin": Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(bad)]),
            "release/native_host_manifest.json": bad
        });
        writeFileSync(join(root, "untracked.md"), bad);

        const { code, output } = await runMain(["docs"], { root });

        assert.equal(code, 1);
        assert.match(output, /notes\.md:1/);
        assert.match(output, /settings\.reg:1/);
        assert.match(output, /release\/native_host_manifest\.json:1/);
        assert.doesNotMatch(output, /image\.bin|untracked|someone/);
    });

    test("docs skips a tracked file that was deleted, and fails outside a repository", async () => {
        const root = await tempRepo({ "gone.md": "text" });
        rmSync(join(root, "gone.md"));
        assert.equal((await runMain(["docs"], { root })).code, 0);
        assert.equal((await runMain(["docs"], { root: tempDir() })).code, 1);
    });

    test("the test step fails when a test fails or none exist", SLOW, async () => {
        const source = (body) => `import { test } from "node:test";\ntest("t", () => { ${body} });\n`;
        const run = (files) => testStep(tempDir(files)).run();

        assert.equal((await run({ "test/a.test.mjs": source("") })).ok, true);
        assert.equal((await run({ "test/a.test.mjs": source("throw new Error('no');") })).ok, false);
        assert.equal((await run({ "test/helper.mjs": "" })).ok, false);
    });
});

// Not in the group above: killAll() stops every process that runProcess started.
test("an interrupt kills the running process trees", SLOW, async () => {
    const file = join(tempDir(), "pid");
    const running = runProcess(process.execPath, ["-e", SPAWNER, file], { timeoutMs: 45_000 });
    const pid = await readPid(file);
    killAll();
    const result = await running;
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.output, /timed out/);
    await assertGone(pid);
});

test("a program that cannot be started is a failure", async () => {
    const result = await runProcess(join(tempDir(), "missing"), [], { timeoutMs: 5000 });
    assert.equal(result.ok, false);
});
