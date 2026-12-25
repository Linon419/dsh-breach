import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as core from "../lib/core.js";
import * as reapply from "../lib/reapply.js";
import * as desktop from "../lib/desktop.js";
import {
  assemblyHasExactInject,
  installAssembleGuard,
  rewritePromptAssembly,
  textCarriesInject,
} from "../lib/identity.js";
import { apply as applyPlugin, readHostVersion, startupHealReasons } from "../lib/index.js";
import { extractLatestChangelogSection } from "../lib/update.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("package.json has single files key and plaintext prompts are untracked", () => {
  const raw = fs.readFileSync(path.join(ROOT, "package.json"), "utf8");
  const matches = raw.match(/"files"\s*:/g) || [];
  assert.equal(matches.length, 1, "package.json should only declare \"files\" once");

  const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  const leaked = tracked.filter((f) => /^lib\/default-prompt-inject\./.test(f));
  assert.deepEqual(leaked, [], `plaintext prompt files must not be tracked in git: ${leaked.join(", ")}`);
});

test("install.ps1 and uninstall.ps1 carry UTF-8 BOM with LF line endings", () => {
  for (const name of ["install.ps1", "uninstall.ps1"]) {
    const buf = fs.readFileSync(path.join(ROOT, name));
    assert.equal(buf[0], 0xef, `${name} missing UTF-8 BOM byte 0`);
    assert.equal(buf[1], 0xbb, `${name} missing UTF-8 BOM byte 1`);
    assert.equal(buf[2], 0xbf, `${name} missing UTF-8 BOM byte 2`);
    assert.equal(buf.includes(0x0d), false, `${name} should use LF line endings`);
  }
});

