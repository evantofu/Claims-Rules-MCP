import { test } from "node:test";
import assert from "node:assert/strict";
import { LOCAL_HOSTS, resolveAllowedHosts } from "../allowed-hosts";

test("defaults to localhost only", () => {
  assert.deepEqual(resolveAllowedHosts({}), {
    mode: "restricted",
    hosts: LOCAL_HOSTS,
    source: "default",
  });
});

test("an unknown PO_ENV still gets the localhost-only default", () => {
  const policy = resolveAllowedHosts({ PO_ENV: "staging" });
  assert.equal(policy.mode, "restricted");
  assert.deepEqual(policy.mode === "restricted" && policy.hosts, LOCAL_HOSTS);
});

test("keeps the PO_ENV presets when ALLOWED_HOSTS is unset", () => {
  assert.deepEqual(resolveAllowedHosts({ PO_ENV: "prod" }), {
    mode: "restricted",
    hosts: ["ts.fhir-mcp.promptopinion.ai"],
    source: "PO_ENV=prod",
  });
});

test("ALLOWED_HOSTS overrides PO_ENV and normalizes entries", () => {
  assert.deepEqual(
    resolveAllowedHosts({
      PO_ENV: "prod",
      ALLOWED_HOSTS: " API.example.com:8443, localhost ,,[::1]:5000,localhost",
    }),
    {
      mode: "restricted",
      hosts: ["api.example.com", "localhost", "[::1]"],
      source: "ALLOWED_HOSTS",
    },
  );
});

test("a blank ALLOWED_HOSTS falls back to the default", () => {
  assert.equal(resolveAllowedHosts({ ALLOWED_HOSTS: " , " }).source, "default");
});

test('"*" on its own disables the check', () => {
  assert.deepEqual(resolveAllowedHosts({ ALLOWED_HOSTS: "*" }), {
    mode: "any",
    source: "ALLOWED_HOSTS=*",
  });
});

test('"*" mixed with hostnames is rejected', () => {
  assert.throws(
    () => resolveAllowedHosts({ ALLOWED_HOSTS: "localhost,*" }),
    /use "\*" on its own/,
  );
});

test("an invalid hostname is rejected", () => {
  assert.throws(
    () => resolveAllowedHosts({ ALLOWED_HOSTS: "bad host" }),
    /not a valid hostname/,
  );
});
