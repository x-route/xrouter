<p align="center">
  <img src="assets/logo.png" alt="xrouter" width="160">
</p>

# xrouter

xrouter connects [ModelWorks](https://modelworks.ai) circuits to AI coding agents like [OpenCode](https://opencode.ai) — routing direct to high-performance datacenters, **on your own machine**.

## Why xrouter

- **Direct from the datacenter.** Requests route straight to the high-performance datacenters actually running the model — no aggregator in the middle marking up prices. You see the exact circuit and its real price on every request, and savings pass through to you.
- **Private by architecture.** It all runs on your machine: a localhost-only proxy, credentials on your own disk, your token never in a config file. History is local, metadata-only — no request or response bodies, ever.
- **Cheaper by design.** A local optimizer compacts your agent's context before it hits the wire — same work, fewer billed tokens — and strategies like `cheapest` and `balanced` always pick the best-priced circuit. On long sessions the savings are big: [up to 65% lower cost](#benchmarks) on a real 81K-token agent transcript, with answer quality at parity.
- **Transparent, not a black box.** Open source, inspectable model catalog, printable agent config (`xrouter agent opencode --print`). xrouter appends to your agent setup — it never silently replaces anything.

## Install

```bash
curl -fsSL https://raw.githubusercontent.com/x-route/xrouter/main/install/install.sh | bash
```

Downloads xrouter to `~/.xrouter/`. If Node 18+ isn't installed, the script automatically downloads a bundled Node binary.

## Quick start

```bash
# 1. Set up — logs you in (browser OAuth), then picks your default model and agent
xrouter init

# 2. Launch OpenCode
cd my-project
xrouter
```

In OpenCode, run `/models`. Under the **ModelWorks** provider you'll see:

```text
[DeepSeek V4.1 Flash] Auto Route
[DeepSeek V4.1 Flash] openscale/deepseek-v41-flash
[DeepSeek V4.1 Flash] novita/deepseek-v41-flash
```

`Auto Route` is a virtual model: when the proxy sees it, it routes to an available circuit in that family. Pinned circuits use `[Family] <repo_handle>/<repo_name>`.

To inspect a circuit:

```bash
xrouter models describe c-v9aqpu1yzmqyc99yuuhfb7d4
```

## What it does

Under the hood, it:

- **Authenticates** via OAuth (browser-based login to your ModelWorks account)
- **Bundles a catalog** of models and circuits — no per-project setup required
- **Routes** a model family (e.g. `deepseek-v4.1-flash`) to the best circuit for your usage using a strategy — `optimal` (default), `cheapest`, `fastest`, `balanced`, … — or pins a specific circuit
- **Proxies** all requests through a local HTTP server that injects your auth token — so it never appears in config files or `--print` output
- **Appends** a `modelworks` provider and the ModelWorks x.MCP server to OpenCode without removing your existing providers or plugins
- **Records** every circuit run and routing miss to the global config home's metrics ledger — status, cost in credits, tokens, timing — a per-run price ledger on your own disk, so what cheaper routing and the input optimizer save is measured per run, not guessed from a vendor's aggregate dashboard (`xrouter agent history`, `xrouter metrics`, `xrouter wallet`)
- **Summarizes the session at exit** — a table of circuits, runs, tokens, wallet-billed cost, and context-optimizer stats printed when the agent exits

## xrouter vs OpenRouter

- **They're a middleman.** OpenRouter sits between you and the providers, routes where the margin works for them, and you can't see which provider actually served you or at what real price. When a route costs less than what you're charged, the difference stays with the router — savings only reach you when they decide to share them.
- **We route straight to the source.** ModelWorks circuits are compute repos set up by the datacenter operators themselves. xrouter connects directly to the machines running the model — the price you see is the operator's own price, and any saving passes through to you.
- **Every request is auditable.** You see which circuit served each turn, what it cost, and the tokens it billed — in a local ledger on your own disk.

## Benchmarks

Measured, not promised — run against the live DeepSeek V4.1 Flash circuit with a real ~81K-token agent transcript. Full harness and methodology: [benchmarks/](benchmarks/README.md).

| Variant | Tokens sent | List cost | Saving |
| --- | --- | --- | --- |
| Raw transcript | 80,964 | $0.89 | — |
| + llmtrim (lossless trim) | 73,584 | $0.87 | −1.5% |
| + context optimizer | **25,688** | **$0.31** | **−65%** |

The context optimizer froze the session's settled history into 25 compartments and served a 68% smaller body. Answer quality held at the model's own nondeterminism baseline (token-overlap 0.245 vs 0.249 — raw re-asked the same question twice), so the compaction lost nothing the answer needed. Below the compaction trigger, xrouter honestly serves the raw shape and claims nothing. Wallet debits reconciled to the cent.

## First-run setup

`xrouter init` runs the setup wizard. The first menu is the **agent harness** — where other tools ask which model provider you want, xrouter is the provider, so it asks which harness you drive instead. The menu lists supported harnesses actually installed on your machine (a live PATH scan — no cached list to go stale). Install a new supported harness at any time: the next `xrouter` launch notices and prints a one-line hint (`[xrouter] New harness detected: <name>. Run 'xrouter agent set' to switch.`), and `xrouter agent set` (or re-running the wizard) switches you over. Nothing ever auto-switches or auto-installs — your saved default keeps launching until you say otherwise):

