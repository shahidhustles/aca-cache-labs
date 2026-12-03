# Cache Placement Lab

![A block moving from main memory into the cache](screenshot.png)

Part of the **ACA Course Project: Cache Memory Labs**. This is a standalone browser demo for the placement part of the cache story: **placement**. The cache sits between the CPU and main memory, where it belongs. Pick direct, set associative, or fully associative mapping, then watch the CPU check the cache first and follow a miss out to main memory and back. The valid bit, tag, block, data, and the address split update at every step.

The demo has no build step: the runtime is `index.html` plus `model.js`, `app.js`, and `style.css`.

## Run

Open `index.html` directly, or serve the folder:

```sh
python -m http.server 8000
```

Then visit `http://localhost:8000`.

## The demo

The default run is direct mapped, with 4 cache lines, 4-byte blocks, 8 main-memory entries, and 5 requests:

```text
0x00, 0x10, 0x08, 0x08, 0x18
```

That sequence shows the point of placement:

| Request | Block | Direct-mapped line | What happens |
| --- | --- | --- | --- |
| `0x00` | 0 | 0 | fills line 0 |
| `0x10` | 4 | 0 | evicts block 0 |
| `0x08` | 2 | 2 | fills line 2 |
| `0x08` | 2 | 2 | hit |
| `0x18` | 6 | 2 | evicts block 2 |

Switch to set associative or fully associative and run the same sequence to compare the conflicts. Switch the index to Hashed and `0x00` and `0x10` no longer collide: both are misses, but the second one fills line 1 instead of evicting line 0.

## Controls

- **Play / Pause / Resume**: runs the whole request sequence. A hit is lookup, data return, complete. A miss is lookup, memory request, fill, write line, data return, complete.
- **Step**: advances one phase.
- **Reset**: clears the cache and starts the sequence again.
- **Speed**: 0.25x to 2.4x, default 0.5x. The simulator is deliberately slowed for reading; a real cache hit is a few CPU cycles.
- **Fast forward**: toggles 4x playback when you want to skim.
- **Mapping switch**: direct, set associative, or fully associative. Changing it resets the run.
- **Ways switch**: 2-way or 4-way appears when set associative is selected. Changing it resets the run.
- **Index switch**: modulo or hashed. It is a second, independent geometry choice; changing it resets the run.
- **Edit demo**: cache lines, block size, associativity, mapping, and the CPU request sequence.
- **Main memory table**: edit an address or a data block in place, delete an entry, or add a new block. Any edit resets the run.
- **Space** toggles play; **ArrowRight** steps, when focus is not in a form field.

## How placement works

- **Hierarchy:** CPU registers → Level 1 cache (SRAM) → Level 2 main memory (DRAM). The stage keeps that order: CPU, cache, then main memory.
- **Direct mapping:** block X maps only to line X mod N. The lab uses `line = block mod lines` and `tag = floor(block / lines)`, with one way per line. The table calls the first column **Line** in this mode.
- **Fully associative:** every line is in one set, and a block can use any available line. The lab uses one set, `ways = lines`, `tag = block`, and no index bits.
- **Set associative:** a block maps to any available line inside a specific set. The lab uses `set = block mod sets`, `tag = floor(block / sets)`, and shows the ways of the target set.
- **Cache line:** valid bit, tag, and data block. The lab adds the block number and a dirty column; the dirty bit is held at 0 in this placement-only demo.

The cache controller and logic block in the diagrams is represented by the lookup phase and the cache card; there is no separate controller box.

## Index function: modulo or hashed

Mapping decides how many ways a set has. The index function decides which set a block starts in, and it is a second, independent choice.

| Index | Set (the line, in direct mapping) | Tag |
| --- | --- | --- |
| Modulo (default) | `block mod sets` | `floor(block / sets)` |
| Hashed | `(block ^ (block >>> log2(sets))) & (sets - 1)` | `block` |

