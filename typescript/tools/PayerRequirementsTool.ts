/**
 * PayerRequirementsTool.ts
 *
 * The "Denial Predictor" — core MCP tool for the Claims Agent.
 *
 * Given a CPT code and payer, this tool:
 *   1. Checks cms_rules.json for CMS baseline rules (fast, deterministic)
 *   2. Queries Chroma vectordb for payer-specific PDF evidence (cited)
 *   3. Returns a structured response the agent uses to:
 *      - Decide whether to apply modifiers
 *      - Flag hard stops before submission
 *      - Cite specific PDF sections in its output
 *
 * Follows the exact IMcpTool pattern from PatientAgeTool.ts and PatientIdTool.ts.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import { Request } from "express";
import { IMcpTool } from "../IMcpTool";
import { z } from "zod";
import { FhirUtilities } from "../fhir-utilities";
import { FhirClientInstance } from "../fhir-client";
import { McpUtilities } from "../mcp-utilities";
import { fhirR4 } from "@smile-cdr/fhirts";
import { differenceInYears, isValid, parseISO } from "date-fns";
import * as fs from "fs";
import * as path from "path";
import { formatCitation, Chunk } from "../chunker";
import { getEmbedding } from "../embedding";
import { normalizePayer } from "../payer";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface DenialTrigger {
  trigger: string;
  severity: "high" | "medium" | "low";
  logic_type: "hard_stop" | "documentation_gap" | "modifier_required" | "informational";
  action: string;
}

interface Modifier {
  modifier: string;
  description: string;
  condition: string;
  required: boolean;
  auto_apply: boolean;
}

export interface PayerEvidenceEntry {
  coverage: string;
  cost_share?: string;
  note: string;
  pdf_reference: string;
}

export interface CptRule {
  description: string;
  category: string;
  eligibility: {
    age_min: number;
    age_max: number | null;
    gender: string;
    patient_status: string;
    frequency: string;
  };
  common_modifiers: Modifier[];
  denial_triggers: DenialTrigger[];
  requires_prior_auth: boolean;
  commonly_billed_with: string[];
  payer_evidence?: Record<string, PayerEvidenceEntry>;
  notes: string;
}

export interface CmsRules {
  meta: Record<string, unknown>;
  cpt_codes: Record<string, CptRule>;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const CMS_RULES_PATH = path.resolve(__dirname, "../rules/cms_rules.json");
const CHROMA_COLLECTION_NAME = "payer_policies";

/**
 * Number of PDF chunks to retrieve from Chroma per query.
 * 3 gives enough context for a citation without overwhelming the agent.
 */
const TOP_K_RESULTS = 3;

// ---------------------------------------------------------------------------
// CMS Rules Loader
// ---------------------------------------------------------------------------

/**
 * Loads cms_rules.json once at startup and caches it.
 * Synchronous read is acceptable here — this runs at server init time.
 */
let cmsRulesCache: CmsRules | null = null;

export const getCmsRules = (): CmsRules => {
  if (!cmsRulesCache) {
    const raw = fs.readFileSync(CMS_RULES_PATH, "utf-8");
    cmsRulesCache = JSON.parse(raw) as CmsRules;
  }
  return cmsRulesCache;
};

/**
 * Looks up a code in cms_rules.json. Surrounding whitespace and letter case
 * are ignored, so " g0438" finds "G0438".
 */
export const findCptRule = (
  rules: CmsRules,
  cptCode: string,
): { code: string; rule: CptRule } | null => {
  const code = cptCode.trim().toUpperCase();
  const rule = Object.prototype.hasOwnProperty.call(rules.cpt_codes, code)
    ? rules.cpt_codes[code]
    : undefined;
  return rule ? { code, rule } : null;
};

// ---------------------------------------------------------------------------
// Payer Evidence (cms_rules.json)
// ---------------------------------------------------------------------------

/**
 * Payer names that map to a payer_evidence key in cms_rules.json, after
 * normalizePayer. Medicare Advantage plans set their own policies, so they
 * are deliberately not mapped to "medicare".
 */
