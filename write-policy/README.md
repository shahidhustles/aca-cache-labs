# Cache Write Policy Lab

![Cache Write Policy Lab at a dirty writeback](screenshot.png)

Part of the **ACA Course Project: Cache Memory Labs**. A standalone browser lab for **cache write policy**. The two independent decisions are:

- **Write-hit policy:** write-through or write-back.
- **Write-miss policy:** write allocate or no-write allocate (write around).

Those are two independent decisions, so there are **four pairings**, not three policies. The lab implements all four, shows the active pairing, and makes the dirty bit and memory traffic visible at every phase.

It also has one optional mode: a **write-combining buffer** in front of DRAM, off by default. With it on, byte stores that would otherwise go straight to memory are collected per block and leave as one transaction. See [THEORY.md](THEORY.md) section 12.

The cache is fixed: **4 lines, direct-mapped, 4-byte blocks, 8-bit addresses**. Placement is not a configurable topic in this lab; the placement lab owns mapping and associativity. See [THEORY.md](THEORY.md) for the model and scope.

## Run

No build step. Open `index.html`, or serve the folder:

```sh
python3 -m http.server 8000
```

Then visit `http://localhost:8000`.

## Default trace

The app is fixed to **direct-mapped, 4 cache lines, 4-byte blocks, 8-bit addresses**. It opens on **write-back + write allocate**, and the default trace is:

```text
W:0x00=AA
R:0x00
W:0x00=AB
W:0x04=BB
R:0x04
W:0x10=CC
R:0x10
W:0x08=DD
```

It is chosen so every important write-policy event appears without needing a long run:

| Access | Event | What to watch |
| --- | --- | --- |
| `W:0x00=AA` | write miss | write allocate fetches block 0 first; no-write allocate would bypass |
| `R:0x00` | read hit under WB+WA | read misses allocate independently of the write-miss policy |
| `W:0x00=AB` | write hit | write-back sets D=1; write-through updates DRAM every time |
| `W:0x04=BB` | write miss | another allocation (or another bypass) |
| `R:0x04` | read hit under WB+WA | demonstrates reads in the run |
| `W:0x10=CC` | conflicting write miss | direct-mapped conflict with line 0; a dirty line is evicted under write-back |
| `R:0x10` | read hit under WB+WA | under WB+NWA this read miss evicts the dirty line |
| `W:0x08=DD` | write miss to an empty line | write allocate fills and writes it; no-write allocate bypasses. This leaves the four pairings in different final states |

Running all four pairings produces visibly different traffic and final cache contents:

| Pairing | Block fetches | Memory reads | Memory writes | Dirty writebacks | Bytes fetched | Bytes written |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Write-through + write allocate | 4 | 4 | 5 | 0 | 16 | 5 |
| Write-through + no-write allocate | 3 | 3 | 5 | 0 | 12 | 5 |
| Write-back + write allocate | 4 | 4 | 1 | 1 | 16 | 4 |
| Write-back + no-write allocate | 3 | 3 | 5 | 1 | 12 | 8 |

The two write-through rows differ because the allocate version fills on the write miss, while the no-write-allocate version bypasses and later fills only on a read miss. The last write to `0x08` makes that difference visible at the end as well as during the run. The dirty writeback in WB+NWA is triggered by `R:0x10`; in WB+WA it is triggered by `W:0x10`. The model tests pin these differences.

## Controls

- **Write-hit policy** — choose **Write-through** or **Write-back**. The active pairing updates immediately and the run resets.
- **Write-miss policy** — choose **Write allocate** or **No-write allocate**. The second is also called **write around**.
- **Write combining** — an on/off toggle beside the active pairing. Off by default. When on, byte stores that would go straight to DRAM wait in a one-entry buffer keyed by block and drain as one transaction.
- **Play / Pause / Replay** — runs the trace at the selected speed. The default is **0.5×**.
- **Step** — advances exactly one phase. Pausing and stepping is the clearest way to read the state changes.
- **Reset** — clears cache, counters, and log, and restores the baseline DRAM values.
- **Fast forward** — toggles 4× playback. It combines with the speed selection.
- **Speed** — 0.25×, 0.5× (default), 1×, 1.6×, or 2.4×.
- **Edit trace** — opens a dialog for the read/write sequence. Syntax:
  - writes: `W:0x00=AA` (value is a hexadecimal byte)
  - reads: `R:0x00`
  - addresses are 8-bit (`0x00`–`0xFF`), at most 24 accesses
  - separate accesses with newlines, commas, or semicolons
- **Main-memory table** — all 256 bytes are listed in 4-byte rows. Click a byte and type a hexadecimal value to edit it. Editing memory resets the run.
- **Space** toggles play; **ArrowRight** steps, when focus is not in a form field.

## What the phases show

