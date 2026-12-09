# Agent browser throughput

The primary measurement is the rate at which a Python client receives correct, unique records from a 100-page job. The two desktop launcher trials separately measure the workflow from an operator-issued site grant through a saved extraction recipe and the last batch cursor.

## Paired bulk comparison

At release commit `c4ecac9`, the median paired speedup was **2.273× warm** (range 2.057–11.158×) and **2.210× cold** (range 1.869–6.565×). The candidate beat the baseline on 10/10 warm pairs and 10/10 cold pairs. The 100× target was missed. Warm median throughput was 3,679 correct rows/minute versus 1,529 on the reference.

| Bulk arm | Mode | Median correct rows/min | Min–max rows/min | p95 job seconds | Peak sampled RSS |
| --- | --- | ---: | ---: | ---: | ---: |
| Frozen baseline | Cold | 1,567.88 | 523.87–1,649.53 | 45.81 | 658.09 MiB |
| Frozen baseline | Warm | 1,529.02 | 331.02–1,717.14 | 72.50 | 660.09 MiB |
| Release | Cold | 3,458.90 | 3,060.11–3,512.93 | 7.84 | 590.47 MiB |
| Release | Warm | 3,678.91 | 3,067.26–3,732.20 | 7.82 | 602.58 MiB |

| Seed pair, zero-based | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold ratio | 2.133 | 6.565 | 2.207 | 2.430 | 3.300 | 2.213 | 2.278 | 1.869 | 2.128 | 2.184 |
| Warm ratio | 2.315 | 2.057 | 2.231 | 6.574 | 11.158 | 2.401 | 6.918 | 2.173 | 2.147 | 2.163 |

Each arm returned 8,000/8,000 correct rows from 2,000 source outcomes. Both had 100% precision and recall and zero duplicates, failed sources, retries or mutations. All 894 reference and 277 candidate memory samples succeeded. Provider-call and token counts were zero in both arms. The origin saw at most 2 simultaneous requests cold and 1 warm on the reference, and 2 cold and 1 warm on the release. All 77 measured release module hashes matched their Git blobs. Raw series directories are `release-paired-baseline` and `catalog-release-final-bulk`.

## Desktop launchers

Each launcher series uses the public Python client and a scoped read-only site grant. The rates include delivery of the last result cursor.

| Launcher | Mode | Median correct rows/min | Min–max rows/min | p95 job seconds | Peak concurrent origin requests |
| --- | --- | ---: | ---: | ---: | ---: |
| Portable Win32 | Cold | 3,799.38 | 3,010.08–3,832.52 | 7.97 | 1 |
| Portable Win32 | Warm | 3,805.21 | 3,527.25–3,827.22 | 6.80 | 1 |
| Electron | Cold | 3,255.09 | 2,286.46–3,497.46 | 10.50 | 1 |
| Electron | Warm | 3,371.12 | 2,521.90–3,767.33 | 9.52 | 1 |

Both launchers delivered 8,000/8,000 correct rows each, covering 2,000 completed source outcomes per host, with zero duplicates, failed sources, retries or mutations. Each launcher ran with sources from the same `c4ecac9` release revision. Both clients ran Python 3.12.10. The Electron runtime was 45.6.1 with Chromium 156.0.8078.129. Raw results are in `catalog-release-final-portable` and `catalog-release-final-electron`.

Creating and verifying the one-row recipe took a median 0.073 s (0.037–1.070 s) on portable and 0.021 s (0.009–0.486 s) on Electron. Comparing warm batches with the same seed’s bulk reference time, a single batch saved enough time to recover teaching on 10/10 portable and 10/10 Electron trials. The launcher job uses a different transport and extraction path. This calculation excludes human consent time and application startup.

## Earlier measurement

Before final release fixes, a full ten-pair series at `ed9b0ba` measured 2.055× warm and 1.818× cold against the same reference. Warm median correct rows/minute were 2,590 for direct bulk, 2,998 for portable shared-site batches and 2,014 for Electron shared-site batches. Differences across runs include host load and the order of measurement. The provisional bulk manifest recorded enclosing checkout `829aeb6`. All 77 measured Forge module hashes matched the archived `ed9b0ba` Git blobs. Its raw directories are `release-paired-candidate`, `catalog-shared-portable` and `catalog-shared-electron`.

The per-trial data includes every measured rate, row count, failure count, teaching duration, available resource counters and the SHA-256 of each original JSON file. [Download all 80 final samples](agent-throughput-trials.csv)

## Workload and measurement