const PAYER_EVIDENCE_ALIASES: Record<string, string[]> = {
  medicare: ["medicare", "cms", "original_medicare", "medicare_part_b"],
  bcbs: ["bcbs", "blue_cross_blue_shield", "blue_cross_and_blue_shield"],
};

export const resolvePayerEvidenceKey = (
  rule: CptRule,
  payerName: string,
): string | null => {
  const normalized = normalizePayer(payerName);
  const keys = Object.keys(rule.payer_evidence ?? {});
  for (const key of keys) {
    const aliases = PAYER_EVIDENCE_ALIASES[key] ?? [key];
    if (key === normalized || aliases.includes(normalized)) return key;
  }
  return null;
};

/** Splits a pdf_reference string into its individual references, unchanged. */
export const splitReferences = (pdfReference: string): string[] =>
  pdfReference
    .split(";")
    .map((ref) => ref.trim())
    .filter((ref) => ref.length > 0);

// ---------------------------------------------------------------------------
// Chroma Query
// ---------------------------------------------------------------------------

/**
 * Queries Chroma for payer-specific PDF evidence relevant to a CPT code.
 *
 * Uses getEmbedding from embedding.ts, the same model ingest.ts uses;
 * mismatched models produce meaningless scores.
 *
 * When payerFilter is given, only chunks ingested for that payer
 * (ingest.ts --payer, compared after normalizePayer) are searched.
 *
 * Returns TOP_K_RESULTS chunks with their citation metadata.
 */

/** Chunk metadata as ingest.ts stores it in Chroma. */
type ChunkMetadata = Chunk["metadata"] & { payer?: string; payerKey?: string };

export const queryChroma = async (
  cptCode: string,
  payerName: string,
  payerFilter?: string,
): Promise<{ content: string; citation: string }[]> => {
  try {
    const { ChromaClient, IncludeEnum } = await import("chromadb");

    const client = new ChromaClient({ host: "localhost", port: 8000 });

    // Check if collection exists
    const collections = await client.listCollections();
    const collectionExists = collections.some(
      (c) => c.name === CHROMA_COLLECTION_NAME,
    );

    if (!collectionExists) {
      return [];
    }

    const collection = await client.getCollection({
      name: CHROMA_COLLECTION_NAME,
      embeddingFunction: undefined,
    });

    // Build a natural language query that captures what we're looking for
    // e.g. "BCBS modifier requirements for CPT 99396 preventive visit"
    const queryText = `${payerName} requirements rules coverage for CPT code ${cptCode}`;
    const queryEmbedding = await getEmbedding(queryText);

    const results = await collection.query<ChunkMetadata>({
      queryEmbeddings: [queryEmbedding],
      nResults: TOP_K_RESULTS,
      ...(payerFilter
        ? { where: { payerKey: normalizePayer(payerFilter) } }
        : {}),
      include: [IncludeEnum.documents, IncludeEnum.metadatas],
    });

    const documents = results.documents[0] ?? [];
    const metadatas = results.metadatas[0] ?? [];

    // Map results into { content, citation } pairs, skipping incomplete rows
    const evidence: { content: string; citation: string }[] = [];
    documents.forEach((doc, index) => {
      const metadata = metadatas[index];
      if (doc === null || !metadata) return;

      const chunk: Chunk = { content: doc, metadata };
      evidence.push({ content: doc, citation: formatCitation(chunk) });
    });
    return evidence;
  } catch {
    // Chroma query failure should never crash the MCP server
    return [];
  }
};

// ---------------------------------------------------------------------------
// Patient Context Helpers
// ---------------------------------------------------------------------------

/** Result of trying to read the patient's age from FHIR. */
export type AgeCheck =
  | { status: "checked"; age: number }
  | { status: "not_checked"; reason: string };

/**
 * Reads the patient's age from FHIR for the eligibility check, and says why
 * when it cannot: the response must never treat an unchecked age as eligible.
 */
