# Host performance benchmarks

Use the recipe below to compare installed Tau packages, or skip to the [installed results](#installed-results). See the [core design](design.md) and the [protocol](protocol.md) for what the host and client each do.

## Prepare both builds

Use Git and Nix with flakes enabled on a supported Linux or macOS host. From the candidate checkout root, enter `nix develop` for Bash, Node.js 24, and checkout dependencies. Use a quiet machine with loopback networking and enough temporary disk space for SQLite. The host fixture alone contains about 421 MB of stored entry records. At 128 projects, check `ulimit -n` and leave [headroom for stores and sockets](host.md#capacity-and-file-descriptors). The project probe counts descriptors through `/proc/self/fd` on Linux and `lsof` on macOS.

Run these commands in the same Bash shell. The baseline worktree only needs the package build. If you already have matching Nix store outputs, replace the worktree and build commands with assignments to `old` and `new`. Compile the helper in either case.

```bash
run_dir=$(mktemp -d /tmp/tau-perf.XXXXXX)
printf 'Benchmark output: %s\n' "$run_dir"
git worktree add --detach "$run_dir/baseline" 3e8a60bc
old=$(nix build "$run_dir/baseline#tau" --no-link --print-out-paths)
git worktree remove "$run_dir/baseline"
new=$(nix build .#tau --no-link --print-out-paths)
node node_modules/typescript/bin/tsc -b core --force

installed() (
	set -eu
	local runtime="$1/lib/tau" script="$2" d
	shift 2
	d=$(mktemp -d)
	trap 'rm -rf "$d"' EXIT
	mkdir -p "$d/tools" "$d/core/dist/test/host"
	ln -s "$runtime/node_modules" "$d/node_modules"
	ln -s "$runtime/core/dist/src" "$d/core/dist/src"
	cp core/dist/test/host/helpers.js "$d/core/dist/test/host/"
	cp tools/bench*.mjs "$d/tools/"
	node "$d/tools/$script" "$@"
)
```

The candidate supplies the probes and compiled test helper. Each probe imports the host and dependencies from the selected installed package. It runs a real file-backed server with synthetic data and a scripted provider in a temporary home. No credentials, extensions installed in your Tau home, or external client checkout are needed. These probes do not time CLI launch, real inference, or UI paint.

## Run the probes

[Conversation reads](../tools/bench-conversations.mjs) use `N=1` per invocation here. Keep the first and repeat contention rows separate. Neither build needs `--old-workaround`. That flag is for servers without `initialEntryLimit`.

```bash
N=1 installed "$old" bench-conversations.mjs >"$run_dir/conversations-old.jsonl"
N=1 installed "$new" bench-conversations.mjs >"$run_dir/conversations-new.jsonl"
```

[Host scheduling and streaming](../tools/bench-host.mjs) use `N=7` for one full cycle of search offsets. Omit the selector to run `list`, `search`, and `stream` together. To isolate a scenario, append its name, such as `search` below. Use `N=1` for a smoke run. Cold list means a restarted host, not a cold filesystem cache. In the loaded stream probe, the miss starts after the first partial, so it tests later gaps, not first-text latency under load.

```bash
N=7 installed "$old" bench-host.mjs >"$run_dir/host-old.jsonl"
N=7 installed "$new" bench-host.mjs >"$run_dir/host-new.jsonl"
N=7 installed "$new" bench-host.mjs search >"$run_dir/search-new.jsonl"
```

Set `PROFILE_DIR` only for the profile below. Run `stream-trace` separately and keep both diagnostics out of the primary timing samples. The trace breaks down local delivery through decode. A CPU profile covers the child process, including fixture setup and warmup.

```bash
N=1 installed "$new" bench-host.mjs stream-trace >"$run_dir/trace-new.jsonl"
mkdir -p "$run_dir/profile-new"
PROFILE_DIR="$run_dir/profile-new" N=4 installed "$new" bench-host.mjs search >"$run_dir/profile-new.jsonl"
```

[Shaped-link reads](../tools/bench-link.mjs) compare both full and compact opens on the candidate. Use `--old-control` for full opens and the fallback check on the baseline. The local relay models 40 ms round-trip latency and 10 Mbit/s downstream per connection, without TLS, loss, or shared bandwidth. Keep answer availability separate from full hydration.

```bash
N=1 installed "$old" bench-link.mjs --old-control >"$run_dir/link-old.jsonl"
N=1 installed "$new" bench-link.mjs >"$run_dir/link-new.jsonl"
```

[Project scale](../tools/bench-projects.mjs) defaults to `PROJECTS=4,32,128`, `CLIENTS=1,2`, `MODES=legacy,activity`, and `N=5` trials per cell. `legacy` and `fallback` use up to eight background project workers per device. `activity` allows one background refresh per device. These [fixed widths](../tools/bench-projects-client.mjs) describe the reference client, not the shipping app. Run `activity` only on a build with [compact reads](protocol.md#compact-entry-reads) and [project activity](protocol.md#project-activity). Run `fallback` on the baseline to exercise refusal handling for both opt-ins. Compare selected conversation readiness separately from complete global readiness.

```bash
N=7 PROJECTS=4,32,128 CLIENTS=1,2 MODES=legacy,activity installed "$new" bench-projects.mjs >"$run_dir/projects-new.jsonl"
N=1 PROJECTS=4 CLIENTS=1 MODES=legacy,fallback installed "$old" bench-projects.mjs >"$run_dir/projects-old.jsonl"
```

To repeat the [foreground-first supplement](#foreground-first-activity-probe), use the current probe without edits. Keep these samples separate from the earlier project results.

```bash
N=20 PROJECTS=4,32,128 CLIENTS=1,2 MODES=activity installed "$new" bench-projects.mjs >"$run_dir/projects-foreground-first.jsonl"
```

## Compare repeated runs

Alternate build order across at least five pairs, reversing which build goes first each pair. Keep selectors, trial counts, and machine settings fixed. Save raw JSONL, stderr, and exit status under distinct names. The conversation, host, and link probes each run an unreported warmup. The project probe uses a fresh host per trial with seeded stores and reverses mode order between rounds.

Group by scenario and configuration. Check replies, overlap markers, and failure rows before interpreting timings. Dispatch during background work does not prove the foreground call completed during it. Keep timeouts and missed overlaps visible. Report count, median, and range, with CPU, bytes, and resource counts separate from latency. For p95, use nearest rank (sort the samples and take the entry at `ceil(0.95 × n)`, counting from one). For a per-cell tail, collect at least 20 samples. With fewer samples, report the maximum instead. These are workload-specific observations, not latency gates or service guarantees.

## Installed results

Baseline `3e8a60bc` and candidate `bc9b25f7` ran on the same Apple M3 Pro (12 logical CPUs, 36 GiB, macOS arm64, Node 24.22.1), without dedicated cores. The candidate had the same installed output as `4c338be0`; only documentation changed between those revisions. The probes use a real file-backed host with synthetic data and a scripted provider. They measure response receipt or decode, not the shipping app, inference, or paint. Times below are in ms, as median [min–max] unless noted. The host, conversation, and link probes ran in five pairs with alternating build order. Counts exclude warmups.

The first host and scale run aligned parent and child clocks with `performance.timeOrigin + performance.now()`. That alignment drifted across fresh children and a long-lived parent. It put client receipt before provider text in 44 of 60 scale trials, with negative readings down to −0.815 ms. Those are measurement errors, not physical latencies. The host and scale tables use the reruns with a shared monotonic clock (`process.hrtime.bigint()`, probe revision `0a387faf`). The installed package did not change. The conversation and link probes did not depend on the faulty clock.

### Foreground reads finish during a Memory search

The miss scanned a fixture of 46,622 entries with 421 MB of stored records. Both foreground requests went out during the miss at one of seven offsets (1–211 ms), for 35 samples per build. Neither foreground read finished before the miss ended on the baseline. Both finished during the miss in all 35 candidate trials, with the same response sizes (1,780 B for live open, 25,234 B for history) and the same search result.

| Loopback latency | Baseline | Candidate | p95, baseline → candidate |
| --- | ---: | ---: | ---: |
| Live-only open, first complete frame | 382.11 [276.44–495.73] | 1.57 [0.79–4.44] | 495.44 → 3.00 |
| Six-record history, complete | 382.18 [276.70–495.86] | 4.36 [3.43–7.17] | 495.63 → 6.33 |
| Search tool itself | 489.19 [467.70–503.14] | 496.15 [456.76–697.86] | 500.36 → 519.46 |
| Search input to terminal | 516.32 [489.14–528.27] | 523.25 [475.22–719.25] | 528.12 → 545.64 |

Median history latency fell by a factor of 87.7, above the 50× target. Both foreground p95s met the 10 ms target. The search tool took about 7 ms longer at the median and 19 ms longer at p95, with a 698 ms maximum. Median server CPU across the whole scenario was 519 → 516 ms. Separate CPU profiles (four timed searches per build, plus setup and warmup) sampled SQLite, JSON parsing, and matching on both builds. Pi's scheduler observer was the largest single leaf across each whole process. Those profiles do not isolate the cost of a search or establish CPU savings. Yielding between pages lets another request run while that work continues.

In 35 trials per build, a restarted host listed the same 458 conversations (61,630 B) in 22.49 [21.08–24.24] → 22.57 [21.23–24.99] ms. Cold list p95 rose from 24.07 to 24.78 ms. Warm list took about 1.99 ms on both builds (ranges 1.59–2.53 and 1.56–2.50 ms, p95 2.43 → 2.33). Cold here does not mean a cold filesystem cache. There was no cold-list batching change.

The existing conversation probe used five samples per case and timed receipt before JSON parsing. Its contention cases ran four parallel history reads totaling 21.77 MB. `projects` first-body time fell from 25.79 [7.39–30.23] to 19.01 [8.04–21.45] ms on the first pass, with overlapping ranges. On repeat it was 8.43 [7.42–9.18] → 8.02 [6.89–9.17] ms. All four history replies were still outstanding when `projects` was sent. That is client-side overlap, not proof of simultaneous server work. The live-only open stayed near 1 ms (1.20 → 0.97 ms to first body). The default open still sent 20.01 MB and took 36.68 [33.95–38.13] → 36.76 [34.68–38.89] ms to complete. Scheduling does not remove transfer costs from full reads.

### The first partial arrives sooner, with more frames

Each streaming case used 35 turns per build with 40 scripted chunks per turn. In the loaded case the search starts after the first partial and overlaps ongoing provider output. The first-text timing in that case is **not** a timing under an active miss.

| Loopback latency | Baseline | Candidate | p95, baseline → candidate |
| --- | ---: | ---: | ---: |
| Provider text to decoded SSE, plain | 90.01 [88.77–92.70] | 0.20 [0.16–0.27] | 91.89 → 0.27 |
| Input to first decoded text, plain | 107.31 [102.37–111.33] | 14.23 [12.97–18.38] | 111.12 → 18.27 |
| Gaps between partials, plain | 104.43 [101.06–115.42] | 34.30 [31.28–38.41] | 112.11 → 35.61 |
| Gaps between partials, with miss | 112.28 [103.26–589.71] | 32.51 [30.88–38.16] | 581.05 → 34.31 |
| Input to terminal, plain | 471.29 [459.40–480.10] | 462.58 [454.40–472.71] | 478.85 → 471.87 |
| Input to terminal, with miss | 973.34 [944.03–1,000.53] | 425.07 [416.36–450.46] | 999.60 → 449.60 |

The candidate met the 10 ms first-text and 50 ms gap targets on this workload. Gap p95 pools 105 → 454 intervals for plain streaming and 105 → 425 with a miss. Using each turn's worst gap gives candidate p95s of 37.51 and 37.14 ms, respectively. Median plain-stream frames rose from 9 to 19 and SSE body bytes from 18,650 to 19,648 B. Server CPU rose from 22.53 to 24.64 ms and client CPU from 4.35 to 5.15 ms. With the miss, server CPU for the combined work was 530 → 527 ms. The loaded stream finished earlier, but the competing turn took longer (median input to terminal 517 → 523 ms, p95 540 → 563 ms).

Separate stage traces (five plain and five loaded per build) put the largest change at publication. Pooled trace medians from provider text to watch adoption were 90.34 → 0.14 ms. Watch to SSE write took 0.052 → 0.008 ms, write to client chunk 0.604 → 0.146 ms, and chunk to decode 0.118 → 0.020 ms. Text to decode was 91.08 [89.47–93.41] → 0.32 [0.17–0.72] ms. Before that, input to admission publication took 3.07 → 1.40 ms, publication to provider start 4.38 → 2.25 ms, and provider start to first event 0.35 → 0.21 ms. First event to text took 11.31 → 11.85 ms. These instrumented samples are separate from the timing table.

### Compact open moves the answer ahead of large bodies

On the 40 ms RTT, 10 Mbit/s shaped link, the first window held 50 positions, with a 1.4 MB tool result newer than the answer. Each timing has five samples. Only the explicit compact request changed when the answer became available.

| Decoded result | Time (ms) | Response bytes |
| --- | ---: | ---: |
| Baseline full open, also fully hydrated | 1,250.49 [1,241.54–1,255.18] | 1,492,922 |
| Candidate full open, also fully hydrated | 1,249.09 [1,242.97–1,259.61] | 1,492,922 |
| Candidate compact open, inline answer | 99.11 [98.73–103.75] | 66,277 |
| Expand the large tool result | 1,172.34 [1,170.19–1,179.80] | 1,400,229 |
| Hydrate the rest | 69.26 [67.63–71.02] | 28,351 |
| Compact open plus both hydration reads | 1,342.09 [1,337.66–1,347.96] | 1,494,857 |

The compact answer arrived 12.6× sooner than the candidate full open, below 150 ms in every trial. The full frame takes about 1.19 seconds just to transmit at 10 Mbit/s. Compact deferred 16 bodies without changing positions. Median client and server CPU to the answer were 3.66 and 3.98 ms, versus 62.22 and 11.91 ms for candidate full open (full-open client CPU ranged from 19.89 to 72.78 ms). Hydrating all bodies cost about 93 ms more than opening full, with 1,935 extra bytes. Compact is useful when the reader does not need every body at once.

All five lifecycle trials checked exact expansion, a retry after a missing expansion, and repair of a 130-position reconnect gap in two pages. A small append that replaced a near-budget compact window cost 66,370 SSE bytes with live documents (about 53 ms of serialization on the link). Two folded commits in a smaller window cost 5,313 B. A replacement is paid on entry append, not on every text delta. The baseline control checked refusal of the compact opt-in and fallback to full reads.

### Project scale separates the selected chat from global readiness

Both arms ran on the candidate with 4, 32, and 128 stores and one or two devices. Each project had 12 conversations. The selected conversation held the same six records (about 25 KB) at every size. Both arms used six-row pages for conversation and fault lists. The `legacy` control waited for the project directory and used up to eight background workers per device. The `activity` reference client opened the known chat directly with compact entries, kept a timeline only for the selected project, and allowed one background refresh per device. The narrower width favors foreground work over global readiness. It is a client choice, not a host priority guarantee.

In the `0a387faf` activity trials, each device started discovery, then issued the known foreground calls in the same turn. All 150 trials completed. Five rounds alternated legacy and activity, then 15 more rounds ran activity only. That gives five trials per legacy cell and 20 per activity cell. The table uses the slower device for each measure in a two-device trial. Selected readiness is receipt of the six records and live state. Global readiness also requires discovery, lists, faults, inbox, and the requested timelines.

| Stores × devices | Legacy selected | Activity selected | Legacy globally ready | Activity globally ready |
| --- | ---: | ---: | ---: | ---: |
| 4 × 1 | 6.3 [6.1–6.8] | 6.3 [6.1–6.6] | 13.7 [13.3–14.0] | 14.9 [14.4–16.2] |
| 4 × 2 | 11.6 [11.3–11.7] | 11.7 [11.2–13.9] | 17.2 [16.8–17.4] | 17.7 [17.3–20.3] |
| 32 × 1 | 6.4 [6.2–6.7] | 6.5 [6.3–7.7] | 46.6 [45.8–48.8] | 54.9 [53.9–63.5] |
| 32 × 2 | 15.0 [14.9–17.0] | 12.2 [11.8–13.8] | 62.8 [62.1–69.4] | 58.0 [55.5–62.3] |
| 128 × 1 | 7.3 [7.1–7.4] | 7.3 [7.1–9.3] | 142.6 [140.6–143.7] | 173.8 [171.2–184.5] |
| 128 × 2 | 15.2 [14.3–15.5] | 12.3 [11.9–13.4] | 186.1 [184.4–189.9] | 175.4 [169.4–185.1] |

**Foreground tails.** The separate live-only open and history probes start at the first detail request in discovery and again during an isolated change. Dispatch does not prove concurrent execution on the server. Across activity cells, p95 was below 2.6 ms for live open and 3.0 ms for history during discovery, and below 1.0 and 1.8 ms during the change. These bounds use the slower device per trial. The corresponding legacy maxima across cells were 2.59 and 3.61 ms during discovery, and 1.07 and 1.58 ms during the change. The initial selected-chat calls were slower than these probes. With two devices, activity p95 for the initial compact frame was 12.2–13.1 ms across cells, and its parallel full-history check took 13.3–14.6 ms. The parallel history p95 also exceeded 10 ms at 128 stores and one device (10.1 ms).

**Partial tails.** The scripted reply ran in `@tau`, outside the projects under discovery. First provider text and receipt both fell inside discovery in 80 of 80 activity trials at 32 and 128 stores, and in none of the 40 at four stores. In the 80 overlapping trials, provider text to receipt took 0.79 [0.71–0.98] ms (p95 0.89). Legacy overlapped in 17 of 30 trials (maximum 0.84 ms in those 17). In activity mode, gaps that intersected discovery or isolated refresh had p95s of 42.53 and 42.62 ms (200 and 80 intervals, respectively). Both peaked at 42.93 ms. A gap can intersect both windows. Across the whole reply, activity gap p95 was 43.66 ms, but 104 of 3,720 gaps reached 50 ms and the longest was 58 ms. Taking the worst gap per activity turn gave a p95 of 54.69 ms. Legacy also had misses: 23 of 930 gaps reached 50 ms, with a maximum of 55.88 ms.

A separate four-store check increased the scripted pace from 200 to 4,000 tokens per second. All 40 trials overlapped discovery. First provider text to receipt p95 was 0.49 ms for one device and 0.52 ms for two (20 trials each). Gap p95 was 34.0–34.1 ms in each window (20 discovery gaps per cell, 20 and 21 isolated-refresh gaps). These trials are not pooled with the main matrix.

**Calls and streams.** At 4, 32, and 128 stores, legacy used 29, 169, and 649 cold requests per device. Activity used 27, 139, and 523. These counts include the foreground probes, and both clients still page all stores when cold. With matching stamps, activity reconnect used nine requests per device at every size, with no conversation or fault list reads. Legacy reconnect used 27, 167, and 647. One isolated change caused four detail reads per device, all in the changed project. Legacy explicitly requested that refresh. Neither mode issued requests during the 150 ms idle check. Activity kept four streams per device at every size (chat, selected timeline, inbox, and activity). Legacy kept 6, 34, or 130. The candidate host had one commit observer and one shared inbox decision watch per store while connected, in both modes, even with two devices. A single four-store run on the old build checked fallback from both opt-ins: 31 cold requests, six steady streams, and 6.6 ms selected versus 14.0 ms globally ready.

**Host resources.** Restart and shutdown time the seeded host, not process launch or fixture setup. RSS and active descriptor counts are snapshots, not peaks. The table combines both modes and device counts.

| Stores | Startup descriptors (project / total) | RSS at startup → active (MiB) | Restart | Shutdown |
| --- | ---: | ---: | ---: | ---: |
| 4 | 32 / 58 | 103 → 106–109 | 7.9 [7.4–9.2] | 4.0 [3.2–4.2] |
| 32 | 256 / 282 | 140–141 → 145–148 | 34.0 [32.7–38.3] | 16.6 [14.1–18.4] |
| 128 | 1,024 / 1,050 | 268–272 → 276–289 | 119.8 [115.0–124.2] | 55.0 [45.0–198.5] |

Across sizes, activity had 6–7 active HTTP sockets with one device and 12–13 with two. Legacy had 10–20 at four stores, 42–83 at 32, and 137–275 at 128. At 128 stores and two devices, activity peaked at 17 sockets versus 278 for legacy. Active descriptor counts were 1,062–1,063 versus 1,323–1,325. Peak streams were 11 versus 263, including the transient probes and the `@tau` stream. These savings come from the reference client's calls as well as the host's shared watches. They do not make the stores cheaper to open or keep resident. The 198.5 ms shutdown maximum was an activity trial at this size. All 600 disconnect drains returned to the startup descriptor and observer counts, with no sockets, streams, or decision watches left. The host released all project descriptors and observers at shutdown.

The discarded clock run also exposed real limits that do not depend on cross-process alignment. During unrelated system load, one legacy 128-store, two-device trial failed its second drain check. The host had 1,053 descriptors instead of the startup count of 1,050, with the same 1,024 project descriptors and no counted sockets, streams, or decision watches. The extra descriptors were unexplained. In the same run, activity readiness reached 3,024 ms and a partial gap reached 156 ms at 128 stores and two devices. Legacy history took as long as 141 ms at four stores and two devices. These client-clock timings are not pooled with the rerun. The workload does not establish a latency or drain guarantee under overload.

#### Foreground-first activity probe

In `8a3a7e4d`, the activity probe issues the known compact `open` and the parallel full `history` just before starting that device's discovery, without waiting for either reply. The work, calls, and timers are unchanged, as are the legacy and fallback controls. This is a reference-client tactic, not a host or app change or a latency guarantee.

A separate run used the same installed output as `bc9b25f7`, without dedicated cores. All 120 activity trials completed (20 per cell), with unchanged request and steady stream counts. One-trial legacy and fallback checks also passed on the candidate and baseline, respectively. The table compares runs without pooling them. Each p95 uses the slower device for that measure in each trial.

| Stores × devices | Initial compact frame p95 (ms), earlier → foreground first | Initial history p95 (ms), earlier → foreground first |
| --- | ---: | ---: |
| 4 × 1 | 6.38 → 5.14 | 9.20 → 5.49 |
| 4 × 2 | 12.17 → 7.34 | 13.28 → 10.11 |
| 32 × 1 | 6.99 → 5.25 | 9.75 → 5.66 |
| 32 × 2 | 13.14 → 7.19 | 14.59 → 10.03 |
| 128 × 1 | 7.54 → 4.79 | 10.13 → 5.17 |
| 128 × 2 | 12.87 → 8.55 | 13.90 → 10.32 |

Every compact frame arrived in under 10 ms. Initial history still missed 10 ms at p95 in every two-device cell (3, 3, and 8 of 20 trials reached 10 ms, respectively; maximum 12.69 ms). Selected readiness improved without a comparable gain in global readiness. At 128 stores and two devices, median selected readiness fell from 12.3 to 7.9 ms, while global readiness went from 175.4 [169.4–185.1] to 174.7 [171.0–199.9] ms. Global readiness still requires the background reads.

For the separate live-only open and history probes, the highest cell p95s were 2.50 and 3.26 ms during discovery, and 0.90 and 1.59 ms during isolated refresh. First provider text and receipt both fell inside discovery in all 80 trials at 32 and 128 stores (provider-to-partial p95 of 0.93 ms), and in none at four stores. Gaps intersecting discovery or isolated refresh had p95s of 42.72 and 42.84 ms, respectively (200 and 82 intervals). Across the whole reply, 114 of 3,720 gaps reached 50 ms. The p95 of each turn's worst gap was 55.08 ms. In round 6 at four stores and one device, first provider text took 78.6 ms to reach the client and the longest gap was 354.9 ms. Both fell outside discovery and isolated refresh. The run does not establish a cause.

### Separate diagnostics

A loopback sanity check on each build decoded identical 458-row list results with gzip (3,625 B) and identity (61,630 B), and checked 40 rapid successive opens. A separate candidate probe delivered a new project binding after a blocked initial inbox frame drained. These checks did not time those cases or change compression policy.

A synthetic model-catalog diagnostic made 85 credential lookups for 43 provider keys and returned zero available models. Across seven paired runs, a scratch implementation read a provider-keyed map under one existing login lock rather than taking the lock 85 times. The diagnostic dropped from 21.32 [19.18–22.40] to 0.81 [0.65–1.04] ms and distinguished two synthetic keys from an absent one. It used no real logins. This was not a shipping change or a measurement of real authentication.
