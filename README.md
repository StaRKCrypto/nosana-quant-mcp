# nosana-quant-mcp

**Live crypto & prediction-market research, scheduled on [Nosana](https://nosana.com) decentralized GPUs — exposed to AI agents over the Model Context Protocol.**

[![Live dashboard](https://img.shields.io/badge/dashboard-nosana--quant--mcp.pages.dev-5ef2c6)](https://nosana-quant-mcp.pages.dev)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-starkcrypto-nosana-quant-mcp-6a8b9cb1/badge.svg)](https://www.tensorblock.co/mcp/servers/github-starkcrypto-nosana-quant-mcp-6a8b9cb1)


**Live demo:** https://nosana-quant-mcp.pages.dev

## Glama listing

[![StaRKCrypto/nosana-quant-mcp MCP server](https://glama.ai/mcp/servers/StaRKCrypto/nosana-quant-mcp/badges/score.svg)](https://glama.ai/mcp/servers/StaRKCrypto/nosana-quant-mcp)

The server is listed on Glama: https://glama.ai/mcp/servers/StaRKCrypto/nosana-quant-mcp. There you can browse its 12 tools and check its quality score, and test it online with the [MCP Inspector](https://glama.ai/mcp/inspector) before installing it.

`nosana-quant-mcp` is an open-source TypeScript MCP server plus a live web console. An agent can:

1. pull **real-time** perpetual-futures data (Hyperliquid, Binance USD-M, Bybit, OKX) and **Polymarket** markets,
2. turn that data into **grounded research prompts** (funding-regime classification, Polymarket briefs, market overviews),
3. **generate and validate Nosana GPU job definitions** for Python, Ollama or vLLM research containers using Nosana's official schema validator (`validateJobDefinition` from `@nosana/kit`),
4. **pin, submit, poll and stop** Nosana GPU jobs through Nosana's real API when a Nosana API key or Solana wallet is configured.

No mock data: every market figure is fetched from the public API at call time, and every response carries its source and `fetchedAt` timestamp.

## Architecture

```
 MCP client (Claude Desktop, Cursor, custom agent)
        │ stdio
        ▼
 ┌──────────────────────── nosana-quant-mcp ────────────────────────┐
 │ src/market.ts   live fetchers: Hyperliquid · Polymarket Gamma ·   │
 │                 Binance futures · Bybit · OKX                     │
 │ src/jobs.ts     job builder (python / ollama / vllm, batch or     │
 │                 service) + embedded stdlib research runner        │
 │                 + official @nosana/kit validateJobDefinition      │
 │ src/nosana.ts   IPFS pin (Nosana IPFS client) · POST /jobs/list   │
 │                 · GET /jobs/{address} · stop · markets · credits  │
 │                 · wallet posting via @nosana/kit jobs program     │
 └───────────────────────────────────────────────────────────────────┘
        │                                            │
        ▼                                            ▼
 public market APIs                     Nosana network (api.nosana.com, IPFS)

 dashboard/  → Cloudflare Pages static console (live feeds, job builder, MCP explorer)
 functions/  → Pages Functions: /api/validate (official validator) and
               /api/nosana/* (read-only proxy for public Nosana endpoints)
```

### How a GPU research job runs

A batch LLM job has two `container/run` ops in the same Nosana **execution group**, so they run in parallel on one node:

- `llm`: `docker.io/ollama/ollama:0.35.1` (model preloaded through a Nosana `Ollama` resource) or `docker.io/vllm/vllm-openai:v0.32.0`. Marked `gpu: true`, with `stop_if_dependent_stops: true`.
- `research`: `python:3.12-slim`, `depends_on: ["llm"]`. It fetches live market data itself, builds the grounded prompt, waits for the model endpoint (reachable at `http://llm:11434` / `http://llm:8000`, since Nosana ops address each other by op id), asks the model, and prints a JSON report between `===NOSANA_QUANT_REPORT_BEGIN===` / `END===` markers in the job logs.

A snapshot of the live data taken when the spec was generated is embedded as `PROMPT_FALLBACK_B64`, used only if the node cannot reach the public APIs at run time.

## Quickstart

```bash
git clone https://github.com/StaRKCrypto/nosana-quant-mcp.git
cd nosana-quant-mcp
npm install
npm run build
npm test            # MCP stdio smoke test against live APIs
```

MCP client config (Claude Desktop / Cursor):

```json
{
  "mcpServers": {
    "nosana-quant": {
      "command": "npx",
      "args": ["-y", "github:StaRKCrypto/nosana-quant-mcp"],
      "env": {
        "NOSANA_API_KEY": "nos_..."
      }
    }
  }
}
```

Credentials are optional. Without them every data, build, validate, pin and job-status tool works; only submitting/stopping spends or needs credentials.

| Variable | Purpose |
| --- | --- |
| `NOSANA_API_KEY` | Nosana API key (`nos_...`) for credit-paid jobs via `POST /jobs/list` |
| `NOSANA_WALLET_KEYPAIR` | Path to a Solana CLI keypair JSON file (pays in NOS on-chain) |
| `NOSANA_WALLET_BASE58` | Base58 Solana secret key (alternative to the file) |

CLI for humans:

```bash
node dist/cli.js hyperliquid '{"coins":["BTC","ETH"]}'
node dist/cli.js polymarket '{"limit":5}'
node dist/cli.js cross '{"coin":"SOL"}'
node dist/cli.js build '{"engine":"ollama","research":"funding_regime"}'
node dist/cli.js markets
node dist/cli.js status
```

## MCP tools

| Tool | What it does | Needs credentials |
| --- | --- | --- |
| `hyperliquid_perp_snapshot` | Live Hyperliquid perps: mark/oracle, 24h change, hourly funding + APR, OI, volume | no |
| `polymarket_snapshot` | Live Polymarket markets by 24h volume: prices, bid/ask, spread, 1d change, liquidity | no |
| `cross_venue_perp` | One coin across Hyperliquid, Binance, Bybit, OKX with funding normalised to APR | no |
| `build_research_prompt` | Grounded system+user prompt from freshly fetched data | no |
| `list_nosana_gpu_markets` | Live Nosana GPU markets, USD/hour, NOS price | no |
| `build_nosana_job` | Builds a Nosana job definition (python / ollama / vllm, batch or serve) and validates it | no |
| `validate_nosana_job` | Official `@nosana/kit` schema validation + GPU/VRAM/secret warnings | no |
| `pin_nosana_job` | Pins a validated job definition to IPFS with Nosana's IPFS client | no |
| `submit_nosana_job` | Pins and posts to a GPU market (`confirm_spend: true` required) | API key or wallet |
| `get_nosana_job` | Job state (QUEUED/RUNNING/COMPLETED/STOPPED), node, IPFS hashes, result | no |
| `stop_nosana_job` | Stops a credit-paid job | API key |
| `nosana_status` | Credential mode, API reachability, credit balance (never prints secrets) | optional |

## Nosana job JSON example (Ollama batch research)

```json
{
  "version": "0.1",
  "type": "container",
  "meta": {
    "trigger": "nosana-quant-mcp",
    "system_requirements": { "vram_total_mb": 9216 }
  },
  "ops": [
    {
      "id": "llm",
      "type": "container/run",
      "args": {
        "image": "docker.io/ollama/ollama:0.35.1",
        "gpu": true,
        "resources": [{ "type": "Ollama", "model": "qwen3.5:9b" }]
      },
      "execution": { "group": "research", "stop_if_dependent_stops": true }
    },
    {
      "id": "research",
      "type": "container/run",
      "args": {
        "image": "docker.io/library/python:3.12-slim",
        "gpu": false,
        "cmd": "python -c \"import base64;exec(base64.b64decode('<runner>').decode())\"",
        "env": {
          "RESEARCH_KIND": "funding_regime",
          "COINS": "BTC,ETH,SOL",
          "ENGINE": "ollama",
          "MODEL": "qwen3.5:9b",
          "LLM_BASE": "http://llm:11434",
          "PROMPT_FALLBACK_B64": "<base64 live-data snapshot>"
        }
      },
      "execution": { "group": "research", "depends_on": ["llm"] }
    }
  ]
}
```

Full generated examples: [`examples/python-research.job.json`](examples/python-research.job.json), [`examples/ollama-research.job.json`](examples/ollama-research.job.json), [`examples/vllm-research.job.json`](examples/vllm-research.job.json).

### Submitting (Nosana API, verified against https://api.nosana.com/api/openapi.json)

```bash
# 1. pin the job definition to IPFS (done by the SDK / pin_nosana_job)
# 2. post it with credits
curl -X POST https://api.nosana.com/jobs/list \
  -H "Authorization: Bearer $NOSANA_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"ipfsHash":"<cid>","market":"<market address>","timeout":3600}'
# -> { "tx": "...", "job": "...", "run": "...", "credits": { "costUSD": ..., "creditsUsed": ... } }

# 3. poll
curl https://api.nosana.com/jobs/<job address>
```

Credit-paid jobs must use `timeout >= 3600` seconds.

## Dashboard

https://nosana-quant-mcp.pages.dev

- Live Hyperliquid perp table, Polymarket leaders and cross-venue funding (BTC/ETH/SOL/HYPE), refreshed every 60 s.
- Interactive Nosana job-spec builder (engine, research type, coins, model, VRAM, service mode) with official-schema validation, copy and download.
- Validator for arbitrary job JSON.
- MCP tool explorer that runs the read-only tools live in the browser.
- Nosana GPU market list and job lookup.

Deploy your own: `npx wrangler pages deploy dashboard --project-name nosana-quant-mcp`.

## Nosana references used

- Job definition schema: https://learn.nosana.com/deployments/jobs/job-definition/schema.html
- Services, execution groups and `depends_on`: https://learn.nosana.com/deployments/jobs/job-definition/services.html
- Jobs API: https://learn.nosana.com/api/jobs.html
- API reference: https://api.nosana.com/api/docs (OpenAPI: https://api.nosana.com/api/openapi.json)
- SDK: `@nosana/kit` (https://www.npmjs.com/package/@nosana/kit)
- Official templates (image versions): https://api.nosana.com/templates/summary

## License

MIT © StaRK Systems
