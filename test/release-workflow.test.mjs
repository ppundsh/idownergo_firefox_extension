import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { ROOT, findExecutable, findPersonalPaths } from "../scripts/check.mjs";
import { parseWorkflow } from "./helpers/parse-workflow.mjs";

// The script tests start one process per case. The fixed limit keeps a small CI machine responsive;
// the time limit only ends a process that hangs.
const SCRIPT_CASES = { concurrency: 4 };
const PROCESS_TIMEOUT_MS = 180_000;

const read = (path) => readFileSync(join(ROOT, path), "utf8").replaceAll("\r\n", "\n");
const WORKFLOW = read(".github/workflows/release.yml");

const ACTIONS = ["checkout", "setup-node", "upload-artifact", "download-artifact"];
const USES = new RegExp(`^actions/(?:${ACTIONS.join("|")})@[0-9a-f]{40}$`);
const USES_LINE = /^ *(?:- +)?uses: +\S+@[0-9a-f]{40} +# v\d+\.\d+\.\d+$/;
const ATTACHMENTS = ["release/idownergo-firefox.xpi", "release/install_host.bat"];

// Returns every way in which the workflow breaks the rules. Keys that are not listed here are
// reported, so a new `if`, `continue-on-error`, `secrets` or trigger cannot go unnoticed.
function problemsOf(text) {
    const problems = [];
    const check = (ok, message) => ok || problems.push(message);
    const keys = (value, allowed, where) => {
        for (const key of Object.keys(value ?? {})) check(allowed.includes(key), `${where}: key ${key}`);
    };
    let workflow;
    try {
        workflow = parseWorkflow(text);
    } catch (error) {
        return [`not readable: ${error.message}`];
    }

    keys(workflow, ["name", "on", "permissions", "concurrency", "jobs"], "workflow");
    check(isDeepStrictEqual(workflow.on, { push: { tags: ["v*"] } }), "trigger");
    check(isDeepStrictEqual(workflow.permissions, { contents: "read" }), "top-level permissions");
    check(workflow.concurrency?.["cancel-in-progress"] === "false", "concurrency");

    const { build, publish } = workflow.jobs ?? {};
    check(isDeepStrictEqual(Object.keys(workflow.jobs ?? {}), ["build", "publish"]), "jobs");
    if (!Array.isArray(build?.steps) || !Array.isArray(publish?.steps)) return [...problems, "steps"];

    for (const [name, job] of Object.entries({ build, publish })) {
        keys(job, ["name", "needs", "runs-on", "timeout-minutes", "permissions", "outputs", "env", "steps"], name);
        check(/^[1-9]\d?$/.test(job["timeout-minutes"]), `${name}: timeout`);
        for (const step of job.steps) {
            keys(step, ["name", "id", "uses", "with", "shell", "env", "run"], `${name} step`);
            check(("uses" in step) !== ("run" in step), `${name}: step needs either uses or run`);
            if ("uses" in step) check(USES.test(step.uses), `action not pinned or not allowed: ${step.uses}`);
            if ("run" in step) check(!step.run.includes("${{"), `${name}: expression in run`);
        }
    }
    const allSteps = [...build.steps, ...publish.steps];
    const usesLines = text.split("\n").filter((line) => USES_LINE.test(line));
    check(usesLines.length === allSteps.filter((step) => step.uses).length, "action without version comment");
    check(!/\bsecrets\b/.test(text), "secrets");

    check(isDeepStrictEqual(build.permissions, { contents: "read" }), "build permissions");
    check(isDeepStrictEqual(publish.permissions, { contents: "write" }), "publish permissions");
    check(build["runs-on"] === "windows-latest", "build runner");
    check(publish.needs === "build", "publish needs build");

    // Verified files are uploaded before npm packages or tests run and could change them.
    const order = [
        ["checkout", (step) => step.uses?.startsWith("actions/checkout@")],
        ["tag signature", (step) => /\bverify-tag\b/.test(step.run) && step.run.includes("assets/release-approvers.pub")],
        ["setup-node", (step) => step.uses?.startsWith("actions/setup-node@")],
        ["verify-release", (step) => step.run === "node scripts/verify-release.mjs $env:TAG"],
        ["upload", (step) => step.uses?.startsWith("actions/upload-artifact@")],
        ["npm ci", (step) => step.run === "npm ci --ignore-scripts"],
        ["check", (step) => step.run === "node scripts/check.mjs full"]
    ];
    check(build.steps.length === order.length, "build: number of steps");
    order.forEach(([name, matches], index) => check(build.steps[index] && matches(build.steps[index]), `build: ${name}`));

    const checkout = build.steps[0]?.with;
    check(checkout?.["persist-credentials"] === "false", "persist-credentials");
    keys(checkout, ["persist-credentials"], "checkout");
    const upload = build.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
    check(isDeepStrictEqual(upload?.with?.path?.trim().split("\n"), ATTACHMENTS), "uploaded files");
    check(upload?.with?.["if-no-files-found"] === "error", "if-no-files-found");

    // The job that can write runs no project code: it only downloads and creates the draft.
    const [download, create, ...others] = publish.steps;
    check(others.length === 0, "publish: number of steps");
    check(download?.uses?.startsWith("actions/download-artifact@"), "publish: download");
    check(
        upload?.id && build.outputs?.["artifact-id"] === `\${{ steps.${upload.id}.outputs.artifact-id }}`,
        "artifact id output"
    );
    check(
        isDeepStrictEqual(download?.with, { "artifact-ids": "${{ needs.build.outputs.artifact-id }}", path: "release" }),
        "publish: only the uploaded artifact"
    );
    const commands = (create?.run ?? "").split("\n").filter((line) => /\bgh\b/.test(line));
    check(commands.length === 1 && /^gh release create /.test(commands[0]), "publish: gh command");
    for (const option of ["--draft", "--verify-tag", '--repo "$REPO"']) {
        check(commands[0]?.includes(` ${option} `), `publish: ${option}`);
    }
    return problems;
}

