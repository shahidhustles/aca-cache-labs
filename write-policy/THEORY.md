# Cache Write Policy Theory

This note explains the write-policy model used by the lab. The cache is fixed at four direct-mapped lines, and the four write-policy pairings are the only variables.

## 1. Two hit choices and two miss choices

Write policy uses four named mechanisms:

- **Write-through**
- **Write-back / copy-back**
- **Write allocate / fetch-on-write**
- **No-write allocate / write around**

They are not four alternatives in one list. They answer two different questions:

| Question | Choices |
| --- | --- |
| A write **hits** in the cache: where is memory updated? | **Write-through** or **write-back** |
| A write **misses** in the cache: fill a line or bypass it? | **Write allocate** or **no-write allocate** |

A complete policy therefore needs one hit choice and one miss choice. That gives **2 × 2 = 4 pairings**:

1. Write-through + write allocate
2. Write-through + no-write allocate
3. Write-back + write allocate
4. Write-back + no-write allocate

Calling this “three write policies” mixes the two axes. Write allocate is commonly paired with write-back, and no-write allocate with write-through, but the cross-pairings are valid. This lab implements all four so the distinction is visible.

## 2. Fixed cache and scope

Write policy says what to do on a write. This lab does **not** study placement. The cache is fixed:

- **4 cache lines**
- **direct-mapped** (`line = block mod 4`)
- **4-byte blocks**
- **8-bit byte addresses**

Placement and associativity belong to the separate placement lab. Replacement is out of scope as well. Direct mapping gives the eviction behavior this write lab needs: block 4 shares line 0 with block 0, so a short trace produces a dirty eviction. The UI has no mapping, associativity, line-count, or replacement controls.

| Topic | Question | In this lab? |
| --- | --- | --- |
| Cache-line fields | What metadata does a line carry? | Yes: tag, valid, data, dirty |
| Placement / mapping | Where can a block be placed? | No: fixed direct-mapped cache |
| Replacement | Which line is removed? | No: direct mapping has one candidate |
| Write-hit policy | On a hit, is memory updated immediately or later? | Yes |
| Write-miss policy | On a miss, fetch the block or write around? | Yes |

The direct-mapped address split used by the lab is:

```text
block  = floor(address / 4)
offset = address mod 4
line   = block mod 4
tag    = floor(block / 4)
```

This is a fixed cache layout, not a configurable placement topic.

### Cache-line fields

A cache line carries:

- **Tag**: identifies which main-memory block is cached.
- **Valid bit**: indicates whether the line contains valid data.
- **Data block**: the copied bytes.
- **Dirty bit (optional)**: indicates whether the cached copy has been modified.

The convention is **dirty = 1 (modified) and dirty = 0 (clean)**. The dirty bit is optional in a general cache line, but it is essential to write-back. This lab keeps it visible for every line:

- write-through: the line is clean (`D=0`) because DRAM is updated on the write;
- write-back: a write hit sets `D=1`, and the line stays dirty until eviction;
- a fill or read allocation produces a clean line (`D=0`);
- dirty eviction writes the whole block and the replacement line becomes clean.

## 3. Write-hit policy: write-through

Write-through means:

> Whenever the CPU writes data, the update is performed in both the cache and main memory.

- The CPU writes to the cache.
- The same data is immediately written to main memory.
- The line in the cache needs no dirty state because DRAM already has the new value.

Advantages:

- cache and main memory remain consistent;
- easy support for I/O devices and multiprocessor systems.

Disadvantages:

- increased memory traffic;
- slower write operations because of frequent main-memory accesses.

In the lab, a write-through **hit** has two visible phases: update the cache byte, then write the same byte to DRAM. A write-through **miss with write allocate** fetches the block first, fills a clean line, writes the byte in the line, and then writes the byte to DRAM. The line remains clean throughout.

This is a memory-consistency policy, not a claim that the CPU waits for DRAM on every modern store. Real processors often add a write buffer. The lab implements the simple model: the DRAM write is issued on every write.

## 4. Write-hit policy: write-back / copy-back

Write-back means:

> The CPU updates only the cache during a write. The modified cache block is written to main memory only when it is replaced.

- The CPU writes to the cache.
- The cache block is marked dirty.
- When the block is evicted, it is copied to main memory.

Advantages:

- faster write performance;
- reduced memory traffic;
- better overall cache efficiency.

Disadvantages:

- more complex implementation;
- requires a dirty bit for each cache block;
- risk of data loss if power fails before modified data is written back.

In the lab, a write-back **hit** updates the cache byte and sets `D=1`; it deliberately does **not** write DRAM in that phase. A later dirty eviction writes the **entire 4-byte block**, because the cache line is the transfer unit. This is why a single modified byte can produce a 4-byte memory writeback.

