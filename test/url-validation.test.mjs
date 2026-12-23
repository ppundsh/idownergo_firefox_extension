import assert from "node:assert/strict";
import { test } from "node:test";

import { createFakeBrowser, loadScripts } from "./helpers/load-extension.mjs";

const { isLocalOrPrivateHost, validateMediaUrl } = loadScripts(["background.js"], { browser: createFakeBrowser() });

const REJECTED_HOSTS = {
    names: ["localhost", "LOCALHOST", "localhost.", "a.localhost", "a.b.localhost.", "printer.local", "printer.local."],
    "0/8": ["0.0.0.0", "0.255.255.255", "0"],
    "10/8": ["10.0.0.0", "10.255.255.255"],
    "100.64/10": ["100.64.0.0", "100.127.255.255"],
    "127/8": ["127.0.0.0", "127.0.0.1", "127.255.255.255"],
    "169.254/16": ["169.254.0.0", "169.254.255.255"],
    "172.16/12": ["172.16.0.0", "172.31.255.255"],
    "192.168/16": ["192.168.0.0", "192.168.255.255"],
    "other IPv4 notations": [
        "2130706433", // decimal
        "0x7f000001", // hexadecimal
        "0x7f.0.0.1",
        "017700000001", // octal
        "0177.0.0.1",
        "0300.0250.0.1",
        "127.1",
        "10.1",
        "127.0.0.1.",
        "0x7f000001.",
        "%31%32%37.0.0.1",
        "\uFF11\uFF12\uFF17.0.0.1" // full-width digits
    ],
    "more than one trailing dot": ["localhost..", "127.0.0.1..", "0x7f.1..", "example.com.."],
    "IPv6 loopback and unspecified": ["[::]", "[::1]", "[0:0:0:0:0:0:0:1]", "[0000::0001]"],
    "fc00::/7": ["[fc00::]", "[fd12:3456::1]", "[fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]"],
    "fe80::/10": ["[fe80::]", "[fe80::1]", "[febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff]"],
    "IPv4-mapped": [
        "[::ffff:0.0.0.0]",
        "[::ffff:10.0.0.1]",
        "[::ffff:100.64.0.1]",
        "[::ffff:127.0.0.1]",
        "[::ffff:7f00:1]",
        "[0:0:0:0:0:ffff:7f00:0001]",
        "[::ffff:169.254.1.1]",
        "[::ffff:172.31.255.255]",
        "[::ffff:192.168.1.1]"
    ]
};

const ACCEPTED_HOSTS = {
    "next to a blocked IPv4 range": [
        "1.0.0.0",
        "9.255.255.255",
        "11.0.0.0",
        "100.63.255.255",
        "100.128.0.0",
        "126.255.255.255",
        "128.0.0.0",
        "169.253.255.255",
        "169.255.0.0",
        "172.15.255.255",
        "172.32.0.0",
        "192.167.255.255",
        "192.169.0.0"
    ],
    "next to a blocked IPv6 range": [
        "[::2]",
        "[1::]",
        "[1::1]",
        "[fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff]",
        "[fe00::]",
        "[fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff]",
        "[fec0::]",
        "[2001:db8::7f00:1]",
        "[2001:db8:1:2:3:4:7f00:1]"
    ],
    "IPv4-mapped public address": ["[::ffff:8.8.8.8]", "[::ffff:172.32.0.0]", "[::ffff:100.63.255.255]"],
    "similar domain names": [
        "example.com",
        "example.com.",
        "10.example.com",
        "127.0.0.1.example.com",
        "192.168.example.com",
        "fc00.example.com",
        "fe80.example.com",
        "localhost.example.com",
        "local.example.com",
        "notlocalhost",
        "mylocal"
    ]
};

for (const [group, hosts] of Object.entries(REJECTED_HOSTS)) {
    test(`rejects local and private hosts: ${group}`, () => {
        for (const host of hosts) {
            for (const url of [`http://${host}/v`, `https://${host}:8443/v?q=1`]) {
                assert.equal(validateMediaUrl(url), null, url);
            }
        }
    });
}