export const getPatientAgeCheck = async (
  req: Request,
  patientId: string | undefined,
): Promise<AgeCheck> => {
  if (!FhirUtilities.getFhirContext(req)) {
    return {
      status: "not_checked",
      reason:
        "no FHIR server is available for this request (x-fhir-server-url header missing)",
    };
  }
  if (!patientId) {
    return {
      status: "not_checked",
      reason: "no patient ID was given or found in the FHIR context",
    };
  }

  let patient: fhirR4.Patient | null;
  try {
    patient = await FhirClientInstance.read<fhirR4.Patient>(
      req,
      `Patient/${patientId}`,
    );
  } catch {
    return {
      status: "not_checked",
      reason: "the FHIR server could not be reached or returned an error",
    };
  }

  if (!patient) {
    return {
      status: "not_checked",
      reason: `patient ${patientId} was not found on the FHIR server`,
    };
  }
  if (!patient.birthDate) {
    return { status: "not_checked", reason: "the patient record has no birth date" };
  }

  const birthDate = parseISO(patient.birthDate);
  if (!isValid(birthDate)) {
    return {
      status: "not_checked",
      reason: `the patient's birth date "${patient.birthDate}" could not be parsed`,
    };
  }

  return { status: "checked", age: differenceInYears(new Date(), birthDate) };
};

/** Patient ID from the token or header, or undefined if absent or unreadable. */
const getPatientIdFromContext = (req: Request): string | undefined => {
  try {
    return FhirUtilities.getPatientIdIfContextExists(req) ?? undefined;
  } catch {
    return undefined;
  }
};

// ---------------------------------------------------------------------------
// Eligibility Check
// ---------------------------------------------------------------------------

export interface EligibilityAssessment {
  verdict: "eligible" | "not_eligible" | "not_verified";
  lines: string[];
}

const BLOCKING_COVERAGE = new Set(["not_covered", "not_applicable"]);

/**
 * Combines payer coverage from cms_rules.json with the age check.
 *
 * The verdict is "eligible" only when the payer entry says "covered" and the
 * patient's age was actually checked and is in range. A not_covered or
 * not_applicable entry (e.g. Medicare for 99396) or an out-of-range age is
 * "not_eligible"; anything left unchecked is "not_verified".
 */
export const assessEligibility = (
  rule: CptRule,
  payerName: string,
  ageCheck: AgeCheck,
): EligibilityAssessment => {
  const lines: string[] = [];
  const unchecked: string[] = [];
  let blocked = false;

  // Payer coverage
  const key = resolvePayerEvidenceKey(rule, payerName);
  const evidence = key ? rule.payer_evidence?.[key] : undefined;
  if (!key || !evidence) {
    lines.push(
      `Payer coverage: NOT CHECKED. No payer_evidence entry for "${payerName}".`,
    );
    unchecked.push("payer coverage");
  } else if (BLOCKING_COVERAGE.has(evidence.coverage)) {
    blocked = true;
    lines.push(
      `[HARD STOP] Payer coverage (${key}): ${evidence.coverage}. ${evidence.note}`,
    );
  } else if (evidence.coverage === "covered") {
    lines.push(`Payer coverage (${key}): covered`);
  } else {
    lines.push(
      `Payer coverage (${key}): ${evidence.coverage}. Verify with the plan before billing.`,
    );
    unchecked.push(`payer coverage (${evidence.coverage})`);
  }

  // Age
  const { age_min, age_max } = rule.eligibility;
  const range = `${age_min}–${age_max ?? "∞"}`;
  if (ageCheck.status === "not_checked") {
    lines.push(
      `Age: NOT CHECKED, because ${ageCheck.reason}. This code requires age ${range}.`,
    );
    unchecked.push("patient age");
  } else if (
    ageCheck.age < age_min ||
    (age_max !== null && ageCheck.age > age_max)
  ) {
    blocked = true;
    lines.push(
      `[HARD STOP] Patient age ${ageCheck.age} is outside the eligible range (${range}) for this code`,
    );
    lines.push(
      "Action: Verify patient DOB and select the correct age-banded CPT code.",
    );
  } else {
    lines.push(`Age: patient age ${ageCheck.age} is within ${range}`);
  }

  lines.push(
    `Not checked by this tool: gender ${rule.eligibility.gender}, ` +
    `${rule.eligibility.patient_status} patient, frequency ${rule.eligibility.frequency}`,
  );

  if (blocked) {
    lines.push("Result: NOT ELIGIBLE. Resolve the hard stop above before billing.");
    return { verdict: "not_eligible", lines };
  }
  if (unchecked.length > 0) {
    lines.push(`Result: NOT VERIFIED. Not checked: ${unchecked.join(", ")}.`);
    return { verdict: "not_verified", lines };
  }
  lines.push("Result: Eligible on payer coverage and patient age.");
  return { verdict: "eligible", lines };
};