A dirty line is not flushed merely because the trace ends. If the run stops with dirty lines in cache, DRAM is stale. That is the deferred-write trade-off made visible. Reset discards those dirty lines; there is no implicit flush.

## 5. Write-miss policy: write allocate

Write allocate means:

> On a write miss, the block is first loaded into the cache, and then the write is performed.

It is also called **fetch-on-write**. It is suitable for programs that repeatedly write to the same memory location and is commonly paired with write-back.

The lab's ordering for write allocate is:

1. Detect the write miss and select the direct-mapped target line.
2. If the chosen line is dirty, write the old full block to DRAM.
3. Fetch the new 4-byte block from DRAM.
4. Fill the line, valid = 1, dirty = 0.
5. Write the byte into the line.
6. For write-back, set dirty = 1; for write-through, also write the byte to DRAM.

A write allocate therefore pays a block fetch even if the program only writes one byte. The benefit is that subsequent writes to the same block can hit.

## 6. Write-miss policy: no-write allocate / write around

No-write allocate means:

> On a write miss, the data is written directly to main memory without loading the block into the cache.

It is also called **write around**. It avoids filling the cache with data that may not be reused, reduces unnecessary cache pollution, and is commonly paired with write-through.

The lab's write-around phase is a CPU-to-DRAM bypass:

- no block fetch;
- no valid line is created;
- if the direct-mapped target line already holds another block, that line is not evicted by this access;
- no line is marked dirty by this access;
- the byte goes directly to memory.

Write around is a synonym for no-write allocate, not a separate fifth policy. If the block is already present, the access is a hit and the miss policy is irrelevant.

Reads are not covered by the write-miss choice. This lab allocates on every read miss, as is conventional, regardless of the write-miss setting. That decision is called out as an assumption below.

## 7. The four pairings in practice

| Pairing | Write hit | Write miss | Memory traffic signature |
| --- | --- | --- | --- |
| **WT + WA** | cache and DRAM updated | fetch block, fill, write byte to cache and DRAM | fetch cost on every write miss, plus one byte per store |
| **WT + NWA** | cache and DRAM updated | bypass cache, write byte to DRAM | no fetch or fill on a write miss; one byte per store |
| **WB + WA** | cache only, set dirty | fetch block, fill, write byte, set dirty | fetch on miss; deferred full-block writeback on dirty eviction |
| **WB + NWA** | cache only, set dirty | bypass cache, write byte to DRAM | write hits defer; write misses write around; dirty hits still need a later writeback |

The six traffic counters in the lab make these differences countable:

- **block fetches**: 4-byte fills from DRAM;
- **memory reads**: DRAM read transactions (equal to block fetches in this simple model);
- **memory writes**: DRAM write transactions: a write-through byte, a write-around byte, or one full dirty writeback;
- **dirty writebacks**: evictions that flush a dirty block;
- **bytes fetched**: total bytes read from DRAM;
- **bytes written**: total bytes sent to DRAM, including full-block writebacks.

A transaction count and a byte count are different: one dirty writeback is one memory write but four bytes written.

## 8. Worked default trace

Initial useful DRAM values in the demo:

```text
0x00: 1A 2B 3C 4D
0x04: 5E 6F 70 81
0x10: 11 22 33 44
```

Trace:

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

With the default **write-back + write allocate**, direct-mapped, 4-byte blocks:

| Access | Cache action | DRAM action |
| --- | --- | --- |
| `W:0x00=AA` | miss, fetch block 0, fill, write byte 0, set D=1 | one 4-byte read; no write |
| `R:0x00` | hit, return `AA` | none |
| `W:0x00=AB` | hit, byte 0 becomes `AB`, D stays 1 | none |
| `W:0x04=BB` | miss, fetch block 1, fill, write byte, set D=1 | one 4-byte read |
| `R:0x04` | hit, return `BB` | none |
| `W:0x10=CC` | block 4 conflicts with block 0 in direct-mapped line 0; line 0 is dirty, so write back `AB 2B 3C 4D`, then fetch block 4, fill, write `CC`, set D=1 | one 4-byte writeback + one 4-byte read |
| `R:0x10` | hit, return `CC` from cache | none |
| `W:0x08=DD` | block 2 maps to empty line 2; fetch block 2, fill, write `DD`, set D=1 | one 4-byte read |

Totals for this run: 4 block fetches, 4 memory reads, 1 memory write, 1 dirty writeback, 16 bytes fetched, 4 bytes written. Dirty lines for blocks 1, 4, and 2 remain in cache at the end. DRAM bytes for block 4 still contain the old `11 22 33 44`; `CC` exists only in the cache. Likewise, block 2 still contains its old bytes and `DD` is only in cache.