for (const [group, hosts] of Object.entries(ACCEPTED_HOSTS)) {
    test(`accepts public hosts: ${group}`, () => {
        for (const host of hosts) {
            const url = `https://${host}/v?q=1`;
            assert.equal(validateMediaUrl(url), new URL(url).href, url);
        }
    });
}

// Called with the host name directly: some Firefox versions leave these unchanged, Node does not.
test("rejects numeric hosts that URL did not normalize", () => {
    const hosts = [
        "0x7f000001", "2130706433", "017700000001", "0", "0x", "0x7f.1", "127.1", "1.2.3", "1.2.3.4.5",
        "0177.0.0.1", "0x7f.0.0.1", "010.0.0.1", "8.8.8.0x8", "8.8.8.08", "256.8.8.8", "8..8.8", "example.1", "example.0x7f"
    ];
    for (const host of hosts) {
        assert.equal(isLocalOrPrivateHost(host), true, host);
        assert.equal(isLocalOrPrivateHost(`${host}.`), true, `${host}.`);
    }
});

test("accepts names that only resemble numeric hosts", () => {
    const hosts = [
        "8.8.8.8", "172.32.0.0", "example.com", "0xabc.example.com", "123.example.com", "1.2.3.4.com",
        "example.xn--p1ai", "xn--fiqs8s", "0xyz", "example.0xfg", "1a", "a1", "example.x0"
    ];
    for (const host of hosts) {
        assert.equal(isLocalOrPrivateHost(host), false, host);
        assert.equal(isLocalOrPrivateHost(`${host}.`), false, `${host}.`);
    }
});

test("accepts only http and https without credentials", () => {
    assert.equal(validateMediaUrl("http://example.com/"), "http://example.com/");
    for (const url of [
        "ftp://example.com/",
        "file:///C:/video.mp4",
        "javascript:alert(1)",
        "data:text/html,x",
        "about:addons",
        "moz-extension://id/page.html",
        "https://user@example.com/",
        "https://user:pw@example.com/"
    ]) {
        assert.equal(validateMediaUrl(url), null, url);
    }
});

test("malformed input returns null without throwing", () => {
    const inputs = [
        undefined, null, 0, NaN, true, {}, [], ["https://example.com/"], Symbol("x"), () => {},
        "", " ", "https://", "https:///", "http://[", "http://[::1", "http://[]/", "http://[:::1]/",
        "http://[::ffff:999.0.0.1]/", "http://[fe80::1%25eth0]/", "http://256.256.256.256/", "http://1.2.3.4.5/",
        "http://%00/", "http://%zz/", "//example.com/", "example.com", "https://example.com:99999/"
    ];
    for (const input of inputs) assert.equal(validateMediaUrl(input), null, String(input));
    for (let code = 0; code <= 0x20; code++) {
        const char = String.fromCharCode(code);
        assert.equal(validateMediaUrl(`https://example.com/${char}a`), null, `code ${code}`);
        assert.equal(validateMediaUrl(`${char}https://example.com/`), null, `code ${code}`);
    }
    assert.equal(validateMediaUrl("https://example.com/\u007F"), null);
});

test("the length limit is 2048 characters", () => {
    const base = "https://example.com/";
    const longest = base + "a".repeat(2048 - base.length);
    assert.equal(validateMediaUrl(longest), longest);
    assert.equal(validateMediaUrl(longest + "a"), null);
});

test("long and repetitive input is handled within the time limit", () => {
    const start = performance.now();
    for (const unit of [".", "a.", "1.", ":", "0:", "[", "%", "%31", "\uD800", "\u0301", "local.", "0x"]) {
        const fill = unit.repeat(Math.floor(2000 / unit.length));
        for (const url of [`http://${fill}`, `http://${fill}x/`, `http://[${fill}]/`, `http://a/${fill}`]) {
            const result = validateMediaUrl(url);
            assert.ok(result === null || URL.canParse(result), unit);
        }
    }
    assert.equal(validateMediaUrl("a".repeat(20_000_000)), null);
    assert.ok(performance.now() - start < 2000);
});