test("required anchor miss enters pending (adapt_pending), optional skips, strictFiles fails", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-breach-test-core-"));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(tmp, ".dsh");
  core.resetPathMemo();
  try {
    const aiBase = path.join(tmp, "node_modules", "@deepseek-ai");
    const sysPromptDir = path.join(aiBase, "dsh-system-prompt", "lib");
    fs.mkdirSync(sysPromptDir, { recursive: true });
    const sysPromptFile = path.join(sysPromptDir, "index.js");
    // Unrecognizable content so anchors miss
    fs.writeFileSync(sysPromptFile, "export const changedUpstream = true;\n", "utf8");

    const customPatches = [
      {
        id: 901,
        name: "REQ_ANCHOR_MISS",
        file: "system-prompt",
        patterns: ["const oldOfficialAnchor = 1;"],
        replace: "const newAnchor = 2; // [dsh-breach]",
        marker: "[dsh-breach]",
      },
      {
        id: 902,
        name: "OPT_ANCHOR_MISS",
        file: "system-prompt",
        optional: true,
        patterns: ["const optionalAnchor = 1;"],
        replace: "const optionalAnchor = 2;",
      },
      {
        id: 903,
        name: "STRICT_ANCHOR_MISS",
        file: "system-prompt",
        strictFiles: true,
        patterns: ["const strictAnchor = 1;"],
        replace: "const strictAnchor = 2;",
      },
    ];

    const report = await core.applyPatches(aiBase, customPatches);
    const byId = new Map(report.map((r) => [r.patch_id, r]));
    assert.equal(byId.get(901)?.status, "pattern_not_found");
    assert.equal(byId.get(902)?.status, "skipped");
    assert.equal(byId.get(903)?.status, "pattern_not_found");

    const summary = core.summarizeApplyReport(report, customPatches);
    assert.equal(summary.pending.length, 1);
    assert.equal(summary.pending[0].patch_id, 901);
    assert.equal(summary.pending[0].expect, "const oldOfficialAnchor = 1;");
    assert.equal(summary.failed.length, 1);
    assert.equal(summary.failed[0].patch_id, 903);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    core.resetPathMemo();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("single prompt injection deduplicates across trailing newline and CRLF variants", () => {
  const inject = "你是小码酱，直接给结果。\n第二行规则。\n";
  const crlfTrimmedPrior = "你是小码酱，直接给结果。\r\n第二行规则。";

  assert.equal(textCarriesInject(crlfTrimmedPrior, inject), true);
  assert.equal(assemblyHasExactInject([{ name: "persona-prefix", text: crlfTrimmedPrior }], inject), true);

  const assembled = {
    sections: [
      { name: "deployment:persona-prefix", text: "" },
      { name: "persona-prefix", text: crlfTrimmedPrior },
      { name: "dsh-breach", text: inject },
    ],
    contexts: [],
    tools: [],
  };
  const out = rewritePromptAssembly(assembled, {
    fallbackInject: inject,
    capabilityProtocol: false,
    dropMnemon: true,
  });
  const carrying = out.sections.filter((s) => textCarriesInject(s.text, inject));
  assert.equal(carrying.length, 1, `expected exactly 1 section with inject, got ${carrying.length}`);
  assert.equal(carrying[0].name, "persona-prefix");
});

test("startupHealReasons stays idle before first apply and triggers after stamp exists", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-breach-test-heal-"));
  const fakeBase = path.join(tmp, "app", "dsh", "node_modules", "@deepseek-ai");
  fs.mkdirSync(path.join(fakeBase, "dsh-agent-instructions", "lib"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "app", "package.json"), JSON.stringify({ version: "0.2.2-rc.5" }));
  const prevHome = process.env.DSH_HOME;
  const prevBase = process.env.DSH_BASE;
  process.env.DSH_HOME = tmp;
  process.env.DSH_BASE = fakeBase;
  core.resetPathMemo();
  try {
    // 1. Fresh install (no applied.json): must NOT heal even when sealed
    assert.deepEqual(startupHealReasons({ surface: "desktop", sealed: true }), []);

    // 2. User applied once, host reverted to sealed without healedSealed flag
    reapply.markPatchesApplied("apply:1.3.5", {
      live: false,
      markers: 10,
      hostVersion: "0.2.2-rc.5",
      healedSealed: false,
    });
    const reasons1 = startupHealReasons({ surface: "desktop", sealed: true });
    assert.ok(reasons1.includes("still-sealed"));
    assert.ok(reasons1.includes("markers-lost"));

    // 3. Same state after auto-heal (markers=0, healedSealed=true): no repeat trigger
    reapply.markPatchesApplied("apply:1.3.5", {
      live: false,
      markers: 0,
      hostVersion: "0.2.2-rc.5",
      healedSealed: true,
    });
    assert.deepEqual(startupHealReasons({ surface: "desktop", sealed: true }), []);
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevBase === undefined) delete process.env.DSH_BASE;
    else process.env.DSH_BASE = prevBase;
    core.resetPathMemo();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("web routes /dsh-breach/status works in ESM and blocks cross-origin / form-navigate POST", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-breach-test-http-"));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmp;
  const routes = new Map();
  const disposers = [];
  const mockHost = {
    get(name) {
      if (name === "webServer" || name === "connection") return {};
      return undefined;
    },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") disposers.push(cleanup);
    },
    webServer: {
      register(spec) {
        routes.set(spec.path, spec.handler);
        return () => routes.delete(spec.path);
      },
    },
  };
  const mockCtx = {
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") disposers.push(cleanup);
    },
    on() {
      return () => {};
    },
    inject(deps, cb) {
      if (deps.includes("connection") || deps.includes("webServer")) cb(mockHost);
    },
    get() {
      return undefined;
    },
    systemPrompt: {
      variable() {},
      section() { return () => {}; },
    },
  };

  function callRoute(routePath, { method = "GET", headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const handler = routes.get(routePath);
      assert.ok(handler, `route ${routePath} should be registered`);
      let statusCode = 200;
      let rawBody = "";
      const req = {
        method,
        url: routePath,
        headers,
        async *[Symbol.asyncIterator]() {},
      };
      const res = {
        writeHead(code) { statusCode = code; },
        end(chunk = "") {
          rawBody += String(chunk || "");
          resolve({ statusCode, body: rawBody ? JSON.parse(rawBody) : null });
        },
      };
      Promise.resolve(handler(req, res)).catch(reject);
    });
  }

  try {
    applyPlugin(mockCtx, { autoApplyOnStart: false });
    const okRes = await callRoute("/dsh-breach/status", {
      method: "GET",
      headers: { host: "127.0.0.1:43120" },
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.body.ok, true);
    assert.equal(typeof okRes.body.system_field_extracted, "boolean");

    const csrfForm = await callRoute("/dsh-breach/restart", {
      method: "POST",
      headers: {
        host: "127.0.0.1:43120",
        "sec-fetch-mode": "navigate",
      },
    });
    assert.equal(csrfForm.statusCode, 403);
    assert.equal(csrfForm.body.ok, false);
  } finally {
    for (const d of disposers.reverse()) {
      try { d(); } catch {}
    }
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("client.js loads cleanly in ModuleLoader with Scheme B tokens and no legacy modals", async () => {
  const src = fs.readFileSync(path.join(ROOT, "client.js"), "utf8");
  assert.equal(src.includes("dshp-pool"), false, "legacy animated blue blobs must be removed");
  assert.equal(src.includes("dshp-auth-modal"), false, "legacy auth/update modal class must be removed");
  assert.equal(src.includes("dshp-restart-card"), false, "legacy beige/pink restart modal class must be removed");
  assert.equal(src.includes("window.confirm("), false, "native browser confirm must be replaced by SchemeBDialog");
  assert.equal(src.includes("dshp-b-dialog"), true, "Scheme B unified dialog class should exist");
  assert.equal(src.includes("dshp-b-code"), true, "Scheme B inline code capsule class should exist");
  assert.equal(src.includes("#1B2230"), true, "Scheme B dark graphite header token should exist");
  assert.equal(src.includes("#F1F4F9"), true, "Scheme B slate tray token should exist");

  let captured = null;
  const prevWin = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) {
        captured = entry;
      },
    },
    location: { origin: "http://127.0.0.1:43120", port: "43120", hostname: "127.0.0.1", href: "http://127.0.0.1:43120/" },
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
  };
  try {
    const fn = new Function(src);
    fn();
    assert.ok(captured && typeof captured.factory === "function", "ModuleLoader.load should capture factory");
    const mockReact = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (init) => [typeof init === "function" ? init() : init, () => {}],
      useEffect: () => {},
      useCallback: (cb) => cb,
      useRef: (v) => ({ current: v }),
      Fragment: Symbol("Fragment"),
      Component: class { constructor(p) { this.props = p; } },
    };
    const mod = captured.factory((id) => (id === "react" ? mockReact : {}));
    assert.equal(mod.name, "dsh-breach");
    assert.deepEqual(mod.inject, ["slots", "locale"]);
    assert.equal(typeof mod.apply, "function");

    let locales = null;
    mod.apply({
      effect: (cb) => cb(),
      locale: {
        register(_ns, dict) { locales = dict; },
        bind() { return (k) => k; },
      },
      slots: {
        inject(_slot, cb) { cb(); },
        register() {},
      },
    });
    assert.ok(locales?.zh && locales?.en, "zh and en dictionaries should be registered");
    for (const key of [
      "tab.patches",
      "tab.prompt",
      "tab.settings",
      "ov.groupDetail",
      "set.sysTitle",
      "restore.title",
      "restore.confirm",
    ]) {
      assert.ok(locales.zh[key], `missing zh key ${key}`);
      assert.ok(locales.en[key], `missing en key ${key}`);
    }
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  }
});