For the same trace:

- **WT + WA:** every write also updates DRAM. There is no dirty writeback. Totals are 4 fetches, 4 reads, 5 one-byte memory writes, 16 bytes fetched, 5 bytes written. The cache ends clean.
- **WT + NWA:** write misses bypass. The first `W:0x00` goes to DRAM, then `R:0x00` is a read miss that fills block 0; `W:0x04` bypasses, then `R:0x04` fills block 1; `W:0x10` bypasses; `R:0x10` fills block 4 and evicts clean block 0; `W:0x08` bypasses. There are 3 fetches, 3 reads, 5 one-byte memory writes, 12 bytes fetched, and 5 bytes written, with a different final cache and phase order from WT+WA.
- **WB + NWA:** the first write bypasses; `R:0x00` fills clean block 0; the second `W:0x00` is a hit and sets D=1; `W:0x04` bypasses; `R:0x04` fills block 1; `W:0x10` bypasses; `R:0x10` evicts dirty block 0 and writes back `AB 2B 3C 4D`; `W:0x08` bypasses. There are 3 fetches, 3 reads, 5 memory writes (4 byte writes + 1 writeback), 12 bytes fetched, and 8 bytes written.

These are the cases the tests pin down. The final write to an empty line is intentional: it leaves all four pairings with different final traffic and cache contents as well as different phase timelines. The lab's phase order is the teaching model; real implementations may reorder fetch and writeback around a miss, and may use write buffers.

## 9. Consistency and performance trade-offs

### Write-through

- DRAM is up to date after every store. An I/O device or another observer reading DRAM sees the new byte.
- The cache line can remain clean.
- The cost is write traffic and potentially more latency or bandwidth pressure.
- It is straightforward to support I/O and multiprocessor observation at the memory interface.

### Write-back

- DRAM can be stale until the line is evicted. The cache is the authoritative copy while the line is dirty.
- Repeated writes to the same line cost no DRAM traffic beyond the eventual one-block flush.
- Eviction can create a burst: one access may need a dirty writeback plus a fill.
- A power failure or crash before writeback can lose the modified data. A system that needs durable state must flush dirty lines or use a write-through path.
- In a multiprocessor or DMA system, coherent caches and explicit flushes are needed so other observers do not read stale DRAM.

### Write allocate

- Fetches a block before a partial write, so it pays a read before the write.
- Good when the same block is written repeatedly, because later writes become hits.
- Can pollute the cache with blocks that are written once and never reused.

### No-write allocate / write around

- Avoids the read-for-ownership or fetch cost and avoids cache pollution.
- Bad for repeated writes to the same location: every write misses and goes to DRAM, so there is no cache benefit.
- It is the natural partner of write-through; it is also meaningful with write-back for write-once data, provided dirty lines from earlier write hits are still handled correctly.

There is no universally best pairing. The answer depends on write locality, reuse, tolerance for stale memory, I/O or coherence requirements, and the cost of a full-block writeback. The lab makes those trade-offs observable rather than declaring one winner.

## 10. Lab model and assumptions

- **Cache:** fixed direct-mapped, 4 lines, 4-byte blocks, 8-bit byte addresses over a 256-byte memory. The UI exposes no placement or replacement controls. Direct mapping keeps the write story simple and gives a conflict eviction with a short trace.
- **Eviction:** direct mapping provides one candidate line. There is no associativity or replacement-policy selector in the lab.
- **Byte-level writes:** a write updates one byte in the cache line. Write-through and write-around send that one byte to DRAM. Write-back eviction sends all four bytes of the line, including untouched bytes.
- **Read misses:** always fetch and allocate. The write-miss policy applies only to writes.
- **No end-of-trace flush:** dirty lines remain until eviction. Reset discards them.
- **No timing model:** counters count read and write transactions and bytes; they do not model cycles, latency, bandwidth, write buffers, or coherence.
- **Trace:** up to 24 accesses; addresses are 8-bit; write values are one hexadecimal byte.

## 11. Model decisions

1. **Read-miss allocation.** The lab allocates on every read miss, independent of the write-miss choice.
2. **End-of-trace flush.** The lab leaves dirty lines dirty if the trace ends before eviction, so the deferred-write state stays visible.
3. **All four pairings.** The lab implements all four to make the 2 × 2 structure explicit, including the two cross-pairings.
4. **Write granularity.** A write updates one byte in the cache and sends one byte through or around. A write-back eviction flushes the full 4-byte block.
5. **Dirty bit under write-through.** The lab holds `D=0` for write-through because DRAM is current. The dirty bit is optional in a general cache line; this lab uses it only for write-back.
