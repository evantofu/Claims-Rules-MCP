/**
 * allowed-hosts.ts
 *
 * Decides which Host header values the MCP server accepts (DNS rebinding
 * protection). The server binds to 0.0.0.0, so without a list any Host is
 * accepted.
 *
 *   ALLOWED_HOSTS=api.example.com,localhost   only these hostnames (ports ignored)
 *   ALLOWED_HOSTS=*                           no Host check (explicit opt-out)
 *   unset                                     the PO_ENV preset below, else
 *                                             localhost, 127.0.0.1 and [::1] only
 */

export const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

const PO_ENV_HOSTS: Record<string, string[]> = {
  dev: ["ts.fhir-mcp.dev.promptopinion.ai"],
  prod: ["ts.fhir-mcp.promptopinion.ai"],
  railway: ["po-community-mcp-production-ffac.up.railway.app"],
};

export type HostPolicy =
  | { mode: "restricted"; hosts: string[]; source: string }
  | { mode: "any"; source: string };

/** "Example.com:8443" -> "example.com"; "[::1]:5000" -> "[::1]". */
const toHostname = (entry: string): string => {
  try {
    const hostname = new URL(`http://${entry}`).hostname;
    if (hostname) return hostname;
  } catch {
    // fall through
  }
  throw new Error(`ALLOWED_HOSTS: "${entry}" is not a valid hostname`);
};

export const resolveAllowedHosts = (
  env: Record<string, string | undefined>,
): HostPolicy => {
  const raw = env["ALLOWED_HOSTS"]?.trim();

  if (raw) {
    const entries = raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    if (entries.includes("*")) {
      if (entries.length > 1) {
        throw new Error(
          'ALLOWED_HOSTS: use "*" on its own to disable the Host check, or list hostnames',
        );
      }
      return { mode: "any", source: "ALLOWED_HOSTS=*" };
    }

    if (entries.length > 0) {
      return {
        mode: "restricted",
        hosts: [...new Set(entries.map(toHostname))],
        source: "ALLOWED_HOSTS",
      };
    }
  }

  const poEnv = env["PO_ENV"];
  const preset = poEnv ? PO_ENV_HOSTS[poEnv] : undefined;
  if (preset) {
    return { mode: "restricted", hosts: preset, source: `PO_ENV=${poEnv}` };
  }

  return { mode: "restricted", hosts: LOCAL_HOSTS, source: "default" };
};