describe("release.yml", () => {
    test("follows the release rules", () => {
        assert.deepEqual(problemsOf(WORKFLOW), []);
    });

    test("other indentation, quoting and comments give the same result", () => {
        const variants = [
            WORKFLOW.replaceAll("\n", "\r\n"),
            WORKFLOW.replace(/^ {4}/gm, "       "),
            WORKFLOW.replace("      - 'v*'", "    - v*"),
            WORKFLOW.replace("contents: write", "contents: write   # comment"),
            WORKFLOW.replace("contents: write", "contents: 'write'"),
            WORKFLOW.replace("cancel-in-progress: false", 'cancel-in-progress: "false" # comment')
        ];
        for (const text of variants) {
            assert.notEqual(text, WORKFLOW);
            assert.deepEqual(parseWorkflow(text), parseWorkflow(WORKFLOW));
        }
    });

    // Each change breaks one rule and must be reported.
    const breaks = [
        ["a manual trigger", "    tags:\n", "    tags:\n      - '*'\n", /trigger/],
        ["workflow_dispatch", "\npermissions:\n", "  workflow_dispatch:\n\npermissions:\n", /trigger/],
        ["a branch trigger", "  push:\n", "  push:\n    branches:\n      - main\n", /trigger/],
        ["write access for all jobs", "permissions:\n  contents: read\n", "permissions:\n  contents: write\n", /top-level/],
        ["write-all", "permissions:\n  contents: read\n", "permissions: write-all\n", /top-level/],
        ["write access for build", "    permissions:\n      contents: read\n", "    permissions:\n      contents: write\n", /build permissions/],
        ["more access for publish", "      contents: write\n", "      contents: write\n      id-token: write\n", /publish permissions/],
        ["cancelling a run", "cancel-in-progress: false", "cancel-in-progress: true", /concurrency/],
        ["a tag instead of a SHA", /@[0-9a-f]{40} # v/, "@v7 # v", /not pinned/],
        ["a short SHA", /@([0-9a-f]{39})[0-9a-f] # v/, "@$1 # v", /not pinned/],
        ["no version comment", /(@[0-9a-f]{40}) # v\S+/, "$1", /version comment/],
        ["another action", "actions/setup-node@", "someone/setup-node@", /not allowed/],
        ["kept credentials", "persist-credentials: false", "persist-credentials: true", /persist-credentials/],
        ["an expression in run", "$env:TAG\n", "${{ github.ref_name }}\n", /expression in run/],
        ["a public release", " --draft ", " ", /--draft/],
        ["draft=false", " --draft ", " --draft=false ", /--draft/],
        ["no tag check", " --verify-tag ", " ", /--verify-tag/],
        ["no repository", ' --repo "$REPO" ', " ", /--repo/],
        ["another uploaded file", "            release/install_host.bat\n", "            release/install_host.bat\n            updates.json\n", /uploaded files/],
        ["a wildcard upload", "            release/install_host.bat\n", "            release/*\n", /uploaded files/],
        ["no time limit", /\n    timeout-minutes: \d+/, "", /timeout/],
        ["ignored failures", "run: npm ci --ignore-scripts", "run: npm ci --ignore-scripts\n        continue-on-error: true", /key continue-on-error/],
        ["a conditional job", "    needs: build\n", "    needs: build\n    if: always()\n", /key if/],
        ["publishing without build", "    needs: build\n", "", /needs build/],
        ["install scripts", "npm ci --ignore-scripts", "npm ci", /npm ci/],
        ["no tests", "node scripts/check.mjs full", "node scripts/check.mjs docs", /check/],
        ["no signature check", "verify-tag --raw", "show", /tag signature/],
        ["a secret", "GH_TOKEN: ${{ github.token }}", "GH_TOKEN: ${{ secrets.TOKEN }}", /secrets/],
        ["a flow mapping", "permissions:\n  contents: read\n", "permissions: { contents: write }\n", /not readable/],
        ["a duplicate key", "permissions:\n  contents: read\n", "permissions:\n  contents: read\n  contents: write\n", /not readable/],
        ["an anchor", "permissions:\n  contents: read\n", "permissions: &p\n  contents: read\n", /not readable/]
    ];
    for (const [name, from, to, expected] of breaks) {
        test(`${name} is reported`, () => {
            const text = WORKFLOW.replace(from, to);
            assert.notEqual(text, WORKFLOW, "the change was not applied");
            const problems = problemsOf(text);
            assert.ok(problems.some((problem) => expected.test(problem)), JSON.stringify(problems));
        });
    }

    test("uploading after npm packages or tests ran is reported", () => {
        const steps = WORKFLOW.split(/(?=\n      - )/);
        const index = steps.findIndex((step) => step.includes("npm ci"));
        const [npm] = steps.splice(index, 1);
        steps.splice(steps.findIndex((step) => step.includes("verify-release.mjs")), 0, npm);
        assert.ok(problemsOf(steps.join("")).includes("build: upload"));
    });
});

// Runs the script of the publish job with a stand-in for gh.
describe("publish script", SCRIPT_CASES, () => {
    let base;
    let bash;
    let script;
    before(() => {
        base = mkdtempSync(join(tmpdir(), "release-workflow-"));
        script = parseWorkflow(WORKFLOW).jobs.publish.steps[1].run;
        if (process.platform !== "win32") {
            bash = findExecutable("bash", { root: ROOT });
            return;
        }
        // The bash of Git for Windows; the one in System32 belongs to WSL.
        let dir = dirname(findExecutable("git", { root: ROOT }));
        while (!existsSync(join(dir, "bin", "bash.exe")) && dir !== dirname(dir)) dir = dirname(dir);
        bash = join(dir, "bin", "bash.exe");
    });
    after(() => rmSync(base, { recursive: true, force: true }));

    function publish({ files = ATTACHMENTS, folders = [], tag = "v1.2.0" } = {}) {
        const cwd = mkdtempSync(join(base, "case-"));
        mkdirSync(join(cwd, "release"));
        for (const folder of folders) mkdirSync(join(cwd, folder));
        for (const file of files) writeFileSync(join(cwd, file), "x");
        const program = `gh() { printf '%s\\n' "$@" > gh-args; }\n${script}`;
        const env = { ...process.env, TAG: tag, REPO: "owner/repo" };
        return new Promise((resolve) => {
            execFile(bash, ["--noprofile", "--norc", "-eo", "pipefail", "-c", program], { cwd, env, timeout: PROCESS_TIMEOUT_MS }, (error, stdout, stderr) => {
                const path = join(cwd, "gh-args");
                const args = existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1) : null;
                resolve({ code: error ? error.code : 0, args, output: stdout + stderr });
            });
        });
    }

    test("creates a draft with exactly the two files", async () => {
        const { code, args, output } = await publish();
        assert.equal(code, 0, output);
        assert.deepEqual(args, [
            "release", "create", "v1.2.0", "--repo", "owner/repo", "--draft", "--verify-tag",
            "--title", "iDownerGo Firefox Extension v1.2.0", "--notes", "", ...ATTACHMENTS
        ]);
    });

    const [xpi, bat] = ATTACHMENTS;
    const files = [
        { files: [] },
        { files: [xpi] },
        { files: [bat] },
        { files: [xpi, bat, "release/updates.json"] },
        { files: [xpi, bat, "release/.hidden"] },
        { files: [xpi, bat], folders: ["release/folder"] },
        { files: [xpi], folders: [bat] }
    ];
    const tags = ["", "v1.2", "v1.2.0-rc.1", "v01.2.0", "v1.2.0\n", "v1.2.0 --draft=false", "--help"];
    for (const options of [...files, ...tags.map((tag) => ({ tag }))]) {
        test(`creates nothing for ${JSON.stringify(options)}`, async () => {
            const result = await publish(options);
            assert.equal(result.code, 1, result.output);
            assert.equal(result.args, null);
        });
    }
});

// Absolute path of PowerShell 7. The Microsoft Store version is on PATH only as an app execution
// alias, which cannot be read like a file, so its link target is used.
function findPwsh() {
    try {
        return findExecutable("pwsh", { root: ROOT });
    } catch (error) {
        for (const dir of (process.env.PATH ?? "").split(delimiter)) {
            if (!isAbsolute(dir)) continue;
            const inRepo = relative(ROOT, dir);
            if (!inRepo.startsWith("..") && !isAbsolute(inRepo)) continue;
            try {
                return findExecutable("pwsh", { root: ROOT, pathEnv: dirname(readlinkSync(join(dir, "pwsh.exe"))) });
            } catch {
                // Not in this folder.
            }
        }
        throw error;
    }
}

// Runs the tag signature step unchanged in PowerShell. git, gpg and Invoke-WebRequest are replaced
// by functions. PowerShell looks up functions before files, also for a full path, so a function
// named like the gpg path in the script takes its place and the script needs no setting for tests.
describe("tag signature script", SCRIPT_CASES, () => {
    const COMMIT = "1".repeat(40);
    const APPROVER = "A".repeat(40);
    const OTHER = "B".repeat(40);
    const APPROVER_KEY = "AAAAC3approver";
    const VALID = (fingerprint) =>
        `[GNUPG:] VALIDSIG ${fingerprint} 2026-12-23 1797525850 0 4 0 22 10 00 ${"C".repeat(40)}`;
    const STATUS = ["[GNUPG:] NEWSIG", "[GNUPG:] GOODSIG 0123456789ABCDEF maintainer", VALID(APPROVER)];
    const GOOD = {
        fetch: 0,
        type: "tag",
        tagCommit: COMMIT,
        head: COMMIT,
        verify: 0,
        status: STATUS,
        keys: { [APPROVER]: `ssh-ed25519 ${APPROVER_KEY} openpgp:0x1`, [OTHER]: "ssh-ed25519 AAAAC3other openpgp:0x2" }
    };

    const STAND_INS = String.raw`
        $ErrorActionPreference = 'stop'
        $case = Get-Content -Raw case.json | ConvertFrom-Json -AsHashtable
        function Add-Call([string] $name, $arguments) { Add-Content calls.txt "$name $($arguments -join ' ')" }
        function git {
            Add-Call git $args
            $global:LASTEXITCODE = 0
            $line = $args -join ' '
            $tag = "refs/tags/$env:TAG"
            if ($line -ceq "fetch --force origin $($tag):$($tag)") { $global:LASTEXITCODE = $case.fetch }
            elseif ($line -ceq "cat-file -t $tag") { $case.type }
            elseif ($line -ceq "rev-parse --verify $tag^{commit}") { $case.tagCommit }
            elseif ($line -ceq 'rev-parse --verify HEAD') { $case.head }
            elseif ($line -ceq "-c gpg.program=$gpg verify-tag --raw $env:TAG") {
                # git writes the status lines to stderr, which PowerShell turns into error records.
                foreach ($text in $case.status) {
                    Write-Error -Message $text -ErrorAction Continue
                }
                $global:LASTEXITCODE = $case.verify
            }
            else { throw "unexpected git call: $line" }
        }
        function Invoke-WebRequest($Uri, $OutFile) {
            Add-Call web @($Uri, $OutFile)
            if ($Uri -cne 'https://github.com/owner.gpg') { throw "unexpected address: $Uri" }
        }
        Set-Item 'function:C:\Program Files\Git\usr\bin\gpg.exe' {
            Add-Call gpg $args
            $global:LASTEXITCODE = 0
            if ($args[1] -ceq '--import') { return }
            if ($args[0] -cne '--export-ssh-key' -or -not $args[1].EndsWith('!')) { throw "unexpected gpg call: $args" }
            $case.keys[$args[1].TrimEnd('!')]
        }
        . ./step.ps1
        if (Test-Path variable:LASTEXITCODE) { exit $LASTEXITCODE }
    `;

    let base;
    let pwsh;
    let script;
    before(() => {
        base = mkdtempSync(join(tmpdir(), "tag-signature-"));
        pwsh = findPwsh();
        script = parseWorkflow(WORKFLOW).jobs.build.steps[1].run;
    });
    after(() => rmSync(base, { recursive: true, force: true }));

    const APPROVERS = `# approvers\n\nopenpgp ssh-ed25519 ${APPROVER_KEY} openpgp:0x1\n`;

    function verify({ approvers = APPROVERS, ...changes } = {}, tag = "v1.2.0") {
        const cwd = mkdtempSync(join(base, "case-"));
        mkdirSync(join(cwd, "assets"));
        writeFileSync(join(cwd, "assets", "release-approvers.pub"), approvers);
        writeFileSync(join(cwd, "case.json"), JSON.stringify({ ...GOOD, ...changes }));
        writeFileSync(join(cwd, "step.ps1"), script);
        writeFileSync(join(cwd, "run.ps1"), STAND_INS);
        // GNUPGHOME: should a stand-in ever be bypassed, the real key ring is still not used.
        const env = { ...process.env, TAG: tag, OWNER: "owner", RUNNER_TEMP: cwd, GNUPGHOME: cwd, NO_COLOR: "1" };
        return new Promise((resolve) => {
            const args = ["-NoProfile", "-NonInteractive", "-Command", ". ./run.ps1"];
            execFile(pwsh, args, { cwd, env, timeout: PROCESS_TIMEOUT_MS }, (error, stdout, stderr) => {
                const calls = join(cwd, "calls.txt");
                resolve({
                    code: error ? error.code : 0,
                    // PowerShell wraps long messages.
                    output: (stdout + stderr).replace(/\s*\n[\s|]*/g, " "),
                    calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split(/\r?\n/) : []
                });
            });
        });
    }

    const accepted = [
        ["the signature of an approver", {}],
        ["the second approver, with other spacing", {
            approvers: `openpgp ssh-ed25519 AAAAC3first\r\nopenpgp  ssh-ed25519\t${APPROVER_KEY}\r\n`
        }],
        ["a user id that contains VALIDSIG and another fingerprint", {
            status: [STATUS[0], `[GNUPG:] GOODSIG 0123456789ABCDEF VALIDSIG ${OTHER} x`, VALID(APPROVER)]
        }]
    ];
    const rejected = [
        ["the signature of another key", { status: [VALID(OTHER)] }, /not a release approver/],
        ["a key that gpg cannot export", { keys: {} }, /cannot export the public key/],
        ["an empty export and an incomplete approver line", { keys: { [APPROVER]: " " }, approvers: "openpgp  \n" }, /cannot export the public key/],
        ["an export without a key value", { keys: { [APPROVER]: "ssh-ed25519" }, approvers: "openpgp ssh-ed25519 \n" }, /cannot export the public key/],
        ["an approver key that is commented out", {
            approvers: `# openpgp ssh-ed25519 ${APPROVER_KEY} openpgp:0x1\n#openpgp ssh-ed25519 ${APPROVER_KEY}\n`
        }, /not a release approver/],
        ["a key that is only the start of an approver key", { approvers: `openpgp ssh-ed25519 ${APPROVER_KEY}more openpgp:0x1\n` }, /not a release approver/],
        ["a key that only starts like an approver key", { approvers: "openpgp ssh-ed25519 AAAAC3app openpgp:0x1\n" }, /not a release approver/],
        ["a key value in other letter case", { approvers: `openpgp ssh-ed25519 ${APPROVER_KEY.toLowerCase()}\n` }, /not a release approver/],
        ["an approver line of another key type", { approvers: `openpgp ssh-rsa ${APPROVER_KEY}\n` }, /not a release approver/],
        ["an approver line that is not an OpenPGP key", { approvers: `software ssh-ed25519 ${APPROVER_KEY}\n` }, /not a release approver/],
        ["an approvers file without any key", { approvers: "# approvers\n\n" }, /not a release approver/],
        ["an empty approvers file", { approvers: "" }, /not a release approver/],
        ["a failed verify-tag", { verify: 1 }, /tag signature invalid/],
        ["no VALIDSIG line", { status: STATUS.slice(0, 2) }, /exactly one valid signature/],
        ["two VALIDSIG lines", { status: [VALID(APPROVER), VALID(OTHER)] }, /exactly one valid signature/],
        ["the same VALIDSIG line twice", { status: [VALID(APPROVER), VALID(APPROVER)] }, /exactly one valid signature/],
        ["a user id that claims to be an approver", {
            status: [STATUS[0], `[GNUPG:] GOODSIG 0123456789ABCDEF VALIDSIG ${APPROVER} x`, VALID(OTHER)]
        }, /not a release approver/],
        ["a user id with a whole status line", {
            status: [`[GNUPG:] GOODSIG 0123456789ABCDEF ${VALID(APPROVER)}`]
        }, /exactly one valid signature/],
        ["a fingerprint that is too long", { status: [VALID(`${APPROVER}A`)] }, /exactly one valid signature/],
        ["a tag on another commit", { tagCommit: "2".repeat(40) }, /not the commit that was checked out/],
        ["a tag without a commit", { tagCommit: null, head: null }, /not the commit that was checked out/],
        ["a lightweight tag", { type: "commit" }, /not an annotated tag/],
        ["a failed fetch", { fetch: 1 }, /cannot fetch tag/]
    ];

    const cases = [
        ...accepted.map(([name, changes]) => [`accepted: ${name}`, () => verify(changes), null]),
        ...rejected.map(([name, changes, expected]) => [`rejected: ${name}`, () => verify(changes), expected]),
        ...["v1.2", "v1.2.0-rc.1", "v01.2.0", "v1.2.0\n", "V1.2.0"].map((tag) => [
            `rejected: tag ${JSON.stringify(tag)}`, () => verify({}, tag), /must be vX\.Y\.Z/
        ])
    ];
    for (const [name, run, expected] of cases) {
        test(name, async () => {
            const { code, output, calls } = await run();
            if (expected) {
                assert.equal(code, 1, output);
                assert.match(output, expected);
                return;
            }
            assert.equal(code, 0, output);
            // The approver's signing key itself is exported ("!"), after the download was imported.
            assert.deepEqual(calls.filter((call) => !call.startsWith("git ")).map((call) => call.split(" ")[0]), ["web", "gpg", "gpg"]);
            assert.equal(calls.at(-1), `gpg --export-ssh-key ${APPROVER}!`);
        });
    }
});

describe("release files", () => {
    test("release-approvers.pub holds only YubiKey public keys", () => {
        const text = read("assets/release-approvers.pub");
        const keys = text.split("\n").filter((line) => line && !line.startsWith("#"));
        assert.ok(keys.length > 0);
        for (const key of keys) {
            assert.match(key, /^openpgp ssh-ed25519 [A-Za-z0-9+/]{68} openpgp:0x[0-9A-F]{16} \(YubiKey OpenPGP\)$/);
        }
        assert.doesNotMatch(text, /@/);
        assert.deepEqual(findPersonalPaths(text), []);
    });

    test("updates.json exists only in the repository root", () => {
        assert.ok(existsSync(join(ROOT, "updates.json")));
        assert.equal(existsSync(join(ROOT, "release", "updates.json")), false);
    });
});