// ---------------------------------------------------------------------------
// Response Formatter
// ---------------------------------------------------------------------------

/**
 * Formats the final structured response string.
 *
 * This is what the agent reads and quotes to the user.
 * Designed to be parseable as plain text — no JSON in the response
 * so the agent can embed it naturally in a clinical billing note.
 */
export const formatResponse = (params: {
  cptCode: string;
  payerName: string;
  cmsRule: CptRule;
  ageCheck: AgeCheck;
  pdfEvidence: { content: string; citation: string }[];
}): string => {
  const { cptCode, payerName, cmsRule, ageCheck, pdfEvidence } = params;

  const lines: string[] = [];

  // Header
  lines.push(`=== PAYER REQUIREMENTS: CPT ${cptCode} | Payer: ${payerName} ===`);
  lines.push(`Description: ${cmsRule.description}`);
  lines.push(`Category: ${cmsRule.category}`);
  lines.push(`Prior Auth Required: ${cmsRule.requires_prior_auth ? "YES" : "No"}`);
  lines.push("");

  // Eligibility
  lines.push("--- ELIGIBILITY ---");
  lines.push(...assessEligibility(cmsRule, payerName, ageCheck).lines);
  lines.push("");

  // Modifiers
  lines.push("--- MODIFIERS ---");
  if (cmsRule.common_modifiers.length === 0) {
    lines.push("No standard modifiers for this code.");
  } else {
    for (const mod of cmsRule.common_modifiers) {
      const flag = mod.required ? "[REQUIRED]" : "[OPTIONAL]";
      const autoFlag = mod.auto_apply ? " [AUTO-APPLY]" : "";
      lines.push(`Modifier ${mod.modifier} ${flag}${autoFlag}`);
      lines.push(`  Condition: ${mod.condition}`);
    }
  }
  lines.push("");

  // Denial Triggers — sorted by severity (high first)
  lines.push("--- DENIAL TRIGGERS ---");
  const severityOrder = { high: 0, medium: 1, low: 2 };
  const sortedTriggers = [...cmsRule.denial_triggers].sort(
    (a, b) => severityOrder[a.severity] - severityOrder[b.severity],
  );

  for (const dt of sortedTriggers) {
    const severityLabel =
      dt.severity === "high"
        ? "🔴 HIGH"
        : dt.severity === "medium"
        ? "🟡 MEDIUM"
        : "🟢 LOW";

    lines.push(`${severityLabel} | ${dt.logic_type.toUpperCase()} | ${dt.trigger}`);
    lines.push(`  Action: ${dt.action}`);
  }
  lines.push("");

  // Payer evidence from cms_rules.json, verbatim so the agent can quote it
  const evidenceKey = resolvePayerEvidenceKey(cmsRule, payerName);
  const evidence = evidenceKey ? cmsRule.payer_evidence?.[evidenceKey] : undefined;
  if (evidenceKey && evidence) {
    lines.push(
      `--- PAYER EVIDENCE (rules/cms_rules.json → cpt_codes.${cptCode}.payer_evidence.${evidenceKey}) ---`,
    );
    lines.push(`Coverage: ${evidence.coverage}`);
    if (evidence.cost_share) lines.push(`Cost share: ${evidence.cost_share}`);
    lines.push(`Note: "${evidence.note}"`);
    lines.push("References:");
    for (const ref of splitReferences(evidence.pdf_reference)) {
      lines.push(`  - ${ref}`);
    }
  } else {
    lines.push("--- PAYER EVIDENCE (rules/cms_rules.json) ---");
    const available = Object.keys(cmsRule.payer_evidence ?? {});
    lines.push(
      `No payer_evidence entry for "${payerName}" on CPT ${cptCode}. ` +
      (available.length > 0
        ? `Entries exist for: ${available.join(", ")}. `
        : "") +
      "Payer coverage was not checked.",
    );
  }
  lines.push("");

  // Payer-specific PDF evidence
  lines.push("--- PAYER POLICY PDF EXCERPTS (vectordb) ---");
  if (pdfEvidence.length === 0) {
    lines.push(
      `No policy PDF excerpts found for ${payerName}. ` +
      `Ingest ${payerName} policy PDFs with ingest.ts to add them.`,
    );
  } else {
    pdfEvidence.forEach((evidence, i) => {
      lines.push(`Evidence ${i + 1}:`);
      lines.push(`  Citation: ${evidence.citation}`);
      lines.push(`  Excerpt: ${evidence.content.substring(0, 300).trim()}...`);
      lines.push("");
    });
  }

  // Commonly billed with
  if (cmsRule.commonly_billed_with.length > 0) {
    lines.push("--- COMMONLY BILLED WITH ---");
    lines.push(cmsRule.commonly_billed_with.join(", "));
    lines.push("");
  }

  // Notes
  if (cmsRule.notes) {
    lines.push("--- NOTES ---");
    lines.push(cmsRule.notes);
  }

  return lines.join("\n");
};