1. **Pick your default agent harness** — `opencode`, `opencode-desktop`, or `abacus`, whichever are installed
2. **Log in** to your ModelWorks account (inline OAuth, skipped when already logged in)
3. **Wallet check** — routing fails on an empty wallet
4. **Default model** — a fuzzy-searchable picker over the live catalog: type to filter by family, vendor, or circuit name, then pick a specific circuit or the recommended **Auto Route** router

Each step is asked only once (tracked internally, so re-running `xrouter init` is always safe; `xrouter init --force` resets and re-asks). To change a default directly:

```bash
xrouter agent set [name]                   # no name → interactive pick of the installed harnesses
xrouter models set gpt                      # exact UID, unique fuzzy match, or interactive pick
```

## Commands

```
xrouter                                    Launch the default agent (your default harness)
xrouter <session-id>                       Smart resume: launch the default harness and resume that session
xrouter init [--force]                     Run the setup wizard (harness menu + login + wallet check + model); --force resets

xrouter models list [--long] [--refresh]   Models, pricing, latency, speed
xrouter models search <query> [--refresh]  Search the model catalog
xrouter models describe <circuit_uid>      Show details for a circuit
xrouter models set [query]                 Set the default model (no arg → interactive picker)

xrouter agent list                         List available agents
xrouter agent describe <name>              Show agent details
xrouter agent set [name]                   Set the default agent (no arg → interactive pick)
xrouter agent opencode [args]              Start proxy + launch OpenCode
xrouter agent opencode --print             Show injected config, don't launch
xrouter agent opencode-desktop             Launch OpenCode Desktop with models
xrouter agent opencode-desktop --print     Show injected config, don't launch
xrouter agent abacus [args]                Start proxy + launch Abacus (chat-completions wire)
xrouter agent abacus --print               Show injected launch env, don't launch
xrouter agent history [run-uid]            Show run history
xrouter agent history --user <name>        Filter by caller username
xrouter agent history --circuit <uid>      Filter by circuit UID

xrouter auth login                         OAuth flow → store credentials
xrouter auth logout                        Revoke + delete credentials
xrouter auth status                        Show current user

xrouter wallet [balance]                   Wallet balance (credits, overage, earnings)
xrouter wallet transactions [list]         Transaction history (date, txn id, type, credits)
         [--page N] [--limit N] [--type CREDIT|DEBIT]
xrouter wallet transactions describe <id>  Full detail for one transaction, including the
                                         circuit and run behind a deduction
xrouter wallet reload [product_id]         Buy a credit pack — saved card, or Stripe
                                         checkout in your browser

xrouter metrics                             Totals (runs, misses, credits spent),
                                         usage profile, per-circuit health
xrouter --json metrics                    Same, as JSON

xrouter logs                               Show the latest session log (requests,
                                         misses, token refreshes)
xrouter logs --list                        List session logs
xrouter logs --lines 50                    Tail the last 50 lines

xrouter optimize                          Ask the AI advisor how to tune your
                                         routing from your own stats (one cheap
                                         circuit call; prints a suggestion)
xrouter optimize --apply                  Write the accepted suggestions to
                                         config.json

xrouter config list                        Every config key, its effective value, and the
                                          config file path
xrouter config get <key>                   Print one key's value
xrouter config set <key> <value>           Set a key (validated before writing)
xrouter config unset <key>                 Remove a key, returning to its default
xrouter config path                        Print the config directory

xrouter --help | -h
xrouter --version | -v
xrouter --debug                            Verbose proxy logging to the config home's debug.log
xrouter --verbose                          Proxy request logging to stderr
```

## How it works


### Resuming where you left off