- Each job has 100 pages on one loopback origin, four products per page and a four-worker ceiling. The server disables caching. It changes prices and column order, and uses held-out table markup with explicit header and body groups. The independent expected set contains the source path, SKU and price, so moving a row to the wrong source or replaying an old price fails.
- Each bulk pair starts with a fresh Chromium profile and process. Warm reuses that browser with new page contents. Both jobs include the HTTP request, queueing, navigation, extraction, returning the payload and scoring the rows. The timer excludes browser launch and fixture generation. Seeds run from 4912 to 4931 in the same order on each arm.
- Per job, throughput is `60 × correct unique rows / elapsed seconds`. For each mode, divide each candidate rate by its matched baseline rate and take the median of those ten ratios. The p95 is the nearest-rank 95th percentile, the slowest observation among ten. The origin records actual outstanding requests. The bulk harness samples combined browser and Python process resident memory and blocks and counts provider calls.
- Both bulk arms ran on the same Windows 11 build 26300 host with Python 3.12.16 and Chrome 157.0.8103.50. The Chromium executable SHA-256 is `fe202f5c51e1fe0f7b38e13b738e1ef3b0182f326c876eaa63d2ad3d197d8951`. The initial/minimum/maximum origin delays are 250 ms, 50 ms and 30 s. All baseline jobs ran first, followed by all candidate jobs. Pairing controls fixture differences. Host load and CPU scheduling were uncontrolled. The original frozen reference series previously measured 1,629.00 correct rows/minute cold and 1,695.78 warm, with corresponding p95 times of 16.25 s and 16.23 s. The matched-harness reference included jobs over 40 s. The earlier result shows run-to-run timing sensitivity. Only the current matched series enters the paired ratios.
- The frozen reference engine is commit `3feafa62e68312d3fe81251f631ab39ab90ffd9c`. The baseline archive uses the candidate's benchmark harness so both arms tolerate a Windows sharing violation while Chrome publishes its port before timing begins. The harness SHA-256 is `1e0b4b971206c9fd1680583b9b2bd97b68cec3665e659ea27ba92345f40a3792`. The resource sampler SHA-256 is `1cb274a271f19376923bf958115d3021e47a54516af88002309ffe0baf89a4a9`. The archive has no Git metadata. Its manifest records the individual source hashes. The comparison rejects different instrumentation, runtime identity, origin policy or seeds.
- On each desktop launcher the external SDK first reads the shared page and verifies a one-row teaching sample. Each pair gets a fresh origin and grant. Cold is the first batch under that recipe. Warm runs after it with fresh source data. Timed batches include job creation, polling, cursor delivery and scoring. Grant creation and teaching are outside the batch timer. The launcher harness records teaching time and per-source attempts. It has no process-memory or provider-call sampler. The portable trial uses the actual Win32 supervisor and generated operator controls in headless Chromium. Electron runs the actual shell with a disposable profile.

## What changed the timing

The bulk path skips its fixed settling wait when the browser's response and rendered document qualify as a passive static table. Pages that require the normal settling path retain it. Set `LUMINARA_BULK_FAST_PATH=0` to restore the original wait. A separate 24-page calibration varied this switch on the same candidate and measured each source. All 96 expected records passed in each run.

| Mean per source in calibration | Cold, switch off | Cold, switch on | Warm, switch off | Warm, switch on |
| --- | ---: | ---: | ---: | ---: |
| Navigation | 530.64 ms | 96.31 ms | 539.71 ms | 75.71 ms |
| Document read | 3.10 ms | 4.27 ms | 2.17 ms | 5.88 ms |
| Origin throttle wait | 96.29 ms | 231.29 ms | 24.17 ms | 152.42 ms |

All 24 sources used the expected path in each arm. The single calibration pair measured 3.86× cold and 3.38× warm. Four workers can now reach the origin queue sooner. With four rows per page and a 50 ms minimum interval, this fixture allows about 4,800 rows/minute in steady state, even with instantaneous page reads. That is about 3.1 times the matched warm baseline median. A 100× improvement from the same median would require about 153,000 rows/minute. The cap depends on the source's row density and rate policy. The measured workload covers static public HTML on one machine. Interactive pages, model-driven repairs, credentialed sites and multi-origin production traffic need separate measurements.

## Reproduce

Use two clean source checkouts or archives, one at `3feafa6` and one at the measured candidate `c4ecac9`. In the reference archive replace only `chromium-forge/forge/benchmark_catalog.py` with a byte-for-byte copy from the candidate. Use the same Python interpreter and browser executable for both arms. Supply fresh absolute output directories. All commands below use PowerShell.

```powershell
# Set these to absolute local paths before running.
# $python, $browser, $reference, $candidate, $baselineOut, $candidateOut
$common = @('--pairs', '10', '--pages', '100', '--seed', '4912',
            '--concurrency', '4', '--held-out', '--browser', $browser)
Push-Location (Join-Path $reference 'chromium-forge')
& $python -m forge benchmark-catalog --out $baselineOut --label baseline @common
Pop-Location
Push-Location (Join-Path $candidate 'chromium-forge')
& $python -m forge benchmark-catalog --out $candidateOut --label candidate @common
& $python -m forge compare-catalog $baselineOut $candidateOut
Pop-Location
```

For the operator tests, stage the portable Windows build as described in the README and build the Electron shell. Set `$portableOut` and `$electronOut` to new absolute directories and run the two launchers sequentially.

```powershell
Push-Location (Join-Path $candidate 'chromium-forge')
py -3.12 -W error -m tests.benchmark_portable_host --out $portableOut --pairs 10
Pop-Location
Push-Location (Join-Path $candidate 'luminara-shell')
node scripts/benchmark-shared.mjs --out $electronOut --pairs 10
Pop-Location
```

Each output directory contains its manifest, one JSON file of actual rows, source outcomes and metrics for each job, and a summary after the last job. The full local evidence directories are under `chromium-forge/outputs/`. The fixtures and scorers are version-controlled. [Bulk harness](../chromium-forge/forge/benchmark_catalog.py) · [Pair comparison](../chromium-forge/forge/compare_catalog.py) · [Launcher harness](../chromium-forge/forge/benchmark_shared_host.py) · [Build and setup](../README.md)