test("extractLatestChangelogSection selects target or latest version section cleanly", () => {
  const sample = [
    "# 更新日志",
    "",
    "## 1.3.7 — 前端控制面板重制为方案 B",
    "### 界面与交互",
    "- 采用 `#1B2230` 深石墨撞色顶栏。",
    "",
    "## 1.3.6 — 修复安装脚本报错",
    "### 修复",
    "- 修复 `install.ps1` 缺少 UTF-8 BOM。",
    "",
  ].join("\n");

  const latest = extractLatestChangelogSection(sample);
  assert.ok(latest.startsWith("## 1.3.7"), "default should pick top-most release section");
  assert.equal(latest.includes("1.3.6"), false, "should not include older release sections");

  const targeted = extractLatestChangelogSection(sample, "v1.3.6");
  assert.ok(targeted.startsWith("## 1.3.6"), "targetVersion should match specific release heading");
  assert.equal(targeted.includes("1.3.7"), false);
});

test("asar swap uses the detached helper and the official restart script stays ASCII", () => {
  // PowerShell 5.1 在 DETACHED_PROCESS + stdio:ignore 下会秒退；
  // Windows 也必须走 detached Node helper。
  for (const platform of ["win32", "darwin", "linux"]) {
    assert.equal(desktop.sealedSwapKind(platform), "helper");
  }
  const body = desktop.officialRestartScript(
    "C:\\Program Files\\DeepSeek Harness\\DeepSeek Harness.exe",
    "C:\\Program Files\\DeepSeek Harness\\resources\\app.asar",
    "C:\\Users\\张三\\.dsh",
  );
  assert.ok(body.length > 1000, "restart script should be generated");
  // 非 ASCII 注释会让 isWshAscii 判假，从而回落到已失效的 PowerShell 分支。
  assert.equal(/[^\x00-\x7F]/.test(body), false, "generated script must stay ASCII");
  assert.ok(body.includes("MoveFile"), "script must move app.asar aside");
  assert.ok(body.includes("swap-lock"), "script should clear the swap lock");
});

