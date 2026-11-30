import assert from "node:assert/strict";

import {
  listActiveSignalOpsTenantsV1,
  listSignalOpsOperatorMembershipsV1,
  resolveSignalOpsOperatorMembershipV1,
  resolveSignalOpsWorkspaceOwnerSubjectV1,
} from "../src/lib/signalops/v1/operator-directory.ts";

const ENV_KEYS = ["SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"];
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

function withEnv(overrides) {
  for (const key of ENV_KEYS) {
    if (overrides[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = overrides[key];
    }
  }
}

function jsonResponse(rows) {
  return new Response(JSON.stringify(rows), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

// Route the stubbed Supabase REST calls by table + query. Anything the module
// starts querying that the test does not know about fails loudly instead of
// silently passing.
function stubSupabaseFetch(route) {
  const calls = [];
  globalThis.fetch = async (url) => {
    const requestUrl = new URL(url);
    const table = requestUrl.pathname.split("/rest/v1/")[1]?.split("?")[0];
    calls.push({ table, url: requestUrl });
    const response = route(requestUrl, table, calls.length);
    if (!response) {
      throw new Error(`unexpected Supabase query in contract test: ${table} ${requestUrl.search}`);
    }
    return response;
  };
  return calls;
}

function restore() {
  globalThis.fetch = originalFetch;
  withEnv(originalEnv);
}

const baseEnv = {
  SUPABASE_URL: "https://tenant-project.supabase.co",
  SUPABASE_SECRET_KEY: "sb_secret_test",
};

const tenants = [
  { id: "tenant-a", name: "Zeta Labs", status: "active" },
  { id: "tenant-b", name: "Alpha Co", status: "active" },
  { id: "tenant-closed", name: "Closed Co", status: "closed" },
  { id: "tenant-suspended", name: "Suspended Co", status: "suspended" },
];

const membershipsBySubject = new Map([
  [
    "operator-1",
    [
      { tenant_id: "tenant-b", role: "operator" },
      { tenant_id: "tenant-a", role: "owner" },
      { tenant_id: "tenant-closed", role: "owner" },
    ],
  ],
  ["operator-2", [{ tenant_id: "tenant-suspended", role: "viewer" }]],
]);

function routeDirectoryQuery(url, table) {
  if (table === "signalops_v1_operator_memberships" && url.searchParams.has("subject")) {
    const subject = (url.searchParams.get("subject") ?? "").replace(/^eq\./, "");
    return jsonResponse(membershipsBySubject.get(subject) ?? []);
  }
  if (table === "signalops_v1_tenants") {
    const idFilter = url.searchParams.get("id") ?? "";
    const rows = url.searchParams.get("status") === "eq.active"
      ? tenants.filter((tenant) => tenant.status === "active")
      : tenants.filter((tenant) => idFilter.includes(`"${tenant.id}"`));
    return jsonResponse(rows);
  }
  return null;
}

try {
  // --- Unconfigured Supabase: every directory query degrades to empty/null. ---
  withEnv({});
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return jsonResponse([]);
  };
  assert.deepEqual(await listSignalOpsOperatorMembershipsV1("operator-1"), []);
  assert.deepEqual(await listActiveSignalOpsTenantsV1(), []);
  assert.equal(await resolveSignalOpsWorkspaceOwnerSubjectV1("tenant-a"), null);
  assert.equal(fetchCalls, 0, "no Supabase request may be made without configuration");
  globalThis.fetch = originalFetch;

  // --- Placeholder Supabase URL counts as unconfigured. ---
  withEnv({ ...baseEnv, SUPABASE_URL: "https://YOUR_PROJECT.supabase.co" });
  assert.deepEqual(await listSignalOpsOperatorMembershipsV1("operator-1"), []);
  withEnv(baseEnv);

  // --- Active tenants only, sorted by tenant name, memberships joined. ---
  stubSupabaseFetch((url, table) => routeDirectoryQuery(url, table));

  const memberships = await listSignalOpsOperatorMembershipsV1("operator-1");
  assert.deepEqual(memberships, [
    { tenantId: "tenant-b", tenantName: "Alpha Co", role: "operator" },
    { tenantId: "tenant-a", tenantName: "Zeta Labs", role: "owner" },
  ]);

  // Membership in a suspended tenant must not resolve as operator access.
  assert.deepEqual(await listSignalOpsOperatorMembershipsV1("operator-2"), []);
  assert.equal(
    await resolveSignalOpsOperatorMembershipV1({ subject: "operator-2", tenantId: "tenant-suspended" }),
    null,
  );

  // Membership resolution by tenant id, and null for an unknown tenant.
  assert.deepEqual(
    await resolveSignalOpsOperatorMembershipV1({ subject: "operator-1", tenantId: "tenant-a" }),
    { tenantId: "tenant-a", tenantName: "Zeta Labs", role: "owner" },
  );
  assert.equal(
    await resolveSignalOpsOperatorMembershipV1({ subject: "operator-1", tenantId: "tenant-unknown" }),
    null,
  );

  // Active tenant listing maps to the id/name summary shape only.
  assert.deepEqual(await listActiveSignalOpsTenantsV1(), [
    { tenantId: "tenant-a", tenantName: "Zeta Labs" },
    { tenantId: "tenant-b", tenantName: "Alpha Co" },
  ]);
  restore();

  // --- Workspace owner resolution: first owner subject, null when none. ---
  withEnv(baseEnv);
  stubSupabaseFetch((url, table) => {
    assert.equal(table, "signalops_v1_operator_memberships");
    assert.equal(url.searchParams.get("role"), "eq.owner");
    assert.equal(url.searchParams.get("tenant_id"), "eq.tenant-a");
    return jsonResponse([{ subject: "owner-second" }, { subject: "owner-first" }]);
  });
  assert.equal(await resolveSignalOpsWorkspaceOwnerSubjectV1("tenant-a"), "owner-second");
  restore();

  // Reapply the configured environment: restore() above removed it, and
  // without Supabase configuration this lookup would return null at the
  // configuration guard before reaching the stub, so the empty-owner case
  // would pass without exercising the empty-response path at all.
  withEnv(baseEnv);
  const emptyOwnerCalls = stubSupabaseFetch((url, table) => {
    assert.equal(table, "signalops_v1_operator_memberships");
    return jsonResponse([]);
  });
  assert.equal(await resolveSignalOpsWorkspaceOwnerSubjectV1("tenant-a"), null);
  assert.equal(
    emptyOwnerCalls.length,
    1,
    "the empty-owner lookup must reach Supabase exactly once",
  );
} finally {
  restore();
}

console.log("ok: SignalOps operator directory contract");