- **Write hit:** the CPU sends the byte to the cache, with line, tag, block, byte offset, and value visible. The target line and exact byte are highlighted.
- **Write-through hit:** after the cache write, a second phase copies the byte to DRAM. The cache line stays clean (`D=0`).
- **Write-back hit:** the line is updated and then marked dirty (`D=1`). There is deliberately no DRAM write in that phase.
- **Write miss with write allocate:** a write miss is looked up, a dirty victim is flushed if needed, the 4-byte block is fetched, a line is allocated, and only then is the byte written. A write-through fill also writes the byte through to DRAM.
- **Write miss with no-write allocate:** the CPU writes the byte directly to DRAM on the bypass path. No line is fetched, no valid line is created, and no eviction occurs.
- **Dirty eviction:** the entire 4-byte block is written back from the cache to DRAM. The cache line, the four memory bytes, the red writeback path, and the byte values all light up.
- **Read hit/miss:** reads are included for context and to trigger later dirty evictions. A read miss always fetches and allocates in this lab; the write-miss policy applies only to writes.

## Traffic counters

Counters are cumulative from reset:

- **Block fetches** — number of 4-byte block fills from DRAM.
- **Memory reads** — DRAM read transactions. In this simple model every block fetch is one read.
- **Memory writes** — DRAM write transactions. A write-through byte, a write-around byte, and a full dirty writeback each count as one transaction. With write combining on, one buffered drain counts as one transaction however many bytes it carries.
- **Dirty writebacks** — number of dirty lines evicted and written back as complete blocks.
- **Bytes fetched** — total bytes read from DRAM.
- **Bytes written** — total bytes written to DRAM, including dirty writebacks and buffered drains.
- **Coalesced stores** — stores absorbed into the write-combining buffer. Always 0 with the mode off.
- **Buffer flushes** — transactions the write-combining buffer issued. Always 0 with the mode off.

Dirty lines that remain at the end of the trace are **not** automatically flushed. This makes the difference between write-through and write-back visible: the final write-back state can contain a dirty cache copy while DRAM still holds the old bytes. Reset discards it.

## Model

The shipped cache is fixed direct-mapped. For address `a` with 4-byte blocks and 4 lines:

```text
block   = floor(a / 4)
offset  = a mod 4
line    = block mod 4
tag     = floor(block / 4)
```

- On a hit, the target line's tag matches.
- On a miss, the target line is reused. If its old occupant is dirty, the whole 4-byte block is written back first. Direct mapping has one candidate per line, so there is no associativity or replacement-policy choice in the UI.
- Write-through updates the byte in cache and DRAM on every write. The line stays clean.
- Write-back updates only the cache line on a hit, marks it dirty, and writes the whole block back on eviction.
- Write allocate fetches the block on a write miss first; then the write occurs in the line.
- No-write allocate bypasses the cache and writes the byte to DRAM; no valid line is created.
- Read misses always fetch and allocate. This is a lab decision; the write-miss policy applies only to writes.
- Write combining, when on: a write-through hit, a write-through byte after an allocated miss, or a no-write-allocate miss joins a one-entry buffer instead of writing DRAM immediately. The entry drains when the block's four bytes are complete, when another block needs the entry, or at the end of the trace. Reads consult the buffer, so a buffered byte is visible before it reaches DRAM.

The simulation is intentionally not a timing model. It counts transactions and bytes, not cycles, latency, bandwidth, write buffers, or coherence traffic.

## Verify

```sh
npm test
```

The 22 Node test groups cover:

- all four write-policy pairings over the default trace
- write-through memory update on every write
- write-back deferral and dirty-eviction flush
- write-allocate fetch-before-write ordering
- no-write-allocate bypass without a valid line
- full-block dirty writeback including untouched bytes
- byte persistence and read values
- internal model checks for direct-mapping, eviction, and dirty writeback behavior
- trace/byte/address parsing and invalid input
- the no-flush-at-end rule
- a shipped-UI contract check: no placement controls, 4 cache lines, direct-mapped labels
- write combining: coalescing of adjacent bytes, the completion drain, the different-block drain, read-after-buffered-write visibility, and counters that match the old values with the mode off

## Files

- `index.html` — page, stage, tables, controls, and trace dialog
- `style.css` — dark visual language, layout, tables, wires, responsive rules
- `model.js` — pure write-policy/cache model, exported for Node
- `app.js` — state, playback, phase visualization, wire animation, editing
- `tests/model.test.cjs` — 22 model regression test groups
- `screenshot.png` — the main desktop view
- `THEORY.md` — theory, four pairings, traffic, and consistency
- `README.md` — this guide

## Limits and assumptions

The lab uses a fixed direct-mapped 4-line cache and does not expose placement or replacement controls. It does not model cycle timing, multiple write buffers, victim caches, multilevel caches, coherence, or end-of-run flushes of dirty cache lines (the write-combining buffer does drain at the end of the trace). See [THEORY.md](THEORY.md) for the buffer rules and the open questions about read-miss policy and end-of-trace flushing.
