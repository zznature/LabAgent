# LabAgents

![status](https://img.shields.io/badge/status-active%20development-orange)

**LabAgents** is an agent framework for the lab: it turns natural-language
research goals into reviewable, bounded, and recoverable physical experiments.

Instead of asking scientists to write brittle automation scripts—or letting an
LLM talk directly to laboratory hardware—LabAgents bridges **scientific
reasoning** and **autonomous execution**, so that lab agents can grow from
supervised operators into research assistants.

---

## Core Design Philosophy

### 1. Dry–Wet Experiment Closed Loop

Scientific discovery is iterative, not a one-shot script. LabAgents connects reasoning 
(hypothesis formulation, simulation, data analysis) and execution (instrument control, measurement, structured recording) in a
single closed loop:

```text
        ┌──────────────────────────────────────────────────────────────┐
        │                         Idea SIDE                            │
        │  Research Intent ──▶ Draft ProcedureSpec ──▶ Preflight       │
        │        ▲                                         │           │
        │        │                                         ▼           │
        │  Analysis, Interpretation                 Proposal + Hash    │
        │  & Knowledge Write-Back                  (Human Approval)    │
        └────────▲─────────────────────────────────────────┼───────────┘
                 │                                         │
      Structured RunState &                         Frozen Spec
       Immutable Artifacts                       (Bounded Run Gate)
                 │                                         │
        ┌────────┴─────────────────────────────────────────▼───────────┐
        │                         Action SIDE                          │
        │  Deterministic Kernel ──▶ Runtime / Drivers ──▶ Instruments  │
        │   (ExecutionUnits,         (Semantic Actions,   (Physical or │
        │    State Machine,           Hard Limits)         Simulated)  │
        │    Pause / Resume)                                           │
        └──────────────────────────────────────────────────────────────┘
```

- **Start from intent, not scripts**: Users state research goals, hypotheses,
  constraints, and success criteria (`ExperimentIntent`). The agent converges
  that intent into a declarative `ProcedureSpec`.
- **Simulation–hardware parity**: Simulation and `live-supervised` hardware runs
  share the same schema, kernel state machine, and runtime contract—allowing
  plans to be validated dry before touching physical instruments.
- **Structured fact feedback**: Run progress, actionable errors, and immutable
  experimental outputs (`Artifact` with explicit provenance) flow back into the
  conversation and disk storage, grounding the next planning round in recorded
  facts rather than chat memory.

### 2. Agent Plans, Deterministic Kernel Executes

The goal of LabAgents is **not** unconstrained autonomous hardware control. It
is a strict separation of responsibilities:

- **Agent (Planning & Analysis)**: Completes parameters, proposes bounded
  procedures, interprets spectra/artifacts, and suggests next steps. The LLM
  never enters the execution hot path and never invokes serial ports, vendor
  SDKs, or driver scripts directly.
- **Kernel (Deterministic Execution)**: Validates and freezes an approved
  `ProcedureSpec`, compiles it into finite `ExecutionUnit[]`, executes them
  through semantic runtime actions, and persists `RunState` and append-only
  events.
- **Bounded Run as the Safety Unit**: Every live experiment requires operator
  approval bound to an exact `proposalId + specHash`. Once started, the spec is
  frozen—no silent scope expansion, no hot-patching mid-run. Hard physical limits
  (stage bounds, objective clearance, laser power) are enforced in the runtime
  and driver layer and cannot be bypassed by approval.

### 3. Self-Evolution: Growing Lab Assistant

A useful lab agent should improve across experimental sessions—without silently
mutating its hardware safety guarantees or relying on fragile conversation
history. LabAgents separates **what is configured**, **what happened**, and
**what was learned**:

- **Configuration priors (`lab-config/`)**: Stable instrument capabilities,
  physical limits, local overrides, and procedure templates.
- **Immutable run facts (`lab-records/`)**: Frozen specs, `RunState`, events,
  and versioned artifacts with provenance.
- **Reviewed evolution *(roadmap)***: Turning session experience into durable,
  auditable capabilities through human-approved crystallization:
  1. **Ad-hoc scripts → Versioned analysis packages**: Agent-written analysis
     scripts validated on real run artifacts are promoted into reusable,
     versioned analysis modules.
  2. **Empirical findings → Provenance-backed lab knowledge (`lab-knowledge/`)**:
     Instrument drift patterns, sample constraints, and experimental rules are
     written back with links to source `runId`/`artifactId` and operator
     approval, informing future planning priors.
  3. **Expanding experimental envelope**: Progressively integrating new physical
     axes (e.g., closed-loop temperature control alongside spatial Raman
     mapping) while tracking human-in-the-loop mediation over time.

### 4. Clean Workspace & Product Boundaries

LabAgents enforces a hard filesystem boundary between product code and lab
operations:

- **Product source (`src/`)**: TypeScript extensions (`experiment-research`,
  `guardrail`), Python hardware drivers, and system prompts.
- **Deployment layer (`deploy/`)**: Scripts and templates to provision and run
  isolated lab workspaces.
- **Lab workspace (external cwd)**: Holds `lab-config/` and `lab-records/`. The
  `guardrail` extension confines agent tool access strictly to the workspace and
  protects the product repository.

---

## Current Status & Roadmap

LabAgents uses **Raman spectroscopy** as its first end-to-end vertical slice to
validate the general architecture. Raman is the proving ground, not the final
scope.

| Layer | Implemented (MVP) | Planned / In Progress |
| --- | --- | --- |
| **Planning & Kernel** | `ExperimentIntent` → `ProcedureSpec` → proposal/hash approval → frozen `ExecutionUnit[]` → `RunState`; pause, abort, controlled resume; terminal notifications | Same-cause hardware fault circuit breaker; bounded transient connection retries; generalized multi-instrument kernel |
| **Raman Procedures** | Single-point acquisition, bounded parameter search, focus-plane calibration (with provenance), grid/point-list mapping; simulation & `live-supervised` parity | Closed-loop temperature axis (`temperature_controller`) × spatial mapping |
| **Operator Surface** | Read-only hardware status & stage position; confirmed maintenance actions (frame capture, autofocus, smoke spectrum, bounded moves) | Operator-facing status UI (`InstrumentSnapshot` widget) |
| **Self-Evolution** | Workspace-local procedure templates; structured artifact & provenance persistence | Action ledger for mediation metrics, versioned `lab-knowledge/` store, promoted analysis packages |

---

## Quick Start

### 1. Install & Verify (Dev Machine)

```sh
npm install --ignore-scripts
npm run check
./test.sh
```

`./test.sh` runs against fake runtimes/daemons and never connects to live
hardware or external APIs.

### 2. Provision a Lab Workspace

The agent must run from a workspace outside the product repository:

```sh
# macOS / Linux
deploy/setup-workspace.sh /path/to/RamanLabWorkspace

# Windows (PowerShell)
.\deploy\setup-workspace.ps1 C:\RamanLab\RamanLabWorkspace
```

For live Raman hardware on Windows, create the workspace Python environment and
install driver dependencies:

```powershell
py -3.12 -m venv C:\RamanLab\RamanLabWorkspace\.venv
C:\RamanLab\RamanLabWorkspace\.venv\Scripts\python.exe -m pip install -r C:\RamanLab\RamanLabWorkspace\lab-config\drivers\raman-python\requirements.txt
```

Local machine overrides (e.g., `pythonExecutable`, `stage.config.port`) go in
`lab-config/raman-runtime.local.json`, which is preserved across workspace
refreshes. To refresh only the deployed Python driver copy on Windows, run
`.\deploy\sync-driver.ps1 C:\RamanLab\RamanLabWorkspace`.

### 3. Run

```sh
# macOS / Linux
deploy/run-labagents.sh /path/to/RamanLabWorkspace

# Windows (PowerShell)
.\deploy\run-labagents.ps1 C:\RamanLab\RamanLabWorkspace
```

---

## Acknowledgements

LabAgents is built on pi and inspired by Hermes Agent:

- **[pi](https://github.com/earendil-works/pi)** — LabAgents runs as pi
  extensions; pi provides the agent loop, sessions, and terminal UI.
- **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** — Our
  workspace design is inspired by Hermes Agent.
