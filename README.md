# ACA Course Project: Cache Memory Labs

Three interactive cache labs built as the **ACA Course Project**. Each lab takes one cache question and changes only the controls that question needs.

![Cache Memory Labs landing page](preview.png)

Live site: <https://shahidhustles.github.io/aca-cache-labs/>

Open [index.html](index.html) locally to run the same site.

## The three labs

| Lab | Question | Cache setup | Theory |
| --- | --- | --- | --- |
| [Placement](https://shahidhustles.github.io/aca-cache-labs/placement/) | Where can a block go? | Configurable: direct, set associative (2-way or 4-way), fully associative; modulo or hashed index | [README](placement/README.md) |
| [Replacement](https://shahidhustles.github.io/aca-cache-labs/replacement/) | Which line leaves? | Fixed: 4-line fully associative cache, 10 policies | [THEORY](replacement/THEORY.md) |
| [Write policy](https://shahidhustles.github.io/aca-cache-labs/write-policy/) | When does memory change? | Fixed: 4-line direct-mapped cache, 4 hit/miss pairings, optional write combining | [THEORY](write-policy/THEORY.md) |

### Why the cache setups differ

Placement is the only lab that teaches mapping, so it is the only lab with mapping and associativity controls. A sensible order is placement, then replacement, then write policy.

Replacement needs more than one line per set. In a direct-mapped cache, every policy is forced to evict the same line, so FIFO, LRU, LFU, MRU, and the rest all produce the same victim. The replacement lab fixes the cache at four fully associative lines so the policy is the only variable.

Write policy does not depend on associativity. That lab fixes the cache at four direct-mapped lines so write-through/write-back and write allocate/no-write allocate are the only variables.

## Demo videos

All three were recorded at **0.5x** with Fast forward off. No audio.

| Lab | Video | Length | What it shows |
| --- | --- | --- | --- |
| Placement | [placement-demo.mp4](videos/placement-demo.mp4) | 1:54 | Direct, set associative with 2-way and 4-way, and fully associative fills |
| Replacement | [replacement-demo.mp4](videos/replacement-demo.mp4) | 1:31 | LRU and MRU on one trace, then the table for all eight policies |
| Write policy | [write-policy-demo.mp4](videos/write-policy-demo.mp4) | 1:16 | Write-back + write allocate, then write-through + no-write allocate |

## What each lab covers

### Placement

- Direct mapping, set associative mapping, and fully associative mapping.
- 2-way and 4-way set associative caches.
- Tag, index, offset, valid bit, and block data shown at each step.
- CPU lookup first, then a memory fill on a miss.
- Editable requests and main memory.
- A second geometry choice: modulo or hashed set indexing, with the tag raised to the whole block number when the index is hashed.

### Replacement

- FIFO, LRU, LFU, Random, MRU, Optimal, Pseudo-LRU, and ARC.
- A victim board that shows the metadata behind the choice before the fill.
- A comparison table that runs all eight policies on the same trace.
- ARC is labeled a modern extension because it is a newer hybrid policy, not one of the classic algorithms.
- SRRIP and BRRIP, two RRIP variants that predict a re-reference interval in two bits per line, and a comparison table that runs all ten policies.

### Write policy

- Write-through and write-back as hit policies.
- Write allocate and no-write allocate as miss policies.
- All four pairings: WT + WA, WT + NWA, WB + WA, WB + NWA.
- Dirty bits, dirty writebacks, write-around, block fetches, and traffic counters.
- An editable trace with reads, writes, addresses, and byte values.
- An optional write-combining buffer that merges adjacent byte stores into one memory write transaction.

## Beyond the syllabus

Three extensions sit past the lecture material. Each is a small option in one lab, and each one exists to knock down a claim the simpler model invites.

- **Hashed indexing** (placement) disproves the claim that the index must be a contiguous slice of the address: two blocks that always collided now separate, at the price of a tag that has to grow back to the whole block number.
- **RRIP** (replacement) disproves the claim that recency is the only signal a victim rule can use: SRRIP and BRRIP keep the block that is actually in use while a scan streams through, where LRU evicts it.
- **Write combining** (write policy) disproves the claim that a write-through byte store must cost one memory transaction: four adjacent bytes of one block leave as a single write.

Where these come from:

- Hashed indexing is the first step toward skewed associativity, where every way hashes differently: A. Seznec, "A case for two-way skewed-associative caches", ISCA 1993.
- RRIP's adaptive form, DRRIP, needs set dueling and therefore at least two sets, so it is documented but not implemented: A. Jaleel, K. Theobald, S. Steely and J. Emer, "High Performance Cache Replacement Using Re-Reference Interval Prediction (RRIP)", ISCA 2010.
- The buffer stands in for the x86 write-combining memory type and non-temporal stores.

## Themes

Every page ships a dark and a white theme. The toggle sits in the top bar next to the repo link on the landing page and at the end of the toolbar in each lab.

- The first visit follows the operating system's `prefers-color-scheme`.
- A choice made with the toggle is stored in `localStorage` under `aca-theme` and applies to all four pages.
- `?theme=light` or `?theme=dark` on any page forces that theme once, which makes a themed link or screenshot reproducible.
- `tokens.css` is the single source for every color on the site: one `:root` block for dark, one `:root[data-theme="light"]` block for white. The four stylesheets carry no literal colors, so a lab cannot drift from the landing page.
- `theme.js` runs in `<head>`, so the page paints in the right theme with no flash.

## Run it

No build step and no dependencies.

```bash
python3 -m http.server 8080
```

Then open <http://localhost:8080>. Opening `index.html` directly also works.

## Tests

```bash
npm test
```

The suite runs 76 model checks: 22 for placement, 32 for replacement, and 22 for write policy. The write-policy suite also checks that the shipped UI contains no placement controls.

## Model notes

Two model choices are documented instead of hidden.

- Some sources use **RR** for Random Replacement. The lab treats RR as Random Replacement, not round-robin.
- A common LRU example uses three blocks. The replacement lab keeps four lines so a victim choice always exists, and documents the three-line example in [THEORY.md](replacement/THEORY.md).

## Project structure

```text
aca-cache-labs/
  index.html          landing page
  styles.css
  tokens.css          shared color tokens for the dark and white themes
  theme.js            theme switch, applied before paint
  favicon.svg
  placement/          placement lab and model tests
  replacement/        replacement lab, theory, and model tests
  write-policy/       write policy lab, theory, and model tests
  videos/             recorded walkthroughs
```

Each lab is a standalone static app with its own `index.html`, `style.css`, `app.js`, `model.js`, and test suite. Every page loads `tokens.css` (and, in the labs, `../tokens.css`) before its own stylesheet.

## Project

This repository is the ACA course project submission. The labs are standalone and do not depend on external material.
