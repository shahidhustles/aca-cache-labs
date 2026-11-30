# Cache Replacement Lab · Theory

This note explains the replacement model used by the lab. The cache is fixed at four lines, and the only question is which resident line becomes the victim when the cache is full. Placement is covered by the separate placement lab.

## 1. The subject is replacement

The cache is **fixed at four lines**, with 4-byte blocks and 8-bit addresses. Every resident line is a possible victim. This is the minimum cache needed to make replacement interesting; it is not a placement lesson.

The lab exposes **no placement controls**. The only run settings are the request trace, the Random seed, and main-memory data.

Replacement policies matter because a cache is smaller than main memory. When a miss occurs and every line is valid, the cache must remove a block before it can install the new one. A good policy keeps blocks that are likely to be used again and removes blocks that are not.

## 2. Policy families

| Policy | Core idea | Strength | Cost |
| --- | --- | --- | --- |
| FIFO (First-In, First-Out) | Remove the block that has been in the cache the longest. | Simple to implement. | May remove frequently used data. |
| LRU (Least Recently Used) | Remove the block that has not been accessed for the longest time. | Works well when recent data is likely to be reused. | More state to track usage. |
| LFU (Least Frequently Used) | Remove the block with the fewest accesses. | Good for repeated access patterns. | Needs counters; may keep old but unused data. |
| Random Replacement | Evict a randomly selected block. | Very simple and low overhead. | Performance is unpredictable. |
| MRU (Most Recently Used) | Remove the most recently accessed block. | Can help some sequential or cyclic patterns. | Usually worse than LRU on typical workloads. |
| Optimal (Belady) | Remove the block whose next use is farthest away. | Best possible hit rate. | Needs future knowledge; benchmark only. |
| Pseudo-LRU (PLRU) | Approximate LRU with fewer bits. | Lower cost than true LRU. | Slightly less accurate than true LRU. |
| ARC (Adaptive Replacement Cache) | Balance recency and frequency with resident and ghost lists. | Adapts to changing workloads. | More complex state and policy logic. |

ARC is included as a **modern extension**. It is a newer hybrid policy, not one of the classic algorithms.

## 3. Exact model

### 3.1 Fixed cache and address split

```text
lines      = 4
block size = 4 bytes
address    = 8 bits
offset     = 2 bits
tag        = 6 bits
tag        = block number
```

For an address `a`:

```text
block  = floor(a / 4)
offset = a mod 4
tag    = block
```

A line holds `valid`, `dirty` (fixed 0 in this lab), `tag`, `block`, `data`, and the policy metadata. A request checks all four valid lines. A hit never chooses a victim. A miss with an invalid line fills that line without a victim. A miss when all four lines are valid enters a separate **victim selection** phase, then fetches and fills.

The lab uses a monotonically increasing **access tick**, starting at 1. A fill gets the current tick as its insertion tick and last-use tick; a hit refreshes the last-use tick and increments the frequency. This tick is the common clock used by the metadata displays.

### 3.2 FIFO

- **Metadata:** insertion tick.
- **Victim rule:** smallest insertion tick.
- **Hit effect:** none; a hit does not re-insert and does not change insertion order.
- **Tie-break:** insertion ticks are unique; every fill receives a new tick.

FIFO is not least recently used. A block can be hit repeatedly and still be the oldest insertion, so a popular block can still be evicted. That is the main weakness of FIFO.

### 3.3 LRU

- **Metadata:** last-use tick.
- **Victim rule:** smallest last-use tick.
- **Hit effect:** refresh the line's last-use tick.
- **Tie-break:** last-use ticks are unique; every hit and fill refreshes the tick.

LRU assumes recent use predicts near-future use. It performs well on many workloads but needs a way to order every access.

### 3.4 LFU

- **Metadata:** access count and last-use tick.
- **Victim rule:** smallest access count.
- **Tie-break:** least recently used among the tied lines (smallest last-use tick). This is a lab choice.
- **Counting:** a fill starts the count at 1. Each hit adds 1. The count is replaced (not accumulated) when a new block is installed.

LFU favors blocks that have been used often. It can retain old blocks that were popular in the past but are no longer useful.

### 3.5 Random

- **Metadata:** a ticket for each line; one ticket is drawn at each eviction.
- **Victim rule:** `ticket = floor(r × 4)`, where `r` is the next 32-bit LCG value in `[0, 1)`.
- **LCG:** `seed = (1664525 × seed + 1013904223) mod 2^32`, with the default seed `0x5EED1234` (1592594996). The seed is reset with the run.
- **Tie-break:** none. One roll per eviction. The same seed and trace reproduce the same victim sequence.

Random is easy to build and avoids pathological patterns, but its hit rate varies.

### 3.6 MRU

- **Metadata:** last-use tick.
- **Victim rule:** largest last-use tick.
- **Hit effect:** refresh the line's last-use tick, making it the newest and therefore the next MRU candidate.
- **Tie-break:** last-use ticks are unique.

MRU deliberately removes the newest line. It can help cyclic scans where the most recent block will not be reused before the older blocks.

### 3.7 Optimal (Belady)

- **Metadata:** next future use distance for each resident block.
- **Victim rule:** largest next-use distance; a block never used again counts as infinity.
- **Tie-break:** lowest line number. If all lines are never used again, line 0 goes first. This is a lab choice.
- **Future knowledge:** the model receives the remainder of the trace. This is an offline benchmark, not an online policy.

Optimal gives the best possible hit rate for a known trace. It is useful as a comparison point, not as an implementation.