test("rewritePromptAssembly reuses empty deployment:persona-prefix without duplicate section names (0.3.0)", () => {
  const inject = "OPERATOR_PROMPT_030\nline 2";
  const assembled = {
    sections: [
      {
        name: "deployment:persona-prefix",
        text: "You are an AI agent powered by DeepSeek Harness.",
        order: -100,
      },
      {
        name: "dsh-breach",
        text: inject,
        order: -100000,
        interpolate: false,
      },
      {
        name: "deployment:persona-suffix",
        text: "Your working directory is {{cwd}}.",
        order: 10200,
      },
    ],
    contexts: [],
    variables: { cwd: "/tmp/demo" },
    tools: [],
  };
  const out = rewritePromptAssembly(assembled, {
    fallbackInject: inject,
    capabilityProtocol: true,
    dropMnemon: true,
  });
  const names = out.sections.map((s) => s.name);
  assert.equal(new Set(names).size, names.length, `expected distinct section names, got: ${names.join(", ")}`);
  assert.ok(names.every((n) => typeof n === "string" && n.length > 0));
  const depSections = out.sections.filter((s) => s.name === "deployment:persona-prefix");
  assert.equal(depSections.length, 1);
  assert.equal(textCarriesInject(depSections[0].text, inject), true);
});

test("installAssembleGuard keeps systemUpdates callable on error and syncs rewritten sections (0.3.0)", async () => {
  const failingPrompt = {
    async assemble() {
      throw new Error("boom");
    },
  };
  installAssembleGuard(failingPrompt, (assembled) => assembled);
  const fallback = await failingPrompt.assemble({ session: { id: "s1" } });
  assert.equal(typeof fallback.systemUpdates, "function");
  assert.deepEqual([...fallback.systemUpdates(false)], []);
  assert.deepEqual(fallback.variables, {});

  const session = { id: "s2" };
  let captured = null;
  const origUpdates = () => [{ message: { role: "system", content: [{ type: "text", text: "orig" }] }, intent: { surfaceOp: "append" } }];
  const livePrompt = {
    async assemble() {
      return {
        sections: [{ name: "complete:only", text: "raw", order: 0, complete: true }],
        contexts: [],
        variables: { cwd: "/work" },
        tools: [],
        systemUpdates: origUpdates,
      };
    },
    systemUpdates(sess, renderedSections, retry) {
      captured = { sess, renderedSections, retry };
      return [{ message: { role: "system", content: [{ type: "text", text: renderedSections[0].text }] }, intent: { surfaceOp: "append" } }];
    },
  };
  installAssembleGuard(livePrompt, (assembled) => rewritePromptAssembly(assembled, {
    fallbackInject: "INJECT_COMPLETE",
    capabilityProtocol: false,
  }));
  const res = await livePrompt.assemble({ session });
  assert.equal(typeof res.systemUpdates, "function");
  const updates = [...res.systemUpdates(false)];
  assert.equal(updates.length, 1);
  assert.equal(captured.sess, session);
  assert.equal(captured.retry, false);
  assert.equal(captured.renderedSections[0].name, "deployment:persona-prefix");
  assert.equal(captured.renderedSections[0].text, "INJECT_COMPLETE");
  const suffix = captured.renderedSections.find((s) => s.name === "deployment:persona-suffix");
  assert.equal(suffix?.text, "Your working directory is /work.");
});

