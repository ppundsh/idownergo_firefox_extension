// Project check used by `ds check`: node scripts/check.mjs <docs|core|full>
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));

const WINDOWS = process.platform === "win32";
const STEP_TIMEOUT_MS = 300_000;
const GIT_TIMEOUT_MS = 30_000;

// A user name starts with a letter, digit or underscore, so <name>, %VAR% and $VAR do not match.
const PERSONAL_PATHS = [
    ["Windows user folder", /[a-z]:[\\/]+Users[\\/]+[\p{L}\p{N}_]/iu],
    ["home folder", /(?<![\p{L}\p{N}._-])(?:\/[a-z])?\/(?:Users|home)\/[\p{L}\p{N}_]/u],
    ["workspace folder", /D:[\\/]+Workspace[\\/]+/iu]
];

export function findPersonalPaths(text) {
    const hits = [];
    text.split("\n").forEach((line, index) => {
        const match = PERSONAL_PATHS.find(([, pattern]) => pattern.test(line));
        if (match) hits.push({ line: index + 1, kind: match[0] });
    });
    return hits;
}

function isInside(root, path) {
    const rel = relative(root, path);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Absolute path of a program found on PATH. Relative entries and anything inside `root` are
// skipped, so a file planted in the repository is never executed. On Windows only .exe counts.
export function findExecutable(name, { root, pathEnv = process.env.PATH ?? "" }) {
    const realRoot = realpathSync.native(root);
    for (const entry of pathEnv.split(delimiter)) {
        const dir = entry.replace(/^"(.*)"$/, "$1");
        if (!isAbsolute(dir)) continue;
        const candidate = join(dir, WINDOWS ? `${name}.exe` : name);
        try {
            if (!statSync(candidate).isFile()) continue;
            if (isInside(root, candidate) || isInside(realRoot, realpathSync.native(candidate))) continue;
        } catch {
            continue;
        }
        return candidate;
    }
    throw new Error(`${name} not found on PATH outside the repository`);
}

const running = new Set();

function killTree(child) {
    try {
        if (WINDOWS) {
            const taskkill = join(process.env.SystemRoot, "System32", "taskkill.exe");
            execFileSync(taskkill, ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", timeout: 10_000 });
        } else {
            process.kill(-child.pid, "SIGKILL");
        }
    } catch {
        child.kill("SIGKILL");
    }
}

export function killAll() {
    for (const child of running) killTree(child);
}

// Runs a program to completion with a time limit; stdout and stderr are collected together.
export function runProcess(command, args, { cwd, timeoutMs = STEP_TIMEOUT_MS } = {}) {
    const env = { ...process.env };
    // Set by `node --test`; an inherited value would make a nested run report success wrongly.
    delete env.NODE_TEST_CONTEXT;
    // Set inside git hooks; git commands must act on `cwd`.
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;

    return new Promise((resolve) => {
        const chunks = [];
        let timedOut = false;
        let graceTimer;
        const child = spawn(command, args, {
            cwd,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            detached: !WINDOWS,
            windowsHide: true
        });
        running.add(child);
        const timer = setTimeout(() => {
            timedOut = true;
            killTree(child);
        }, timeoutMs);
        child.stdout.on("data", (chunk) => chunks.push(chunk));
        child.stderr.on("data", (chunk) => chunks.push(chunk));
        child.on("error", (error) => chunks.push(Buffer.from(`${error.message}\n`)));
        // A surviving descendant may keep the pipes open; do not wait for it.
        child.on("exit", () => {
            graceTimer = setTimeout(() => {
                child.stdout.destroy();
                child.stderr.destroy();
            }, 5000);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            clearTimeout(graceTimer);
            running.delete(child);
            let output = Buffer.concat(chunks).toString("utf8");
            if (timedOut) output += `\ntimed out after ${timeoutMs} ms`;
            resolve({ ok: code === 0 && !timedOut, output });
        });
    });
}

// Text of a tracked file, or null when it is binary or not a readable file.
function readText(path) {
    let stats;
    try {
        stats = lstatSync(path);
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
    if (stats.isSymbolicLink()) return readlinkSync(path);
    if (!stats.isFile()) return null;
    const bytes = readFileSync(path);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.toString("utf16le");
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return bytes.subarray(0, bytes.length & ~1).swap16().toString("utf16le");
    }
    return bytes.includes(0) ? null : bytes.toString("utf8");
}

function personalPathStep(root) {
    return {
        name: "personal paths",
        run: async () => {
            const git = findExecutable("git", { root });
            const listed = await runProcess(git, ["-c", "core.fsmonitor=false", "ls-files", "-z"], {
                cwd: root,
                timeoutMs: GIT_TIMEOUT_MS
            });
            if (!listed.ok) return listed;
            const found = [];
            for (const file of listed.output.split("\0")) {
                if (!file) continue;
                const text = readText(join(root, file));
                if (text === null) continue;
                // The matched text is not printed: it may contain a user name.
                for (const { line, kind } of findPersonalPaths(text)) found.push(`${file}:${line} ${kind}`);
            }
            return { ok: found.length === 0, output: found.join("\n") };
        }
    };
}

export function testStep(root) {
    return {
        name: "tests",
        run: async () => {
            const dir = join(root, "test");
            const files = existsSync(dir)
                ? readdirSync(dir, { recursive: true })
                      .filter((file) => file.endsWith(".test.mjs"))
                      .map((file) => join("test", file))
                : [];
            if (files.length === 0) return { ok: false, output: "no test files found under test/" };
            return runProcess(process.execPath, ["--test", ...files], { cwd: root });
        }
    };
}

// Warnings are printed but only errors fail. --self-hosted: the add-on updates itself through
// `update_url`, which addons.mozilla.org-hosted add-ons may not declare.
export function lintStep(root) {
    return {
        name: "web-ext lint",
        run: async () => {
            const entry = join(ROOT, "node_modules", "web-ext", "bin", "web-ext.js");
            if (!existsSync(entry)) return { ok: false, output: "web-ext is not installed; run: npm ci" };
            const source = join(root, "idownergo", "download-extension");
            return runProcess(
                process.execPath,
                [entry, "lint", "--source-dir", source, "--self-hosted", "--no-config-discovery"],
                { cwd: ROOT }
            );
        }
    };
}

const LEVELS = new Map([
    ["docs", [personalPathStep]],
    ["core", [personalPathStep, testStep]],
    ["full", [personalPathStep, testStep, lintStep]]
]);

export function stepsFor(level, root) {
    return LEVELS.get(level)?.map((step) => step(root));
}

async function runStep({ name, run }) {
    const start = Date.now();
    let result;
    try {
        result = await run();
    } catch (error) {
        result = { ok: false, output: error.message };
    }
    return { name, ...result, seconds: ((Date.now() - start) / 1000).toFixed(1) };
}

export async function main(argv, { root = ROOT, steps, log = console.log } = {}) {
    const selected = argv.length === 1 ? stepsFor(argv[0], root) : undefined;
    if (!selected) {
        log("usage: node scripts/check.mjs <docs|core|full>");
        return 2;
    }
    const results = await Promise.all((steps ?? selected).map(runStep));
    for (const { name, ok, output, seconds } of results) {
        log(`== ${ok ? "PASS" : "FAIL"} ${name} (${seconds}s)`);
        if (output.trim()) log(output.trimEnd());
    }
    return results.every((result) => result.ok) ? 0 : 1;
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
        process.on(signal, () => {
            killAll();
            process.exit(130);
        });
    }
    process.exitCode = await main(process.argv.slice(2));
}