Your harness keeps its own conversation ids. When you quit, xrouter asks
the harness for the freshest one and prints it with the exit summary:

```
Last opencode session: ses_abc123 · H2 amplitude spec review
Resume:                xrouter ses_abc123
```

Run that line back and the default harness launches with that session
resumed — `opencode -s <id>`, `abacus -r <id>`, the harness's own flag,
never a shim. Unique id prefixes are accepted (abacus semantics); a miss
or an ambiguous prefix just launches fresh with a one-line notice, and
nothing about the resume ever blocks or changes routing. The id is also
copied into your clipboard-ready terminal buffer — everything works piped
from history.

### The catalog

xrouter loads its catalog through a four-step chain (spec: `api/spec/2026-12-31-xrouter-snapshot.md`):

1. **Snapshot** (`~/.config/xrouter/snapshot.json`) — one conditional `GET /api/xrouter/catalog`, no auth needed. The platform pre-computes the whole catalog hourly in-cluster (`aihub-agents-xrouter-snapshot` CronJob) and serves it with an ETag, so an unchanged hour costs ~100 bytes (HTTP 304) and `models list` triggers zero per-circuit API calls.
2. **Stale snapshot** — if the fetch fails (e.g. offline), a snapshot fetched in the last 24h is served with a warning.
3. **Per-circuit resolve** — the bundled manifest resolved live against the API (5 calls per circuit), cached in `~/.config/xrouter/catalog-cache.json` for 15 minutes. Force with `XROUTER_CATALOG_MODE=resolve`.
4. **Bundled manifest** — offline fallback.

The snapshot carries everything the router needs per circuit (live adaptor, pricing, stats, ZDR verification, deprecation), and the manifest contributes the curated layer: family display names, model metadata, routing defaults, and manual enable/weight flags. Recently deprecated circuits stay in the snapshot for ~30 days as unavailable tombstone rows with a `deprecated_at` date.

If your pinned default model (`xrouter models set <id>`) is no longer available — retired upstream or deprecated — the next session tells you so (with the deprecation date when known) and offers the picker again; `--print`/piped sessions note it on stderr and fall back to the default family.

### The proxy

When you run `xrouter`, it:

1. Starts a local HTTP proxy on a random port (`127.0.0.1` only)
2. Builds an OpenCode config where all ModelWorks URLs point to the proxy
3. Writes the config to a temp file and launches OpenCode via `OPENCODE_CONFIG`

The proxy:

- **Injects auth** — adds `Authorization: Bearer <token>` to every forwarded request, overriding any client-sent auth header
- **Routes** — reads the `model` field and rewrites the request to the selected circuit's adaptor
- **Streams** — passes SSE/NDJSON/JSON responses through without buffering
- **Refreshes on 401** — automatically refreshes the access token and retries
- **Fails over** — for family routes, tries the next circuit on connection errors, 429/5xx, or an error payload before the stream starts
- **Saves run history** — captures the `X-Circuit-Run-Uid` response header and fetches the run record after the stream completes
- **Shuts down** when OpenCode exits

The injected config contains **no secrets** — only `localhost` URLs with ephemeral ports. `xrouter agent opencode --print` output is safe to share.

### Exit summary

When the agent exits, xrouter prints a session summary to stderr:

```
[xrouter] session summary — 52 requests routed · 52 runs · 0 misses

Circuit                                         Runs         Tokens (in/out)  Cost  Avg
──────────────────────────────────────────────  ────  ──────────────────────  ────
deepseek-v4.1-flash/novita/deepseek-v4-1-flash    52  ≈201.4k in / ≈8.2k out     —  3.6s
──────────────────────────────────────────────  ────  ──────────────────────  ────
totals                                            52  ≈201.4k in / ≈8.2k out  0.207 cr billed (wallet)  avg run 3.6s

  context optimizer   router active · 29 turns · 262k→194k wire (26% saved)
                      27 cache-stable / 2 busts · 31 one-shot calls filtered · 1 historian run
```

- **Runs / Avg / miss counts** come from the run ledger (run records fetched as each stream completes)
- **Tokens** — exact when the platform's run records carry them; otherwise counted from the actual wire bytes and marked `≈`
- **Cost** — the wallet-debit delta since launch, the session's true billed cost; falls back to the local ledger when the wallet is unreachable
- **The context optimizer block** — per-process stats (turns, wire shrinkage, cache stability, filtered one-shot harness calls, historian runs); shows how to enable it when off

### Routing strategies

