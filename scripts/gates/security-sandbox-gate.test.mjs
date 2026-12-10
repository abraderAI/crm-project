import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  isScannableSecurityPath,
  looksBinary,
  runSecuritySandboxGate,
  scanFileSecurity,
} from "./security-sandbox-gate.mjs";

// Self-tests never read a repo's real gates.config.json: they inject this config or write
// one into a temp dir.
function testConfig(overrides = {}) {
  return {
    schemaVersion: 1,
    xbrief: { sourcePrefixes: ["src/"], sourceExactFiles: [], nonSourceDirs: [] },
    docHygiene: { fixedDocFiles: ["README.md"], fixedDocDirs: [] },
    securitySandbox: { extraSkipDirs: [], generatedDirs: [], ...overrides },
    testIntegrity: { extraSkipDirs: [] },
  };
}

function withTmp(prefix, fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Fixture fragments are assembled at runtime so this file never contains a literal secret,
// sandbox escape pair, or CSP keyword.
const SCRIPTS = ["allow", "scripts"].join("-");
const SAME_ORIGIN = ["allow", "same", "origin"].join("-");
const UNSAFE_EVAL = `'${["unsafe", "eval"].join("-")}'`;
const PEM_RSA = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
const PEM_ENC = ["-----BEGIN ", "ENCRYPTED PRIVATE KEY-----"].join("");
const PEM_PGP = ["-----BEGIN ", "PGP PRIVATE KEY BLOCK-----"].join("");
const PEM_RSA_END = ["-----END ", "RSA PRIVATE KEY-----"].join("");
const PEM_BODY = "MIIEowIBAAKCAQEA7vQ2x9rT8uW5yZ1aB3cD4eF6gH7iJ8kL9mN0oP";
const LIVE_AWS = ["AKIA", "9X8Y7Z6W5V4U3T2S"].join("");
const LIVE_STRIPE = ["sk", "live", "Q9w8E7r6T5y4U3i2O1p0A9s8D7"].join("_");

const rules = (findings) => findings.map((f) => f.rule);

describe("security-sandbox-gate", () => {
  it("passes safe iframe sandbox and clean production source", () => {
    const safeTsx = [
      "export function Preview() {",
      `  return <iframe sandbox="${SCRIPTS}" srcDoc="<h1>hi</h1>" />;`,
      "}",
    ].join("\n");
    assert.deepEqual(scanFileSecurity("web/src/components/preview.tsx", safeTsx), []);
  });

  it("blocks committed private keys and live API tokens in production files", () => {
    const liveDeft = "deft_live_" + "9f8e7d6c5b4a39281726354453627180";
    const src = [PEM_RSA, `const token = "${liveDeft}";`, `const k = "${LIVE_STRIPE}";`].join("\n");
    assert.deepEqual(rules(scanFileSecurity("api/internal/foo/secret.go", src)), [
      "private-key-pem",
      "deft-live-token",
      "live-secret-key",
    ]);
  });

  it("scans every text file regardless of extension or name, skipping only lockfiles and binaries (SLizard: credentials.ini / config.txt / .rs / .vue)", () => {
    for (const target of [
      ".env",
      ".env.local",
      "deploy/.env.production",
      "certs/server.pem",
      "certs/tls.key",
      "Dockerfile",
      "docker/Dockerfile.prod",
      "keys/id_rsa",
      "config/credentials.ini",
      "config.txt",
      "credentials",
      "src/main.rs",
      "web/src/App.vue",
      "nginx.conf",
      "LICENSE",
    ]) {
      assert.equal(isScannableSecurityPath(target), true, `expected ${target} to be scannable`);
    }
    // Extensions alone never skip a file (SLizard round 4); only lockfiles are path-skipped.
    for (const ext of ["a/b.png", "c.mp4", "data/app.db", "firmware.bin", "doc.pdf"]) {
      assert.equal(isScannableSecurityPath(ext), true, ext);
    }
    for (const skipped of ["package-lock.json", "web/pnpm-lock.yaml", "yarn.lock", "go.sum"]) {
      assert.equal(isScannableSecurityPath(skipped), false, `expected ${skipped} to be skipped`);
    }

    withTmp("gate-sec-ext-", (tmp) => {
      fs.mkdirSync(path.join(tmp, "config"));
      fs.mkdirSync(path.join(tmp, "src"));
      fs.writeFileSync(path.join(tmp, "config/credentials.ini"), `[default]\naws_access_key_id = ${LIVE_AWS}\n`);
      fs.writeFileSync(path.join(tmp, "config.txt"), `${PEM_RSA}\n${PEM_BODY}\n`);
      fs.writeFileSync(path.join(tmp, "src/main.rs"), `const K: &str = "${LIVE_STRIPE}";\n`);
      fs.writeFileSync(
        path.join(tmp, "src/App.vue"),
        `<template>\n  <iframe sandbox="${SCRIPTS} ${SAME_ORIGIN}" />\n</template>\n`,
      );
      // Binary content (NUL byte) with a token-looking payload is skipped, not scanned.
      fs.writeFileSync(path.join(tmp, "blob.dat"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(LIVE_AWS)]));
      // Lockfile integrity hashes are never scanned.
      fs.writeFileSync(path.join(tmp, "package-lock.json"), `{"x":"${LIVE_AWS}"}\n`);

      const res = runSecuritySandboxGate(tmp, { config: testConfig() });
      assert.equal(res.ok, false);
      assert.deepEqual(res.findings.map((f) => [f.file, f.rule]).sort(), [
        ["config.txt", "private-key-pem"],
        ["config/credentials.ini", "aws-access-key"],
        ["src/App.vue", "iframe-sandbox-escape"],
        ["src/main.rs", "live-secret-key"],
      ]);
      assert.equal(res.scannedCount, 4);
    });
  });

  it("blocks real live tokens across tests, E2E, fixtures, and docs while allowing deterministic placeholders", () => {
    const placeholder = `const tok = "deft_live_${"1234567890abcdef".repeat(2)}";`;
    assert.deepEqual(scanFileSecurity("web/src/lib/auth.test.ts", placeholder), []);

    const liveWithTestSubstr = `const k = "${["sk", "live", "test9K8m7N6p5Q4r3S2t1U0v9W8x"].join("_")}";`;
    assert.equal(scanFileSecurity("web/src/lib/auth.test.ts", liveWithTestSubstr)[0].rule, "live-secret-key");

    const liveWithFakeSubstr = `const g = "${["ghp", "fake9K8m7N6p5Q4r3S2t1U0v9W8x7Y6z5A4b"].join("_")}";`;
    assert.equal(scanFileSecurity("docs/setup.md", liveWithFakeSubstr)[0].rule, "github-pat");

    const sameLineBypass = `const a = "${["AKIA", "EXAMPLE123456789"].join("")}", b = "${LIVE_AWS}";`;
    const findings = scanFileSecurity("web/e2e/auth.spec.ts", sameLineBypass);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, "aws-access-key");
  });

  it("flags PEM blocks with bodies in docs while allowing prose and placeholders", () => {
    const proseDoc = `The parser accepts both PKCS#1 (\`${PEM_RSA}\`) and PKCS#8 blocks.\n\n---\n`;
    assert.deepEqual(scanFileSecurity("docs/guide.md", proseDoc), []);

    const leakedDoc = ["```", PEM_RSA, PEM_BODY, PEM_RSA_END, "```"].join("\n");
    assert.deepEqual(rules(scanFileSecurity("docs/leaked.md", leakedDoc)), ["private-key-pem"]);

    const placeholderDoc = ["```", PEM_RSA, "x".repeat(40), PEM_RSA_END, "```"].join("\n");
    assert.deepEqual(scanFileSecurity("docs/example.md", placeholderDoc), []);
  });

  it("flags a real PEM key body in unit-test paths unless annotated pem-ok, and allows header-only mentions (SLizard round 2: PEM allowed wholesale in tests)", () => {
    const keyInTest = ["const KEY = `", PEM_RSA, PEM_BODY, PEM_RSA_END, "`;"].join("\n");
    for (const p of ["api/internal/auth/key_test.go", "web/src/lib/sign.test.ts", "tests/fixtures/key.js", "tests/test_sign.py"]) {
      assert.deepEqual(rules(scanFileSecurity(p, keyInTest)), ["private-key-pem"], p);
    }
    const inlineEscaped = `const KEY = "${PEM_RSA}\\n${PEM_BODY}\\n${PEM_RSA_END}";`;
    assert.deepEqual(rules(scanFileSecurity("web/src/lib/sign.test.ts", inlineEscaped)), ["private-key-pem"]);

    // Negative: header-only assertions, placeholder bodies, and annotated synthetic keys.
    const headerOnly = `expect(pem.startsWith("${PEM_RSA}")).toBe(true);`;
    assert.deepEqual(scanFileSecurity("web/src/lib/sign.test.ts", headerOnly), []);
    const placeholder = ["const KEY = `", PEM_RSA, "x".repeat(40), PEM_RSA_END, "`;"].join("\n");
    assert.deepEqual(scanFileSecurity("web/src/lib/sign.test.ts", placeholder), []);
    const annotated = ["// pem-ok: synthetic key generated for this test, never deployed", `const key = \`${PEM_RSA}`, PEM_BODY, `${PEM_RSA_END}\``].join("\n");
    assert.deepEqual(scanFileSecurity("api/internal/auth/key_test.go", annotated), []);
    // An annotation two lines above the header does not count.
    assert.deepEqual(rules(scanFileSecurity("api/internal/auth/key_test.go", annotated.replace("\n", "\n\n"))), ["private-key-pem"]);
    const annotatedSameLine = [`const KEY = \`${PEM_RSA}\` + // pem-ok: synthetic test key`, PEM_BODY, PEM_RSA_END].join("\n");
    assert.deepEqual(scanFileSecurity("web/src/lib/sign.test.ts", annotatedSameLine), []);
    // The annotation never exempts production source or key files.
    assert.deepEqual(rules(scanFileSecurity("web/src/lib/sign.ts", annotatedSameLine)), ["private-key-pem"]);
    assert.deepEqual(rules(scanFileSecurity("tests/fixtures/server.key", annotatedSameLine)), ["private-key-pem"]);
  });

  it("handles PEM boundaries: encrypted headers + blank line, decorated body lines, prefixed END markers, and new key types (SLizard: PEM boundary)", () => {
    // RFC 1421 encrypted PEM: header fields, then a BLANK line, then the body.
    const encrypted = [
      PEM_RSA,
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,9F3B2C1D4E5F60718293A4B5C6D7E8F9",
      "",
      PEM_BODY,
      PEM_RSA_END,
    ].join("\n");
    assert.deepEqual(rules(scanFileSecurity("docs/encrypted.md", encrypted)), ["private-key-pem"]);

    // Quoted/concatenated body lines in a doc code sample.
    const quoted = [`const key = "${PEM_RSA}\\n" +`, `  "${PEM_BODY}\\n" +`, `  "${PEM_RSA_END}";`].join("\n");
    assert.deepEqual(rules(scanFileSecurity("docs/sample.md", quoted)), ["private-key-pem"]);

    // Blockquoted key in markdown.
    const blockquoted = [`> ${PEM_RSA}`, `> ${PEM_BODY}`, `> ${PEM_RSA_END}`].join("\n");
    assert.deepEqual(rules(scanFileSecurity("docs/quote.md", blockquoted)), ["private-key-pem"]);

    // END marker with a prefix immediately after the header: no body, so no finding.
    const emptyBlock = [`> ${PEM_RSA}`, `> ${PEM_RSA_END}`, `> ${PEM_BODY}`].join("\n");
    assert.deepEqual(scanFileSecurity("docs/empty.md", emptyBlock), []);

    // ENCRYPTED PRIVATE KEY and PGP PRIVATE KEY BLOCK headers are detected in source.
    assert.deepEqual(rules(scanFileSecurity("src/a.ts", `const k = \`${PEM_ENC}\`;`)), ["private-key-pem"]);
    assert.deepEqual(rules(scanFileSecurity("src/b.ts", `const k = \`${PEM_PGP}\`;`)), ["private-key-pem"]);
  });

  it("detects iframe sandbox escapes across attributes, constants, setAttribute, and inline comments", () => {
    const cases = [
      `  return <iframe sandbox="${SCRIPTS} ${SAME_ORIGIN}" />;`,
      `/* benign */ <iframe sandbox="${SCRIPTS} ${SAME_ORIGIN}" />`,
      `<iframe SANDBOX={"${SCRIPTS} ${SAME_ORIGIN}"} />`,
      `export const VISAGE_DECK_SANDBOX = "${SCRIPTS} ${SAME_ORIGIN}";`,
      `iframe.setAttribute("sandbox", "${SCRIPTS} ${SAME_ORIGIN}");`,
    ];
    for (const src of cases) {
      assert.deepEqual(rules(scanFileSecurity("web/src/components/frame.tsx", src)), ["iframe-sandbox-escape"], src);
    }

    const audited = [
      "  // sandbox-ok: cross-origin third-party URL only, never srcDoc",
      `  return <iframe sandbox="${SCRIPTS} ${SAME_ORIGIN}" src={url} />;`,
    ].join("\n");
    assert.deepEqual(scanFileSecurity("web/src/components/external.tsx", audited), []);
    const blockAudited = `/* sandbox-ok: external widget */ iframe.setAttribute("sandbox", "${SCRIPTS} ${SAME_ORIGIN}");`;
    assert.deepEqual(scanFileSecurity("web/src/components/external.ts", blockAudited), []);

    const templateWithGlobs = [
      "const html = `",
      "  /api/*",
      `  <iframe sandbox="${SCRIPTS} ${SAME_ORIGIN}" />`,
      "`;",
    ].join("\n");
    assert.deepEqual(rules(scanFileSecurity("web/src/components/tmpl.ts", templateWithGlobs)), ["iframe-sandbox-escape"]);
  });

  it("detects split and property-based sandbox assignments, and allows the safe single token (SLizard: split/property sandbox)", () => {
    const splitJsx = ["<iframe", `  sandbox="${SCRIPTS}`, `           ${SAME_ORIGIN}"`, "/>"].join("\n");
    assert.deepEqual(rules(scanFileSecurity("web/src/a.tsx", splitJsx)), ["iframe-sandbox-escape"]);

    const tokenList = [`frame.sandbox.add("${SCRIPTS}");`, `frame.sandbox.add("${SAME_ORIGIN}");`].join("\n");
    assert.deepEqual(rules(scanFileSecurity("web/src/b.ts", tokenList)), ["iframe-sandbox-escape"]);

    const valueProp = `frame.sandbox.value = ["${SCRIPTS}", "${SAME_ORIGIN}"].join(" ");`;
    assert.deepEqual(rules(scanFileSecurity("web/src/c.ts", valueProp)), ["iframe-sandbox-escape"]);

    const concat = [`const s = "${SCRIPTS} " +`, `  "${SAME_ORIGIN}";`, "el.sandbox = s;"].join("\n");
    assert.deepEqual(rules(scanFileSecurity("web/src/d.js", concat)), ["iframe-sandbox-escape"]);

    const htmlFile = `<!doctype html>\n<iframe\n  sandbox="${SCRIPTS} ${SAME_ORIGIN}"\n  src="/x"></iframe>\n`;
    assert.deepEqual(rules(scanFileSecurity("public/embed.html", htmlFile)), ["iframe-sandbox-escape"]);

    // Annotation on the partner token line covers a split value.
    const annotatedSplit = [`frame.sandbox.add("${SCRIPTS}"); // sandbox-ok: trusted same-origin admin preview`, `frame.sandbox.add("${SAME_ORIGIN}");`].join("\n");
    assert.deepEqual(scanFileSecurity("web/src/e.ts", annotatedSplit), []);

    // Negative: one token only, tokens only in comments, tokens far apart, tests and docs.
    assert.deepEqual(scanFileSecurity("web/src/f.ts", `frame.sandbox.add("${SCRIPTS}");`), []);
    assert.deepEqual(scanFileSecurity("web/src/g.ts", `// never ${SCRIPTS} with ${SAME_ORIGIN}\nconst x = 1;`), []);
    const farApart = [`const a = "${SCRIPTS}";`, ...Array(12).fill("const filler = 0;"), `const b = "${SAME_ORIGIN}";`].join("\n");
    assert.deepEqual(scanFileSecurity("web/src/h.ts", farApart), []);
    assert.deepEqual(scanFileSecurity("web/src/h.test.ts", tokenList), []);
    assert.deepEqual(scanFileSecurity("docs/sandbox.md", tokenList), []);
  });

  it("honors sandbox-ok / csp-ok / pem-ok only in real comments, never inside string literals (SLizard round 3)", () => {
    // Positive (finding stays): the marker text sits inside a string on the same or previous line.
    const inString = [
      [`const note = "// sandbox-ok: looks like a comment"; el.sandbox = "${SCRIPTS} ${SAME_ORIGIN}";`, "web/src/a.ts", "iframe-sandbox-escape"],
      [`const note = "/* csp-ok: fake */";\nconst csp = [${UNSAFE_EVAL}];`, "web/src/b.ts", "csp-unsafe-eval"],
      [`const t = \`# csp-ok: fake\`; const csp = [${UNSAFE_EVAL}];`, "web/src/c.ts", "csp-unsafe-eval"],
      [`const h = '<!-- sandbox-ok: fake -->'; f.sandbox = "${SCRIPTS} ${SAME_ORIGIN}";`, "web/src/d.ts", "iframe-sandbox-escape"],
      [`policy: "# csp-ok: fake ${UNSAFE_EVAL}"`, "deploy/policy.yml", "csp-unsafe-eval"],
      [`const KEY = "// pem-ok: fake";\nconst k = \`${PEM_RSA}\n${PEM_BODY}\n${PEM_RSA_END}\`;`, "web/src/sign.test.ts", "private-key-pem"],
    ];
    for (const [src, file, rule] of inString) {
      assert.deepEqual(rules(scanFileSecurity(file, src)), [rule], src);
    }
    // A marker inside a multi-line template literal is string content, not a comment.
    const templ = ["const html = `", "  // sandbox-ok: not a comment here", `  <iframe sandbox="${SCRIPTS} ${SAME_ORIGIN}">`, "`;"].join("\n");
    assert.deepEqual(rules(scanFileSecurity("web/src/e.ts", templ)), ["iframe-sandbox-escape"]);

    // Negative (exempt): line, block, trailing, HTML and hash comments.
    const ok = [
      [`// sandbox-ok: trusted admin preview\nel.sandbox = "${SCRIPTS} ${SAME_ORIGIN}";`, "web/src/f.ts"],
      [`el.sandbox = "${SCRIPTS} ${SAME_ORIGIN}"; /* sandbox-ok: trusted */`, "web/src/g.ts"],
      [`const csp = [${UNSAFE_EVAL}]; // csp-ok: accepted risk #857`, "web/src/h.ts"],
      [`<!-- sandbox-ok: third-party widget -->\n<iframe sandbox="${SCRIPTS} ${SAME_ORIGIN}" src="https://x"></iframe>`, "public/i.html"],
      [`# csp-ok: legacy policy\npolicy: "${UNSAFE_EVAL}"`, "deploy/policy.yml"],
      [`/*\n * Accepted risk.\n * csp-ok: documented in docs/security.md */\nconst csp = [${UNSAFE_EVAL}];`, "web/src/j.ts"],
    ];
    for (const [src, file] of ok) {
      assert.deepEqual(scanFileSecurity(file, src), [], src);
    }
  });

  it("lexes regex literals and scheme:// URLs so neither hides later code (SLizard round 4)", () => {
    const csp = `const policy = [${UNSAFE_EVAL}];`;
    const frame = `el.sandbox = "${SCRIPTS} ${SAME_ORIGIN}";`;
    for (const [hider, file] of [
      ["const re = /a\\/*b/;", "web/src/a.ts"],
      ["const re = /[/*]/g;", "web/src/b.ts"],
      ["if (/^\\/\\*/.test(s)) n++;", "web/src/c.js"],
      ["const q = /'/; const r = /\"/;", "web/src/d.ts"],
      ["return /x\\/*/.exec(s);", "web/src/e.ts"],
    ]) {
      assert.deepEqual(rules(scanFileSecurity(file, [hider, csp].join("\n"))), ["csp-unsafe-eval"], hider);
      assert.deepEqual(rules(scanFileSecurity(file, `${hider} ${frame}`)), ["iframe-sandbox-escape"], hider);
    }
    for (const [hider, file] of [
      ["<p>Docs at https://example.dev/guide</p>", "web/src/Help.tsx"],
      ["<p>Docs at https://example.dev/guide</p>", "public/help.html"],
      ['background: url(https://cdn.example.dev/a.png);', "web/src/a.css"],
    ]) {
      assert.deepEqual(rules(scanFileSecurity(file, `${hider} <iframe sandbox="${SCRIPTS} ${SAME_ORIGIN}"></iframe>`)), ["iframe-sandbox-escape"], hider);
    }
    // Negative: division is not a regex, and real comments still hide their text.
    assert.deepEqual(scanFileSecurity("web/src/f.ts", `const r = a / b; // mentions ${UNSAFE_EVAL}`), []);
    assert.deepEqual(scanFileSecurity("web/src/g.ts", `const r = a / b / c; /* ${UNSAFE_EVAL} */`), []);
    assert.deepEqual(scanFileSecurity("web/src/h.ts", `x = 1; // see https://x.dev and ${UNSAFE_EVAL}`), []);
  });

  it("detects binaries by content, not extension: text files with binary extensions are scanned (SLizard round 4)", () => {
    withTmp("gate-sec-bin-", (tmp) => {
      const secret = `token = "${LIVE_STRIPE}"\n`;
      fs.mkdirSync(path.join(tmp, "data"));
      fs.writeFileSync(path.join(tmp, "data/app.db"), secret); // text with a binary extension
      fs.writeFileSync(path.join(tmp, "data/notes.pdf"), `%PDF-1.4 ${secret}`); // valid UTF-8
      fs.writeFileSync(path.join(tmp, "data/firmware.bin"), secret);
      // Real binaries: NUL bytes, or invalid UTF-8 under a binary extension.
      fs.writeFileSync(path.join(tmp, "data/logo.png"), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), Buffer.from(secret)]));
      fs.writeFileSync(path.join(tmp, "data/scan.pdf"), Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from([0xff, 0xfe, 0xc3, 0x28]), Buffer.from(secret)]));
      const res = runSecuritySandboxGate(tmp, { config: testConfig() });
      assert.deepEqual(res.findings.map((f) => [f.file, f.rule]).sort(), [
        ["data/app.db", "live-secret-key"],
        ["data/firmware.bin", "live-secret-key"],
        ["data/notes.pdf", "live-secret-key"],
      ]);
    });
    // A UTF-8 character split at the 8 KiB sniff boundary is not "invalid".
    const head = Buffer.concat([Buffer.alloc(10, 0x61), Buffer.from("é").subarray(0, 1)]);
    assert.equal(looksBinary(head, true, true), false);
    assert.equal(looksBinary(head, true, false), true);
    assert.equal(looksBinary(Buffer.from([0x61, 0]), false, false), true);
  });

  it("pairs sandbox tokens only within the window and reports each pairing line once (SLizard round 2: stale partner index)", () => {
    const filler = (n) => Array(n).fill("const filler = 0;");
    // A same-origin token far behind does not pair with a later scripts token, and a later
    // pair within the window is reported once, on the line that completes it.
    const staleThenPair = [
      `const a = "${SAME_ORIGIN}";`, // line 1
      ...filler(15), // lines 2-16
      `const b = "${SCRIPTS}";`, // line 17: partner at line 1 is outside the window
      ...filler(3), // lines 18-20
      `const c = "${SAME_ORIGIN}";`, // line 21: pairs with line 17
    ].join("\n");
    assert.deepEqual(
      scanFileSecurity("web/src/pair.ts", staleThenPair).map((f) => [f.line, f.rule]),
      [[21, "iframe-sandbox-escape"]],
    );
    // Both tokens on one line: exactly one finding.
    const sameLine = `el.sandbox = "${SCRIPTS} ${SAME_ORIGIN}";`;
    assert.equal(scanFileSecurity("web/src/pair2.ts", sameLine).length, 1);
    // Window edge: 11 lines apart pairs, 12 lines apart does not.
    const at = (gap) => [`const a = "${SCRIPTS}";`, ...filler(gap - 1), `const b = "${SAME_ORIGIN}";`].join("\n");
    assert.equal(scanFileSecurity("web/src/edge.ts", at(11)).length, 1);
    assert.equal(scanFileSecurity("web/src/edge.ts", at(12)).length, 0);
  });

  it("flags every quoted unsafe-eval keyword in source whatever its context position (SLizard: backward-only CSP context)", () => {
    const backward = `const csp = "default-src 'self'; script-src 'self' ${UNSAFE_EVAL}";`;
    assert.deepEqual(rules(scanFileSecurity("web/src/middleware.ts", backward)), ["csp-unsafe-eval"]);

    const upper = `const csp = "script-src 'self' ${UNSAFE_EVAL.toUpperCase()}";`;
    assert.deepEqual(rules(scanFileSecurity("web/src/middleware.ts", upper)), ["csp-unsafe-eval"]);

    // Context AFTER the keyword (old gate only looked backward).
    const forward = [`const sources = ["'self'", ${JSON.stringify(UNSAFE_EVAL)}];`, "", "export const header = `script-src ${sources.join(\" \")}`;"].join("\n");
    assert.deepEqual(rules(scanFileSecurity("web/src/csp.ts", forward)), ["csp-unsafe-eval"]);

    // camelCase helmet directives (no "script-src"/"csp" text anywhere).
    const helmet = ["contentSecurityPolicy: {", "  directives: {", "    scriptSrc: [", `      "'self'", "${UNSAFE_EVAL}",`, "    ],", "  },", "},"].join("\n");
    assert.deepEqual(rules(scanFileSecurity("server/index.mjs", helmet)), ["csp-unsafe-eval"]);

    // Context far outside any window, or in another file entirely.
    const farContext = [`export const EVAL_SOURCE = ${JSON.stringify(UNSAFE_EVAL)};`, ...Array(40).fill("const y = 0;")].join("\n");
    assert.deepEqual(rules(scanFileSecurity("web/src/sources.ts", farContext)), ["csp-unsafe-eval"]);

    // Non-JS config files are checked raw (no `//` stripping that would hide the keyword after a URL).
    const nginx = `add_header Content-Security-Policy "default-src https://cdn.example.com ${UNSAFE_EVAL}";`;
    assert.deepEqual(rules(scanFileSecurity("deploy/nginx.conf", nginx)), ["csp-unsafe-eval"]);
    const yaml = `csp: script-src https://cdn.example.com ${UNSAFE_EVAL}`;
    assert.deepEqual(rules(scanFileSecurity("deploy/values.yaml", yaml)), ["csp-unsafe-eval"]);

    // Escapes and negatives.
    const annotated = `// csp-ok: dev server only (HMR needs eval)\nconst DEV_CSP = "script-src ${UNSAFE_EVAL}";`;
    assert.deepEqual(scanFileSecurity("web/src/dev.ts", annotated), []);
    const hashAnnotated = `# csp-ok: legacy widget host, tracked in XB-9\ncsp: "script-src ${UNSAFE_EVAL}"`;
    assert.deepEqual(scanFileSecurity("deploy/values.yaml", hashAnnotated), []);
    const wasm = `const csp = "script-src 'self' '${["wasm", "unsafe", "eval"].join("-")}'";`;
    assert.deepEqual(scanFileSecurity("web/src/wasm.ts", wasm), []);
    assert.deepEqual(scanFileSecurity("web/src/note.ts", `// avoid ${UNSAFE_EVAL} in CSP\nconst z = 1;`), []);
    assert.deepEqual(scanFileSecurity("web/src/csp.test.ts", backward), []);
    assert.deepEqual(scanFileSecurity("docs/security.md", backward), []);
  });

  it("scans symlinked files and directories inside the repo and fails closed on dangling or escaping symlinks (symlink bypass)", () => {
    withTmp("gate-sec-link-", (tmp) => {
      fs.mkdirSync(path.join(tmp, "real"));
      fs.writeFileSync(path.join(tmp, "real/clean.txt"), "hello\n");
      fs.writeFileSync(path.join(tmp, "real/secret.cfg"), `TOKEN=${LIVE_AWS}\n`);
      fs.mkdirSync(path.join(tmp, "src"));
      fs.symlinkSync("../real/secret.cfg", path.join(tmp, "src/linked.env"));
      const okRes = runSecuritySandboxGate(tmp, { config: testConfig() });
      assert.deepEqual(okRes.findings.map((f) => [f.file, f.rule]).sort(), [
        ["real/secret.cfg", "aws-access-key"],
        ["src/linked.env", "aws-access-key"],
      ]);

      fs.rmSync(path.join(tmp, "real/secret.cfg"));
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "gate-sec-outside-"));
      try {
        fs.writeFileSync(path.join(outside, "x.txt"), "outside\n");
        fs.symlinkSync(path.join(outside, "x.txt"), path.join(tmp, "src/escape.txt"));
        fs.symlinkSync(outside, path.join(tmp, "src/escape-dir"));
        fs.symlinkSync("../real", path.join(tmp, "src/realdir"));
        const res = runSecuritySandboxGate(tmp, { config: testConfig() });
        assert.equal(res.ok, false);
        assert.deepEqual(res.findings.map((f) => [f.file, f.rule]).sort(), [
          ["src/escape-dir", "symlink-escape"],
          ["src/escape.txt", "symlink-escape"],
          ["src/linked.env", "broken-symlink"],
        ]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  it("fails closed on missing or malformed gates.config.json and honors extraSkipDirs / generatedDirs", () => {
    withTmp("gate-sec-cfg-", (tmp) => {
      fs.writeFileSync(path.join(tmp, "a.ts"), "export const a = 1;\n");
      const missing = runSecuritySandboxGate(tmp);
      assert.equal(missing.ok, false);
      assert.equal(missing.findings[0].rule, "gates-config-invalid");

      fs.mkdirSync(path.join(tmp, "scripts/gates"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "scripts/gates/gates.config.json"), "{ not json");
      assert.equal(runSecuritySandboxGate(tmp).findings[0].rule, "gates-config-invalid");
      assert.equal(
        runSecuritySandboxGate(tmp, { config: testConfig({ extraSkipDirs: ["../etc"] }) }).findings[0].rule,
        "gates-config-invalid",
      );

      fs.writeFileSync(path.join(tmp, "scripts/gates/gates.config.json"), JSON.stringify(testConfig()));
      assert.equal(runSecuritySandboxGate(tmp).ok, true);

      fs.mkdirSync(path.join(tmp, "data"));
      fs.writeFileSync(path.join(tmp, "data/runtime.json"), `{"k":"${LIVE_AWS}"}\n`);
      fs.mkdirSync(path.join(tmp, "dist-app"));
      fs.writeFileSync(path.join(tmp, "dist-app/bundle.js"), `var c="script-src ${UNSAFE_EVAL}";var k="${LIVE_STRIPE}";\n`);

      const strict = runSecuritySandboxGate(tmp, { config: testConfig() });
      assert.deepEqual(strict.findings.map((f) => [f.file, f.rule]).sort(), [
        ["data/runtime.json", "aws-access-key"],
        ["dist-app/bundle.js", "csp-unsafe-eval"],
        ["dist-app/bundle.js", "live-secret-key"],
      ]);

      // extraSkipDirs skips a repo-relative dir; generatedDirs keeps secret rules but drops source rules.
      const tuned = runSecuritySandboxGate(tmp, {
        config: testConfig({ extraSkipDirs: ["data"], generatedDirs: ["dist-app"] }),
      });
      assert.deepEqual(tuned.findings.map((f) => [f.file, f.rule]), [["dist-app/bundle.js", "live-secret-key"]]);
    });
  });

  it("refuses explicit targets outside the repository root, also via symlink, without reading them (SLizard round 2: absolute targets)", () => {
    withTmp("gate-sec-out-", (outside) => {
      fs.writeFileSync(path.join(outside, "leak.ts"), `const k = "${LIVE_STRIPE}";\n`);
      withTmp("gate-sec-root-", (tmp) => {
        fs.mkdirSync(path.join(tmp, "src"));
        fs.writeFileSync(path.join(tmp, "src/ok.ts"), "export const ok = 1;\n");
        fs.symlinkSync(path.join(outside, "leak.ts"), path.join(tmp, "src/link.ts"));
        const run = (files) => runSecuritySandboxGate(tmp, { config: testConfig(), files });

        const absOutside = run([path.join(outside, "leak.ts")]);
        assert.deepEqual(rules(absOutside.findings), ["target-outside-root"]);
        assert.equal(absOutside.scannedCount, 0);
        assert.deepEqual(rules(run(["../" + path.basename(outside) + "/leak.ts"]).findings), ["target-outside-root"]);
        assert.deepEqual(rules(run(["src/../../x.ts"]).findings), ["target-outside-root"]);
        assert.deepEqual(rules(run(["src/link.ts"]).findings), ["symlink-escape"]);

        // Negative: in-root relative, absolute (also via the real path), and ./-prefixed targets scan normally.
        for (const files of [["src/ok.ts"], [path.join(tmp, "src/ok.ts")], [path.join(fs.realpathSync(tmp), "src/ok.ts")], ["./src/ok.ts"]]) {
          const ok = run(files);
          assert.deepEqual(ok.findings, [], String(files));
          assert.equal(ok.scannedCount, 1);
        }
      });
    });
  });

  it("fails closed on empty root or unreadable file, and scans its own engine and self-test without any self-exclusion", () => {
    withTmp("gate-sec-", (tmp) => {
      assert.equal(runSecuritySandboxGate(tmp, { config: testConfig() }).findings[0].rule, "empty-scan");
      assert.equal(
        runSecuritySandboxGate(tmp, { config: testConfig(), files: ["web/src/missing.ts"] }).findings[0].rule,
        "unreadable-file",
      );

      // A secret planted in a file named like the engine is still caught (no path exemption).
      fs.mkdirSync(path.join(tmp, "scripts/gates"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "scripts/gates/security-sandbox-gate.mjs"), `const k = "${LIVE_STRIPE}";\n`);
      const planted = runSecuritySandboxGate(tmp, {
        config: testConfig(),
        files: ["./scripts/gates/security-sandbox-gate.mjs"],
      });
      assert.deepEqual(planted.findings.map((f) => [f.file, f.rule]), [
        ["scripts/gates/security-sandbox-gate.mjs", "live-secret-key"],
      ]);
    });

    const here = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = path.resolve(here, "../..");
    const self = runSecuritySandboxGate(repoRoot, {
      config: testConfig(),
      files: [path.join(here, "security-sandbox-gate.mjs"), path.join(here, "security-sandbox-gate.test.mjs")],
    });
    assert.deepEqual(self.findings, []);
    assert.equal(self.scannedCount, 2);
  });
});
