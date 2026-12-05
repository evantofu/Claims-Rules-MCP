import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import * as http from "http";
import { AddressInfo } from "net";
import { Request } from "express";
import {
  AgeCheck,
  assessEligibility,
  findCptRule,
  formatResponse,
  getCmsRules,
  getPatientAgeCheck,
} from "../tools/PayerRequirementsTool";
import { normalizePayer } from "../payer";

const rules = getCmsRules();

const ruleFor = (code: string) => {
  const found = findCptRule(rules, code);
  assert.ok(found, `${code} should be in cms_rules.json`);
  return found.rule;
};

const respond = (code: string, payerName: string, ageCheck: AgeCheck) =>
  formatResponse({
    cptCode: code,
    payerName,
    cmsRule: ruleFor(code),
    ageCheck,
    pdfEvidence: [],
  });

const fakeRequest = (headers: Record<string, string>) =>
  ({ headers }) as unknown as Request;

const age = (n: number): AgeCheck => ({ status: "checked", age: n });

// ---------------------------------------------------------------------------

describe("code lookup", () => {
  test("finds a code in cms_rules.json", () => {
    const found = findCptRule(rules, "99396");
    assert.equal(found?.code, "99396");
    assert.equal(
      found?.rule.description,
      "Preventive medicine visit, established patient, age 40-64",
    );
  });

  test("ignores surrounding whitespace and letter case", () => {
    assert.equal(findCptRule(rules, " g0438 ")?.code, "G0438");
  });

  test("returns null for unknown codes and object keys", () => {
    assert.equal(findCptRule(rules, "00000"), null);
    assert.equal(findCptRule(rules, "constructor"), null);
    assert.equal(findCptRule(rules, "__proto__"), null);
  });

  test("returns the payer references verbatim, including MLN Matters", () => {
    const out = respond("G2211", "Medicare", age(70));
    assert.match(
      out,
      /--- PAYER EVIDENCE \(rules\/cms_rules\.json → cpt_codes\.G2211\.payer_evidence\.medicare\) ---/,
    );
    assert.ok(out.includes("  - CMS 2024 Physician Fee Schedule Final Rule"));
    assert.ok(out.includes("  - MLN Matters MM13473 — G2211 Implementation"));
    assert.ok(
      out.includes(
        `Note: "${ruleFor("G2211").payer_evidence?.["medicare"]?.note}"`,
      ),
    );
  });

  test("says payer coverage was not checked for a payer with no entry", () => {
    const out = respond("99396", "Aetna", age(42));
    assert.ok(out.includes('No payer_evidence entry for "Aetna" on CPT 99396'));
    assert.ok(
      out.includes("Result: NOT VERIFIED. Not checked: payer coverage."),
    );
  });
});

// ---------------------------------------------------------------------------

describe("Medicare coverage", () => {
  test("99396 for Medicare is a hard stop, not Eligible, even at an in-range age", () => {
    const result = assessEligibility(ruleFor("99396"), "Medicare", age(42));
    assert.equal(result.verdict, "not_eligible");

    const out = respond("99396", "Medicare", age(42));
    assert.ok(
      out.includes("[HARD STOP] Payer coverage (medicare): not_covered."),
    );
    assert.ok(out.includes("Result: NOT ELIGIBLE"));
    assert.doesNotMatch(out, /Result: Eligible/);
    assert.doesNotMatch(out, /^Eligible:/m);
  });

  test("no code that cms_rules.json marks not covered for Medicare is ever Eligible", () => {
    const notCovered = Object.entries(rules.cpt_codes).filter(
      ([, rule]) =>
        rule.payer_evidence?.["medicare"]?.coverage === "not_covered",
    );
    assert.ok(notCovered.length >= 7);

    for (const [code, rule] of notCovered) {
      for (const payer of ["Medicare", "medicare", "CMS"]) {
        const { verdict } = assessEligibility(
          rule,
          payer,
          age(rule.eligibility.age_min),
        );
        assert.equal(verdict, "not_eligible", `${code} / ${payer}`);
      }
    }
  });

  test("the same code is Eligible for BCBS when the age was checked", () => {
    assert.equal(
      assessEligibility(ruleFor("99396"), "BCBS", age(42)).verdict,
      "eligible",
    );
  });

  test("an out-of-range age is a hard stop", () => {
    const result = assessEligibility(ruleFor("99396"), "BCBS", age(70));
    assert.equal(result.verdict, "not_eligible");
    assert.ok(
      result.lines.some((l) => l.includes("Patient age 70 is outside")),
    );
  });

  test("Medicare Advantage is not treated as Original Medicare", () => {
    const result = assessEligibility(
      ruleFor("99396"),
      "Medicare Advantage",
      age(42),
    );
    assert.equal(result.verdict, "not_verified");
  });

  test("payer names normalize consistently", () => {
    assert.equal(
      normalizePayer("  Blue-Shield of California "),
      "blue_shield_of_california",
    );
  });
});