Auto Route picks a valid circuit in the family, then orders the candidates using `routing_strategy` from the global `config.json`:

- `optimal` (default) — validity first, then the lowest **expected cost for your own usage**: xrouter prices each circuit against your local metrics (average input/output tokens from your recent runs, plus the current request's size), so a cheap-input circuit wins for long-context sessions and a cheap-output one wins when you generate a lot
- `balanced` — weighted blend of price, latency, and reliability
- `cheapest` — lowest expected cost for your usage profile
- `fastest` — lowest observed latency, then highest tokens/sec
- `reliable` — prefer green availability, then lowest error rate and price
- `weighted` — weighted random by manifest weight
- `random` / `round-robin`

Only circuits with a RUNNING primary version are eligible. Circuits that failed recently, or that the platform flags as unhealthy, are demoted to the failover tail — kept, never dropped, so a request still finds a valid circuit. Benching is derived from the local metrics ledger and survives restarts.

See what the router sees: `xrouter metrics` — total runs, misses, credits spent (local ledger), your usage profile, and per-circuit health.

**What xRouter did, and why.** Misses are recorded at every failover seam with a reason — `http_429` (rate limit), `http_5xx` (server error), `http_4xx` (the circuit's vendor auth or model is broken), `sse_error` (error payload mid-stream), `connection` — and fed to the benching rules, so a circuit that keeps failing stops being picked. A miss is recorded even when there is nothing to fail over to. Every session also writes a narrative log to `~/.config/xrouter/logs/session-*.log` — each routed request, the candidate plan, which circuit served and how long it took, every miss and token refresh — read the latest with `xrouter logs` (or `xrouter logs --list`). And the catalog never serves stale data silently: if a refresh fails or the token is missing, a warning prints and lands in the log.

**Routing preferences.** Two soft preferences shape the ranking inside the healthy tier (demoted, never dropped — and fully deterministic, so consecutive requests keep hitting the same circuit and its prefix cache stays warm):

- `prefer_zdr` (default `true`) — zero-data-retention circuits rank above retaining ones. For the hard guarantee use `zdr_only` (requests dead-end rather than route to a retaining circuit).
- `preferred_country` (default `any`) — circuits hosted in your country rank first, using the platform's per-circuit country data. Authors who declare `provider.regions` in their circuit.json are authoritative (`US`); otherwise the platform GeoIPs the endpoint's public IP (`US~`, best-effort — a CDN edge may report the edge's country, not the origin's). An explicit country outranks the ZDR preference.

**`xrouter optimize` — the AI advisor.** One cheap, user-invoked call to a circuit from your own catalog, over your real ledger stats. It suggests `routing_strategy` / `default_circuit` with a rationale citing your numbers; every suggestion is validated (known enum values, circuit exists, respects your `prefer_zdr` / `preferred_country`) before it is shown, and nothing is written without `--apply`. No per-request AI anywhere — the router stays deterministic and cache-friendly.

### What gets injected

One `modelworks` provider and the global **ModelWorks x.MCP** server, appended to your OpenCode config — existing providers, plugins, and settings are left untouched. Models appear as `[Family] Auto Route` (family router) or `[Family] <repo_handle>/<repo_name>` (pinned circuit); the config itself carries no secrets, so `xrouter agent opencode --print` output is safe to share.

### Config home

xrouter keeps everything in a single global config home — `~/.config/xrouter/` (XDG-aware; override the whole directory with `XROUTER_CONFIG_DIR`):

```
~/.config/xrouter/
├── config.json      # default_agent, routing_strategy, input_optimizer, default_circuit
├── state.json       # last_agent
├── metrics/         # the routing-stats ledger (runs, misses, usage profile)
├── logs/            # per-session narrative logs (requests, misses, refreshes)
├── runs/            # legacy per-run files (imported into metrics/, then read-only)
├── debug.log        # verbose proxy logging (xrouter --debug)
├── credentials.json # OAuth tokens (auth login)
└── client.json      # OAuth client registration
```

Nothing is written to the current working directory — run `xrouter` from anywhere. `config.json` holds the default agent, `routing_strategy` (default `optimal`), and an optional `default_circuit` (circuit UID) for advanced users who want a specific starting model. If `default_circuit` is unset, `xrouter` starts the manifest's default family router (`Auto Route`). `metrics/events.jsonl` is the single source of truth for routing stats — one line per circuit run (metadata only: run UID, circuit, status, cost, tokens, timing) and one per routing miss — no request or response bodies, ever. Legacy per-run files under `runs/` are imported into the ledger once and left as a read-only backup.

Bare `xrouter` auto-creates the config home on first run and works with defaults, but `xrouter init` is the way to log in and pick your defaults. Use `xrouter init --force` to reset config and state and re-run the wizard.

**Upgrading from quack:** the config home moved from `~/.config/quack/` to `~/.config/xrouter/` in the xRouter rename. On first use after upgrading, `credentials.json` and `client.json` are copied over automatically — you stay logged in.

## Configuration

### API host

Default: `https://modelworks.ai`. Override with:

```bash
XROUTER_API_BASE=http://localhost:8080 xrouter auth login
# or
xrouter auth login --api-base http://localhost:8080
```

### Global flags

A few flags are program-level: they go **before** the subcommand (`xrouter --json models list`, not `xrouter models list --json`).

| Flag | Effect |
| --- | --- |
| `--json` | Machine output. Commands that list things (`models list`, `models search`, `agent list`, `history`, `wallet balance`, `wallet transactions`) print raw JSON payloads instead of tables and hints. |
| `--quiet` | Suppresses hint lines and the spinner. Data (tables, results) still prints. |
| `--yes` | Answers confirmation prompts with "yes" — for scripts. |
| `--api-base <url>` | Same as the `XROUTER_API_BASE` env var. |

Also: color is enabled only when stdout is a TTY and `NO_COLOR` is unset, and piped tables print at natural width (no truncation to 80 columns). Unknown commands get a did-you-mean suggestion.

### Config file

User settings live in the global `config.json` (path: `xrouter config path`, by default `~/.config/xrouter/config.json`). Edit them through the validated commands rather than by hand:

```bash
xrouter config list                        # every key + effective value
xrouter config get routing_strategy        # one key
xrouter config set default_agent opencode  # validated before writing
xrouter config unset default_circuit       # back to Auto Route
```

| Key | Values | Default |
| --- | --- | --- |
| `default_agent` | an installed agent (`xrouter agent list`) | picked interactively |
| `default_circuit` | a circuit UID (`xrouter models set`) | Auto Route |
| `routing_strategy` | `optimal` `balanced` `cheapest` `fastest` `reliable` `weighted` `random` `round-robin` | `optimal` |
| `input_optimizer` | `none` `llmtrim` | `none` |
| `prefer_zdr` | `true` `false` | `true` |
| `preferred_country` | `any` or an ISO 3166-1 alpha-2 code (e.g. `US`, `DE`) | `any` |
| `proxy_port` | `1`–`65535` (the session proxy's preferred local port; abacus's registered provider names it) | `19770` |
| `zdr_only` | `true` `false` | `false` |

`xrouter config set` validates before writing — an unknown agent, circuit, or enum value is rejected with the valid choices (and a did-you-mean for typos) instead of corrupting the config. A hand-edited `config.json` that no longer parses produces an actionable error naming the file, not a stack trace; unknown keys are dropped with a warning.

Set `input_optimizer` in the global `config.json` (or run `xrouter config set input_optimizer llmtrim`) to optimize request bodies before they are sent to the selected circuit:

`llmtrim` runs locally through its WebAssembly build; no separate install, daemon, or network call is needed. It uses llmtrim's `safe` preset, which is **input-only**: it performs deterministic, lossless transforms (for example compacting JSON into TOON format) without injecting output-shaping instructions. The WASM asset is bundled with xrouter, so the curl installer remains self-contained.

Optimization is applied only to circuit/adaptor query requests, after model routing. Any optimizer failure leaves the original request untouched.

### Router context optimizer

For long sessions, enable the shadow-transcript context optimizer instead: `xrouter config set context_optimizer router` plus a `historian_model` (the circuit its compaction calls bill to). It mirrors each session's transcript to `~/.config/xrouter/context/`, freezes settled history into compartments in the background, and serves later turns with the frozen parts spliced into a `<history>` block — same work, far fewer billed tokens. It stays out of the way below the compaction threshold and never rewrites Magic-Context-marked bodies. Inspect everything with the `xrouter context` group: `list`, `show <uid> [--turn N]`, `stats`, `cost <uid>`, and `purge`.

Harnesses fire recurring one-shot background calls (Abacus's AUTO-mode permission judge, its reply predictor) that each anchor differently and never continue. The optimizer holds a transcript's first request in memory and only registers it as a session when a second request extends it — real conversations always continue, one-shots never do, so the registry stays clean. Held one-shots are still counted honestly (`One-Shot Call(s)` in `xrouter context stats` and the exit summary); nothing is ever suppressed on the wire.

### Credentials

Stored globally at `~/.config/xrouter/` (not per-project):

```
~/.config/xrouter/
├── client.json          # OAuth client (DCR) — created once
├── credentials.json     # access_token, refresh_token, expires_at — chmod 0600
├── snapshot.json        # server-side catalog snapshot + ETag (primary catalog source)
└── catalog-cache.json   # per-circuit resolve cache (degraded path; XROUTER_CATALOG_MODE=resolve)
```

### Agents

xrouter supports multiple agents via a plugin system. Currently built-in:

- **opencode** — [OpenCode](https://opencode.ai) CLI (V2 with MCP 2.0 support)
- **opencode-desktop** — [OpenCode Desktop](https://opencode.ai/desktop) (macOS, Windows, Linux)
- **abacus** — [Abacus](https://abacus.empero.org), Empero's terminal coding agent. Launches through a named `modelworks` provider that xrouter registers in `~/.abacus/config.toml` (port **19770**, change with `xrouter config set proxy_port <port>`), so abacus shows `modelworks/<model>` in its header and lists the ModelWorks catalog under a named provider in `/model` — the `[ Router ]`-badged family rows (auto-route with failover: xrouter picks the serving circuit) each followed by that family's specific circuits (`family/user/model`, pin one user's circuit and bypass routing). Vendor rundown for routers and the owning user for circuits show in the row details. That registration needs the local proxy on the pinned port; when the port is busy (a second xrouter session) or the file is unwritable, the launch falls back to the pure-env bridge (`ABACUS_BASE_URL` → the proxy, `ABACUS_MODEL` → your default circuit), which abacus labels `cli/<model>`. Wire either way: `--protocol chat-completions` (the proxy also serves the OpenAI-conventional `POST /chat/completions` and `GET /models`). Install from [github.com/empero-org/abacus/releases](https://github.com/empero-org/abacus/releases/latest).

`xrouter agent opencode-desktop` looks for `~/Applications/OpenCode.app` or `/Applications/OpenCode.app` on macOS, the standard per-user/system install locations on Windows, and `~/Applications/OpenCode.AppImage` or `opencode-desktop` on Linux. It configures the desktop background service with the generated config and restores the previous service environment when the app exits.

Bare `xrouter` launches the default agent (set in `config.json` or picked interactively). In non-interactive shells (scripts, CI, piped stdin) it can't launch, so it prints the top-level help and exits 0 instead of hanging. Adding a new agent is a single file in `src/agents/`.

## Development

```bash
npm install
npm run build      # tsc + esbuild → dist/
npm run dev        # tsc --watch
npm test           # node:test + node:assert, zero deps
node dist/bin.js --help
```

Runtime dependencies are `commander` (CLI parsing), `ora` (login spinner), and
`@llmtrim/js` (optional input optimization). `dist/bin.js` and the llmtrim WASM
asset are bundled into `dist/`, so the curl installer is self-contained and
doesn't need `node_modules`. TypeScript strict mode. ESM.

CLI design rules live in [STYLEGUIDE.md](STYLEGUIDE.md) — a xrouter-specific
distillation of [clig.dev](https://clig.dev/) and the gh/gcloud conventions,
with an audit of the rules xrouter doesn't follow yet.

### UI component specs (`src/ui/specs/`)

Every module in `src/ui/` has a spec in `src/ui/specs/<Name>.md` plus a
test spec `<Name>.test.md`, in the format of
[github/TUIKit](https://github.com/github/TUIKit) (language-agnostic
markdown with RFC 2119 MUST/SHOULD/MAY rules, semantic color tokens,
and `props`/`expect` test blocks — an LLM agent is the "compiler" that
reads a spec and implements it). The rules:

- **Changing a `src/ui/*` component starts from its spec.** A behavior
  change bumps the spec `version` and updates its `.test.md` in the
  same commit.
- **Hard parity is enforced:** every test block in a `.test.md` must
  match a real `test()` title in the corresponding test file in both
  directions — `npm run check:specs` (and the suite's
  `test/ui-specs.test.ts`) fail otherwise, so spec edits and silent
  test deletions are both caught.
- **Tokens mean things:** the palette slots (`green` = good news,
  `yellow` = watch, `red` = act, `dim` = de-emphasis) are shared
  vocabulary — see `src/ui/specs/tokens.md`.

New interactive/output components are written **spec-first**: draft the
spec, then implement against it.

## License

MIT