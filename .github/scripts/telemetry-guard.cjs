// Fork policy check for upstream syncs: fails on a new tracking SDK or endpoint, or a changed
// opt-in default. `--update` accepts the current scan as the baseline; use it only for hits
// that send nothing.
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const BASELINE_PATH = path.join(ROOT, ".github", "telemetry-guard-baseline.json");

const SIGNATURES = [
  ["posthog", /posthog/i],
  ["posthog-key", /\bphc_[A-Za-z0-9]{20,}/],
  ["sentry", /@sentry\/|sentry\.io|sentry_dsn|sentry-cli/i],
  ["axiom", /axiom\.co\b/i],
  ["t3-ingest", /ingest\.t3\.codes/i],
  ["expo-observe", /expo-observe|expo-insights|\/v1\/mobile\/observe/],
  ["segment", /@segment\/|segment\.(io|com)\b|analytics-node/i],
  ["mixpanel", /mixpanel/i],
  ["amplitude", /@amplitude\/|amplitude\.com|amplitude-js/i],
  ["datadog", /datadoghq|@datadog\/|dd-trace/i],
  ["honeycomb", /honeycomb\.io/i],
  [
    "google-analytics",
    /google-analytics|googletagmanager|\bgtag\(|firebase\/analytics|@react-native-firebase\/analytics/i,
  ],
  ["vercel-analytics", /@vercel\/(analytics|speed-insights)/],
  ["plausible-umami", /plausible\.io|umami\.is|cloud\.umami/i],
  // Word boundaries: "scrollbar" contains "rollbar".
  [
    "crash-reporters",
    /\b(bugsnag|rollbar|logrocket|hotjar|newrelic|appcenter-analytics|crashlytics)\b/i,
  ],
  ["opentelemetry-sdk-dep", /"@opentelemetry\/(sdk|exporter)[^"]*"\s*:/],
];

// Docs, tests and vendored references describe or exercise telemetry without shipping it.
const EXCLUDED = [
  /^\.repos\//,
  /^docs\//,
  /\.md$/,
  /\.mdx$/,
  /(^|\/)__snapshots__\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)fixtures\//,
  /\/i18n\/translations\//,
  /^apps\/marketing\/src\/i18n\//,
  /^pnpm-lock\.yaml$/,
  /\.(png|jpe?g|gif|webp|ico|icns|svg|ttf|otf|woff2?|mp4|mov|zip|gz|a|so|dylib|jar|keystore)$/i,
  /^\.github\/scripts\/telemetry-guard\.cjs$/,
  /^\.github\/telemetry-guard-baseline\.json$/,
];

// The fork's opt-in defaults. A missing pattern means upstream moved or rewrote the gate.
const INVARIANTS = [
  [
    "apps/server/src/telemetry/AnalyticsService.ts",
    /const enabledByDefault = false;/,
    "product analytics must default off",
  ],
  [
    "packages/shared/src/otelEnvironment.ts",
    /\(telemetry\.value \?\? false\) &&/,
    "relay tracing must default off",
  ],
  [
    "apps/web/src/state/server.ts",
    /relayTracingAllowed === true/,
    "web must treat a server that omits relayTracingAllowed as opted out",
  ],
  [
    "apps/web/src/cloud/publicConfig.ts",
    /return serverRelayTelemetry;/,
    "hosted web must not assume relay tracing before a server answers",
  ],
  [
    "apps/mobile/src/features/observability/observe.ts",
    /crashReportsEnabled === true/,
    "mobile crash reports must default off",
  ],
  [
    "apps/mobile/src/features/observability/diagnosticsSetting.ts",
    /connectionTracesEnabled === true/,
    "mobile connection traces must default off",
  ],
  [
    "apps/mobile-nitro/src/state/preferences.logic.ts",
    /connectionTracesEnabled: false,/,
    "mobile-nitro connection traces must default off",
  ],
  [
    "apps/mobile/app.config.ts",
    /enabled: repoEnv\.T3CODE_MOBILE_UPDATES_ENABLED === "1",/,
    "mobile OTA updates from upstream's EAS project must stay opt-in",
  ],
  [
    "apps/marketing/astro.config.mjs",
    /process\.env\.ASTRO_TELEMETRY_DISABLED = "1";/,
    "Astro CLI usage telemetry must stay disabled",
  ],
];

// Upstream workflows need its runners, secrets or moderation process; a sync must not revive them.
const ALLOWED_WORKFLOWS = new Set([
  "agent-context-budget.yml",
  "fork-release.yml",
  "telemetry-guard.yml",
]);

function unexpectedWorkflows() {
  const directory = path.join(ROOT, ".github", "workflows");
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter((file) => !ALLOWED_WORKFLOWS.has(file));
}

function trackedFiles() {
  return childProcess
    .execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 })
    .toString("utf8")
    .split("\0")
    .filter((file) => file !== "" && !EXCLUDED.some((pattern) => pattern.test(file)));
}

function scan() {
  const counts = {};
  const lines = {};
  for (const file of trackedFiles()) {
    let text;
    try {
      const stat = fs.lstatSync(path.join(ROOT, file));
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      text = fs.readFileSync(path.join(ROOT, file), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue;
    text.split("\n").forEach((line, index) => {
      for (const [name, pattern] of SIGNATURES) {
        if (!pattern.test(line)) continue;
        const key = `${file} :: ${name}`;
        counts[key] = (counts[key] ?? 0) + 1;
        (lines[key] ??= []).push(`${file}:${index + 1}: ${line.trim().slice(0, 160)}`);
      }
    });
  }
  return { counts, lines };
}

function sorted(record) {
  return Object.fromEntries(Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b)));
}

function main() {
  const { counts, lines } = scan();

  if (process.argv.includes("--update")) {
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(sorted(counts), null, 2)}\n`);
    console.log(`telemetry-guard: baseline updated (${Object.keys(counts).length} entries).`);
    return;
  }

  const failures = [];
  for (const [file, pattern, reason] of INVARIANTS) {
    const absolute = path.join(ROOT, file);
    const text = fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : "";
    if (!pattern.test(text)) failures.push(`invariant: ${file}: ${reason} (expected ${pattern})`);
  }

  for (const workflow of unexpectedWorkflows()) {
    failures.push(
      `workflow not allowed in this fork: .github/workflows/${workflow} (git rm it, or add it to ALLOWED_WORKFLOWS after review)`,
    );
  }

  const baseline = fs.existsSync(BASELINE_PATH)
    ? JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"))
    : {};
  for (const [key, count] of Object.entries(counts)) {
    const allowed = baseline[key] ?? 0;
    if (count > allowed) {
      failures.push(
        `new telemetry signature: ${key} (${allowed} -> ${count})\n    ${lines[key].join("\n    ")}`,
      );
    }
  }

  if (failures.length > 0) {
    console.error("telemetry-guard: FAILED\n");
    for (const failure of failures) console.error(`- ${failure}`);
    console.error(
      "\nReview each hit. Restore the opt-in defaults, or, for a hit that sends nothing, run" +
        " `node .github/scripts/telemetry-guard.cjs --update` and commit the baseline.",
    );
    process.exitCode = 1;
    return;
  }
  const stale = Object.keys(baseline).filter((key) => (counts[key] ?? 0) < baseline[key]);
  console.log(
    `telemetry-guard: OK (${INVARIANTS.length} invariants, ${Object.keys(counts).length} known signatures` +
      `${stale.length > 0 ? `, ${stale.length} baseline entries can shrink with --update` : ""}).`,
  );
}

main();