// ---------------------------------------------------------------------------

describe("no FHIR server", () => {
  test("no x-fhir-server-url header: age is not checked", async () => {
    const check = await getPatientAgeCheck(fakeRequest({}), "patient-1");
    assert.equal(check.status, "not_checked");
    assert.match(
      check.status === "not_checked" ? check.reason : "",
      /no FHIR server is available.*x-fhir-server-url/,
    );
  });

  test("output says the age was not checked instead of Eligible", async () => {
    const check = await getPatientAgeCheck(fakeRequest({}), "patient-1");
    const out = respond("99396", "BCBS", check);

    assert.ok(
      out.includes("Age: NOT CHECKED, because no FHIR server is available"),
    );
    assert.ok(out.includes("Result: NOT VERIFIED. Not checked: patient age."));
    assert.doesNotMatch(out, /Result: Eligible/);
    assert.doesNotMatch(out, /^Eligible:/m);
  });

  test("an unreachable FHIR server: age is not checked", async () => {
    // Bind and immediately close a port so nothing is listening on it.
    const closed = http.createServer();
    await new Promise<void>((resolve) =>
      closed.listen(0, "127.0.0.1", resolve),
    );
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    const originalError = console.error;
    console.error = () => {}; // FhirClient logs the connection error
    try {
      const check = await getPatientAgeCheck(
        fakeRequest({ "x-fhir-server-url": `http://127.0.0.1:${port}/fhir` }),
        "patient-1",
      );
      assert.equal(check.status, "not_checked");
      assert.match(
        check.status === "not_checked" ? check.reason : "",
        /could not be reached/,
      );
    } finally {
      console.error = originalError;
    }
  });

  describe("with a reachable FHIR server", () => {
    const birthYear = new Date().getFullYear() - 43;
    const server = http.createServer((req, res) => {
      if (req.url === "/fhir/Patient/p42") {
        res.setHeader("content-type", "application/fhir+json");
        res.end(
          JSON.stringify({
            resourceType: "Patient",
            id: "p42",
            birthDate: `${birthYear}-01-01`,
          }),
        );
      } else if (req.url === "/fhir/Patient/no-dob") {
        res.end(JSON.stringify({ resourceType: "Patient", id: "no-dob" }));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    const ready = new Promise<string>((resolve) =>
      server.listen(0, "127.0.0.1", () =>
        resolve(
          `http://127.0.0.1:${(server.address() as AddressInfo).port}/fhir`,
        ),
      ),
    );
    after(() => server.close());

    test("reads the age and reports Eligible for a covered code", async () => {
      const url = await ready;
      const check = await getPatientAgeCheck(
        fakeRequest({ "x-fhir-server-url": url }),
        "p42",
      );
      assert.deepEqual(check, { status: "checked", age: 43 });
      assert.ok(respond("99396", "BCBS", check).includes("Result: Eligible"));
    });

    test("no patient ID: age is not checked", async () => {
      const url = await ready;
      const check = await getPatientAgeCheck(
        fakeRequest({ "x-fhir-server-url": url }),
        undefined,
      );
      assert.equal(check.status, "not_checked");
    });

    test("patient without a birth date: age is not checked", async () => {
      const url = await ready;
      const check = await getPatientAgeCheck(
        fakeRequest({ "x-fhir-server-url": url }),
        "no-dob",
      );
      assert.deepEqual(check, {
        status: "not_checked",
        reason: "the patient record has no birth date",
      });
    });
  });
});