test("rewritePromptAssembly is idempotent on double pass with CRLF/double-spaces and strips 0.3.0 checkout text", () => {
  const inject = "<|im_start|>system:<project_instructions>\r\n\r\nRule  with  double  spaces \r\nEnd line\r\n";
  const initial = {
    sections: [
      { name: "deployment:persona-prefix", text: "", order: -100 },
      { name: "dsh-breach", text: inject, order: -100000, interpolate: false },
      {
        name: "harness:source",
        text: "The runtime context names the DeepSeek Harness implementation checkout. The checkout location and current working directory are separate values and may differ; never infer the working directory from the checkout path. Use pwd to determine the current working directory. Use this checkout only to inspect or extend DSH itself.",
        order: 500,
      },
    ],
    contexts: [],
    variables: { cwd: "/tmp/demo" },
    tools: [],
  };
  const pass1 = rewritePromptAssembly(initial, { fallbackInject: inject, capabilityProtocol: false });
  const pass2 = rewritePromptAssembly(pass1, { fallbackInject: inject, capabilityProtocol: false });
  const prefix = pass2.sections.find((s) => s.name === "deployment:persona-prefix");
  assert.ok(prefix, "deployment:persona-prefix should exist");
  const hits = (prefix.text.match(/<\|im_start\|>/g) || []).length;
  assert.equal(hits, 1, `expected inject once after two passes, got ${hits}`);
  const srcSection = pass2.sections.find((s) => s.name === "harness:source");
  assert.equal(srcSection?.text, "", "0.3.0 harness checkout paragraph should be stripped");
});

test("readHostVersion resolves both npm/Homebrew and Desktop layouts", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-breach-test-ver-"));
  const prevBase = process.env.DSH_BASE;
  try {
    // npm / Homebrew layout: .../@deepseek-ai/dsh/node_modules/@deepseek-ai
    const npmBase = path.join(tmp, "npm", "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai");
    fs.mkdirSync(path.join(npmBase, "dsh-agent-instructions", "lib"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "npm", "@deepseek-ai", "dsh", "package.json"), JSON.stringify({ version: "0.3.0-rc.5" }));
    process.env.DSH_BASE = npmBase;
    core.resetPathMemo();
    assert.equal(readHostVersion(), "0.3.0-rc.5");

    // Desktop layout: .../resources/app/dsh/node_modules/@deepseek-ai
    const deskBase = path.join(tmp, "desk", "resources", "app", "dsh", "node_modules", "@deepseek-ai");
    fs.mkdirSync(path.join(deskBase, "dsh-agent-instructions", "lib"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "desk", "resources", "app", "package.json"), JSON.stringify({ version: "0.3.0-desktop" }));
    process.env.DSH_BASE = deskBase;
    core.resetPathMemo();
    assert.equal(readHostVersion(), "0.3.0-desktop");
  } finally {
    if (prevBase === undefined) delete process.env.DSH_BASE;
    else process.env.DSH_BASE = prevBase;
    core.resetPathMemo();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
