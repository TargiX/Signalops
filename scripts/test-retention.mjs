import assert from "node:assert/strict";

import {
  applySignalOpsRetentionV1,
  isSignalOpsRetentionConfiguredV1,
} from "../src/lib/signalops/v1/retention.ts";

// The retention sweep runs unattended against production Supabase. These
// contracts pin the enable gate, the Supabase-config gate, the env bounds
// for every retention window, the cutoff math handed to the
// `signalops_v1_apply_retention` RPC, and the snake_case -> camelCase result
// mapping, so a bad env value fails loudly here instead of at cron runtime.

const DAY_MS = 24 * 60 * 60 * 1_000;
const NOW = new Date("2026-12-10T00:00:00.000Z");

const originalFetch = globalThis.fetch;
const saved = { ...process.env };
try {
  const setEnv = (key, value) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const resetEnv = () => {
    for (const key of [
      "SIGNALOPS_RETENTION_ENABLED",
      "SUPABASE_URL",
      "SUPABASE_SECRET_KEY",
      "SUPABASE_SERVICE_ROLE_KEY",
      "SIGNALOPS_RAW_RETENTION_DAYS",
      "SIGNALOPS_CONFLICT_RETENTION_DAYS",
      "SIGNALOPS_AUDIT_RETENTION_DAYS",
      "SIGNALOPS_RATE_LIMIT_RETENTION_DAYS",
    ]) {
      setEnv(key, undefined);
    }
  };

  // --- isSignalOpsRetentionConfiguredV1 ---

  resetEnv();
  assert.equal(isSignalOpsRetentionConfiguredV1(), false, "unset flag must read as disabled");

  setEnv("SIGNALOPS_RETENTION_ENABLED", "1");
  assert.equal(isSignalOpsRetentionConfiguredV1(), false, "only the exact string 'true' enables");

  setEnv("SIGNALOPS_RETENTION_ENABLED", "true");
  assert.equal(isSignalOpsRetentionConfiguredV1(), true, "'true' enables the sweep");

  setEnv("SIGNALOPS_RETENTION_ENABLED", " true ");
  assert.equal(isSignalOpsRetentionConfiguredV1(), false, "whitespace-padded value must not enable");

  // --- gates before any Supabase traffic ---

  resetEnv();
  assert.equal(await applySignalOpsRetentionV1(NOW), null, "disabled sweep is a no-op returning null");

  setEnv("SIGNALOPS_RETENTION_ENABLED", "true");
  assert.equal(
    await applySignalOpsRetentionV1(NOW),
    null,
    "missing Supabase config is a no-op returning null",
  );

  setEnv("SUPABASE_URL", "https://proj.supabase.co");
  setEnv("SUPABASE_SECRET_KEY", "secret");
  // The sweep now gets past the config gate; the bounds cases below prove it
  // by reaching env validation / the RPC instead of returning null.

  // --- env bounds: every window must stay inside [minimum, 3650] ---

  const bounds = [
    ["SIGNALOPS_RAW_RETENTION_DAYS", 91],
    ["SIGNALOPS_CONFLICT_RETENTION_DAYS", 30],
    ["SIGNALOPS_AUDIT_RETENTION_DAYS", 30],
    ["SIGNALOPS_RATE_LIMIT_RETENTION_DAYS", 1],
  ];
  for (const [key, minimum] of bounds) {
    for (const bad of [String(minimum - 1), "3671", "12.5", "abc", ""]) {
      resetEnv();
      setEnv("SIGNALOPS_RETENTION_ENABLED", "true");
      setEnv("SUPABASE_URL", "https://proj.supabase.co");
      setEnv("SUPABASE_SECRET_KEY", "secret");
      setEnv(key, bad);
      await assert.rejects(
        applySignalOpsRetentionV1(NOW),
        (err) => {
          assert.equal(
            err.message,
            `${key} must be an integer between ${minimum} and 3650`,
            `${key}=${JSON.stringify(bad)} must be rejected with the named-env contract error`,
          );
          return true;
        },
        `${key}=${JSON.stringify(bad)} must be rejected`,
      );
    }
    resetEnv();
    setEnv("SIGNALOPS_RETENTION_ENABLED", "true");
    setEnv("SUPABASE_URL", "https://proj.supabase.co");
    setEnv("SUPABASE_SECRET_KEY", "secret");
    setEnv(key, "3650");
    // 3650 is accepted; a mocked RPC below proves it reached the request body.
    let captured;
    globalThis.fetch = async (url, init) => {
      captured = { url, init };
      return jsonResponse([{ events_deleted: 1, conflicts_deleted: 2, audit_rows_deleted: 3, rate_limit_buckets_deleted: 4 }]);
    };
    await applySignalOpsRetentionV1(NOW);
    const body = JSON.parse(captured.init.body);
    const windowName = {
      SIGNALOPS_RAW_RETENTION_DAYS: "p_raw_before",
      SIGNALOPS_CONFLICT_RETENTION_DAYS: "p_conflict_before",
      SIGNALOPS_AUDIT_RETENTION_DAYS: "p_audit_before",
      SIGNALOPS_RATE_LIMIT_RETENTION_DAYS: "p_rate_limit_before",
    }[key];
    assert.equal(
      body[windowName],
      iso(NOW, 3650),
      `${key}=3650 (the documented ceiling) must be accepted and forwarded as ${windowName}`,
    );
  }

  // --- request contract + cutoff math (defaults) ---

  resetEnv();
  setEnv("SIGNALOPS_RETENTION_ENABLED", "true");
  setEnv("SUPABASE_URL", "https://proj.supabase.co/");
  setEnv("SUPABASE_SECRET_KEY", "secret");
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, init };
    return jsonResponse([{ events_deleted: 10, conflicts_deleted: 20, audit_rows_deleted: 30, rate_limit_buckets_deleted: 40 }]);
  };

  const result = await applySignalOpsRetentionV1(NOW);

  assert.equal(
    captured.url,
    "https://proj.supabase.co/rest/v1/rpc/signalops_v1_apply_retention",
    "the sweep must POST to the apply_retention RPC on the trailing-slash-stripped project url",
  );
  assert.equal(captured.init.method, "POST", "the RPC call must be a POST");
  assert.equal(captured.init.headers.apikey, "secret", "the secret key must ride the apikey header");
  const body = JSON.parse(captured.init.body);
  assert.deepEqual(
    body,
    {
      p_raw_before: iso(NOW, 100),
      p_conflict_before: iso(NOW, 400),
      p_audit_before: iso(NOW, 400),
      p_rate_limit_before: iso(NOW, 2),
    },
    "default windows are raw=100, conflict=400, audit=400, rate-limit=2 days back from `now`",
  );

  assert.deepEqual(
    result,
    { eventsDeleted: 10, conflictsDeleted: 20, auditRowsDeleted: 30, rateLimitBucketsDeleted: 40 },
    "snake_case RPC columns must map onto the camelCase result",
  );

  // --- env overrides shift the cutoffs ---

  resetEnv();
  setEnv("SIGNALOPS_RETENTION_ENABLED", "true");
  setEnv("SUPABASE_URL", "https://proj.supabase.co");
  setEnv("SUPABASE_SECRET_KEY", "secret");
  setEnv("SIGNALOPS_RAW_RETENTION_DAYS", "200");
  setEnv("SIGNALOPS_CONFLICT_RETENTION_DAYS", "50");
  setEnv("SIGNALOPS_AUDIT_RETENTION_DAYS", "60");
  setEnv("SIGNALOPS_RATE_LIMIT_RETENTION_DAYS", "3");
  globalThis.fetch = async (url, init) => {
    captured = { url, init };
    return jsonResponse([{ events_deleted: 0, conflicts_deleted: 0, audit_rows_deleted: 0, rate_limit_buckets_deleted: 0 }]);
  };
  await applySignalOpsRetentionV1(NOW);
  assert.deepEqual(
    JSON.parse(captured.init.body),
    {
      p_raw_before: iso(NOW, 200),
      p_conflict_before: iso(NOW, 50),
      p_audit_before: iso(NOW, 60),
      p_rate_limit_before: iso(NOW, 3),
    },
    "valid env overrides must drive the cutoffs handed to the RPC",
  );

  // --- missing RPC result fails loudly ---

  resetEnv();
  setEnv("SIGNALOPS_RETENTION_ENABLED", "true");
  setEnv("SUPABASE_URL", "https://proj.supabase.co");
  setEnv("SUPABASE_SECRET_KEY", "secret");
  globalThis.fetch = async () => jsonResponse([]);
  await assert.rejects(
    applySignalOpsRetentionV1(NOW),
    /retention RPC returned no result/,
    "an empty RPC response must fail loudly instead of reporting a silent zero-delete sweep",
  );
} finally {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  Object.assign(process.env, saved);
}

function iso(from, days) {
  return new Date(from.getTime() - days * DAY_MS).toISOString();
}

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