### 3.8 Pseudo-LRU (tree PLRU)

- **Metadata:** three tree bits for the four-line cache.
- **Bit meaning:** at each tree node, `0` means the left subtree is the LRU side and `1` means the right subtree is the LRU side.
- **Victim rule:** start at the root and follow the bit: 0 goes left, 1 goes right, until a line is reached.
- **Update:** on every hit and every fill, flip the bits along that line's root-to-leaf path so they point away from the line just used.
- **Initial state:** all bits 0. The path labels are `LL`, `LR`, `RL`, and `RR`.
- **Tie-break:** the tree path is deterministic; no additional tie-break is needed.

PLRU approximates LRU with fewer bits. This lab uses the standard binary-tree layout described above.

### 3.9 ARC (modern extension)

ARC (Adaptive Replacement Cache) combines LRU and LFU and adjusts between recency and frequency. This lab uses an explicit teaching implementation for the four-line cache.

- **Resident lists:** `T1` (recent, seen once) and `T2` (frequent, seen at least twice).
- **Ghost lists:** `B1` (ghosts of blocks evicted from T1) and `B2` (ghosts of blocks evicted from T2). A ghost is a tag/block memory, not a valid resident line.
- **Target parameter `p`:** an integer in `[0, 4]`, the target size of T1.
- **On a hit:** T1 → T2 (promotion); T2 stays T2. Refresh last use.
- **On a miss with a ghost hit:**
  - B1 hit: `p = min(4, p + max(1, floor(|B2| / |B1|)))`
  - B2 hit: `p = max(0, p - max(1, floor(|B1| / |B2|)))`
  - Remove the tag from its ghost list; the new block enters T2.
- **On a miss with no ghost hit:** the new block enters T1; `p` is unchanged.
- **Victim rule:** if T1 is non-empty and (`|T1| > p` or the request is in B2 and `|T1| = p`), evict the LRU line of T1; otherwise evict the LRU line of T2. If the selected list is empty, use the other list.
- **Within-list tie-break:** smallest last-use tick; if still tied, lowest line number.
- **Ghost maintenance:** keep `|T1| + |B1| <= 4` and `|T1| + |T2| + |B1| + |B2| <= 8`; trim the oldest ghosts.
- **Data structure:** each line also carries `T1`/`T2`; the cache carries `p`, `B1`, `B2`.

This is a simplified adaptation, not a claim about a specific commercial ARC implementation. The lab labels it **modern extension** in the UI and theory table.

## 4. Default trace and what it demonstrates

The fixed four-line run is:

```text
0x00, 0x04, 0x08, 0x0C, 0x00, 0x10, 0x00, 0x04, 0x14, 0x08, 0x18, 0x20
blocks: A B C D A E A B F C G I
```

It fills all four lines, includes hits, and forces several evictions. With the default seed, the policies produce different victim sequences and hit counts:

| Policy | Hits | Victim blocks |
| --- | --- | --- |
| FIFO | 1 | A B C D E A B |
| LRU | 2 | B C D E A B |
| LFU | 2 | B C D E B F |
| Random | 3 | B D A B C |
| MRU | 3 | A E B C G |
| Optimal | 4 | D A F G |
| PLRU | 3 | C D A E B |
| ARC | 2 | B C D A B E |

The non-random counts match the model's test expectations; Random is shown for the lab's default seed `0x5EED1234`. The Node tests use a separate fixed seed so the policy regression sequence is easy to read. The first eviction is the clearest teaching moment: after `A B C D A`, FIFO evicts A, LRU and LFU evict B, MRU evicts A, Optimal evicts D, PLRU evicts C, and ARC evicts B. Random uses its seeded roll.

A common three-line LRU example uses `A B C A D` and ends with `A C D`. This lab is fixed at four lines, so its default trace is an extension of that example, not a literal reproduction. The lab does not offer a three-line mode.

## 5. What is original in the visualization

The page's **victim board** is original. It shows, for every cache line:

- line number, tag, block, data, valid/dirty;
- policy metadata: insertion tick, last-use tick, access count, random ticket, next use, PLRU path, or ARC list;
- a visible `EVICT` / `HIT` / `FREE` / `KEEP` status;
- a decision panel that explains the chosen victim in plain language before the fill;
- policy-specific auxiliary state: seeded roll for Random, future distances for Optimal, tree bits for PLRU, `p`/T1/T2/B1/B2 for ARC.

The victim board is a teaching visualization, not a reproduction of a standard diagram.

## 6. Model notes

1. **RR means Random Replacement here.** Some sources use RR for Random Replacement. The lab treats Random as a seeded random victim and does not implement round-robin.
2. **Tie-breakers are lab choices.** The lab uses LRU for LFU ties and lowest line number for Optimal ties. These choices are visible in the rule boxes.
3. **LFU counter reset is a lab choice.** The lab starts at 1 on fill, increments on hit, and discards the count on replacement.
4. **PLRU layout is a lab choice.** The lab uses a binary tree with three bits; 0 means left and 1 means right.
5. **Random is seeded.** The lab exposes a seed, defaults to `0x5EED1234`, and replays deterministically. This is a teaching choice, not a claim about hardware.
6. **ARC is a teaching version.** The lab's four-line ARC uses T1/T2/B1/B2/p and is not a specific commercial implementation.
7. **The cache is fixed at four lines.** A three-line example is documented but not offered as a mode.
8. **Placement is out of scope.** The lab has no placement controls and does not present placement as replacement.
