# Claims Rules MCP — TypeScript Service

This directory contains the TypeScript MCP server used by [Claims AI Agent](https://github.com/evantofu/Claims-Coding-Agent). It exposes billing-rule and FHIR tools and retrieves supporting passages from policy PDFs.

[Project overview and demo](../README.md) · [Devpost](https://devpost.com/software/claims-ai-agent)

## How to use

### 1. Start the service

From this directory:

```bash
npm ci
PORT=5000 npm start
```

The process exposes `POST http://localhost:5000/mcp` and a basic `GET /hello-world` check. Without an explicit `PORT`, the source defaults to 5001.

### 2. Connect your client

Use a Streamable HTTP MCP client. For the Python claims agent, set:

```dotenv
CLAIMS_MCP_URL=http://localhost:5000/mcp
```

Discover the tools and call `GetPayerRequirements` with `cptCode`, `payerName`, and optionally `patientId`. The patient tools also need caller-supplied FHIR headers.

### 3. Add policy evidence

Start Chroma at `localhost:8000` and ingest one folder of PDFs per payer:

```bash
npx tsx ingest.ts <folder> [--payer <name>]
```

This populates the `payer_policies` collection with embeddings, citation metadata, and the payer name (the folder name unless `--payer` is given). Pass `payerFilter` to `GetPayerRequirements` to search only that payer's PDFs. The first embedding call may download the local model. Missing or outdated policy documents limit the returned evidence.

## Development

- `index.ts` starts the server and registers the tools exported by `tools/index.ts`.
- `tools/PayerRequirementsTool.ts` combines `rules/cms_rules.json` with Chroma results.
- `chunker.ts` preserves source metadata for citations.
- `npm run check` runs `tsc --noEmit`, `eslint .`, and the unit tests in `tests/` (`npm test`).

For VS Code debugging, open `index.ts`, select the checked-in **tsx** launch configuration, and start debugging. Ensure the port in your caller matches the process's port.

See the [root README](../README.md) for prerequisites, Chroma installation, FHIR header names, and the repository structure.

## Troubleshooting

- **The agent cannot connect:** check the server's port against `CLAIMS_MCP_URL`.
- **Requests fail with `403 Invalid Host`:** add the hostname the client uses to `ALLOWED_HOSTS`.
- **No policy evidence is returned:** start Chroma, ingest the PDFs, and check the `payer_policies` collection. Baseline rules can still be returned without retrieved evidence.
- **Patient age is unavailable:** verify the FHIR headers and permissions. Age checks can be skipped when patient context is absent.
- **A code is unsupported:** inspect [`rules/cms_rules.json`](rules/cms_rules.json). The bundled database covers a limited set.
- **Docker port forwarding fails** — The [Compose file](../docker-compose-local.yml) forwards host port 55000 to container port 5000. Set `PORT=5000` in the TypeScript service environment and recreate the container. From the host, use `http://localhost:55000/mcp`. For a direct Node run, use port 5000 with `PORT=5000 npm start` or 5001 with plain `npm start`.