Modulo is the formula in the next section. It is a contiguous field of the block number, so the block splits cleanly into tag and index and the tag is whatever sits above the index bits. Every number earlier in this file describes that behaviour.

Hashed folds the block number back on itself before masking. The result is still in `0` to `sets - 1` and is a pure function of the block number and the set count, so a run replays exactly. It changes which blocks collide. In the default direct-mapped demo, blocks 0 and 4 both land in line 0 under modulo; under hashed they land in lines 0 and 1.

A hashed index is not a field of the address, so the block number can no longer be split. The tag has to grow back to the whole block number, which makes tag comparisons stronger and the tag field wider. The address-split panel keeps its layout and its three boxes; the index box is marked `HASHED` and shows the set the hash produced instead of a slice of the address. The formula list shows the same hash.

With one set (`sets = 1`, fully associative) the hash is a no-op: the shift is zero and the mask is zero, so every block decodes to set 0 under both functions and the tag is the block number either way.

## Model

For an address `a`, block size `B`, cache lines `L`, and associativity `W`:

```text
block   = floor(a / B)
offset  = a mod B
sets    = L / W
set     = block mod sets
tag     = floor(block / sets)
```

- Direct mapping: `W = 1`, so `sets = L` and the set is the line.
- Set associative: `W = 2` or `4`, and a block can sit in any way of its set.
- Fully associative: `W = L`, so `sets = 1` and there is no index field.
- Index function: `modulo` is the `set = block mod sets` line above. `hashed` replaces it with `set = (block ^ (block >>> log2(sets))) & (sets - 1)` and raises the tag to the whole block number. `sets = 1` makes the two identical.

A cache line holds `valid`, `dirty`, `tag`, `block`, and the block data. Placement uses the first empty way in the target set; when the set is full it uses the lowest way. Replacement policies are deliberately out of scope for this demo. The dirty bit stays 0 and does not affect placement.

Every request starts with a cache lookup on the cyan CPU-to-cache path. A hit returns the data on that same path and never touches main memory. A miss sends a request from the cache to memory (amber), brings the block back (green), writes the line, and returns the data to the CPU. The transfer panel shows exactly what is written: valid 1, tag, block, and data.

Addresses are 8-bit (0 to 255). Block sizes are 2 to 16 bytes. The model rejects geometry that cannot produce tag bits.

## Verify

```sh
node tests/model.test.cjs
# or
npm test
```

Twenty-two model checks cover geometry, direct/set/full decoding, bit fields, placement, conflicts, hits, 2-way eviction, fully associative placement, data handling, input validation, and the modulo and hashed index functions.

## Files

- `index.html`: the page, SVG illustrations, and the settings dialog
- `style.css`: theme, layout, table and wire styles, responsive rules
- `model.js`: pure mapping and placement functions, also exported for Node
- `app.js`: state, play loop, SVG edge drawing, packet animation, table editing
- `tests/model.test.cjs`: model regression tests
- `screenshot.png`: a captured transfer step
- `package.json`: the test command

## Limits and next steps

This version does placement only:

- No LRU, FIFO, LFU, random, or optimal replacement. A full set uses its lowest way.
- No write-through, write-back, write-allocate, or write-around. The dirty bit is fixed at 0.
- No byte-level write into a cached block and no write-back traffic.
- No memory latency, bandwidth, or multilevel hierarchy.
- 8-bit addresses and teaching-sized caches.
- **Skewed associativity is not implemented, and it is the historical next step.** Seznec proposed hashing each way differently, so two blocks that collide in one way are unlikely to collide in another. This lab cannot draw it: the cache table has a single set number per line and a skewed cache needs one set index per way. The table would have to become a grid of per-way set numbers, which is a different lab. A. Seznec, “A case for two-way skewed-associative caches”, ISCA 1993.

The next layer is replacement (LRU and FIFO first) and then write-through versus write-back. The model already returns the evicted line, so the animation can show a dirty write-back when that policy arrives.