// ---------------------------------------------------------------------------
// Tool Registration
// ---------------------------------------------------------------------------

class PayerRequirementsTool implements IMcpTool {
  registerTool(server: McpServer, req: Request) {
    server.registerTool(
      "GetPayerRequirements",
      {
        description:
          "Retrieves payer-specific billing requirements, modifier rules, and denial risk " +
          "for a given CPT code. Combines CMS baseline rules with payer PDF evidence. " +
          "Use this before finalizing any claim to run a pre-flight denial check.",
        inputSchema: {
          cptCode: z
            .string()
            .describe(
              "The CPT procedure code to check, e.g. '99396' or '96127'",
            )
            .nonempty(),
          payerName: z
            .string()
            .describe(
              "The patient's insurance payer, e.g. 'BCBS', 'Cigna', 'Aetna'. " +
              "Used to filter payer-specific PDF evidence from the vectordb.",
            )
            .nonempty(),
          patientId: z
            .string()
            .describe(
              "The patient's FHIR ID. Optional if patient context already exists. " +
              "Used to run age-based eligibility checks against CMS rules.",
            )
            .optional(),
          payerFilter: z
            .string()
            .describe(
              "Optional. Only search policy PDFs ingested for this payer " +
              "(the --payer name given to ingest.ts, case-insensitive). " +
              "Omit to search all ingested PDFs.",
            )
            .optional(),
        },
      },
      async ({ cptCode, payerName, patientId, payerFilter }) => {
        // Resolve patient ID from context if not provided
        if (!patientId) {
          patientId = getPatientIdFromContext(req);
        }

        // Load CMS baseline rules
        let cmsRules: CmsRules;
        try {
          cmsRules = getCmsRules();
        } catch {
          return McpUtilities.createTextResponse(
            "ERROR: Could not load cms_rules.json. Verify the file exists at rules/cms_rules.json.",
            { isError: true },
          );
        }

        // Look up the CPT code
        const found = findCptRule(cmsRules, cptCode);
        if (!found) {
          return McpUtilities.createTextResponse(
            `CPT code ${cptCode} is not in the CMS rules database. ` +
            `Currently supported codes: ${Object.keys(cmsRules.cpt_codes).join(", ")}. ` +
            `Add the code to rules/cms_rules.json to enable denial prediction.`,
            { isError: true },
          );
        }

        const { code, rule: cmsRule } = found;

        // Read the patient's age for the eligibility check, if FHIR allows
        const ageCheck = await getPatientAgeCheck(req, patientId);

        // Query Chroma for payer-specific PDF evidence
        const pdfEvidence = await queryChroma(
          code,
          payerName,
          payerFilter,
        );

        // Format and return the structured response
        const response = formatResponse({
          cptCode: code,
          payerName,
          cmsRule,
          ageCheck,
          pdfEvidence,
        });

        return McpUtilities.createTextResponse(response);
      },
    );
  }
}

export const PayerRequirementsToolInstance = new PayerRequirementsTool();