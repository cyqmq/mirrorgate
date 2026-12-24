# Fixed probe samples

The browser console probes mirrors against these fixed files instead of the
pasted link path (the same idea as a fixed `href` sample):

- `probe-latency.txt` — tiny file used for the latency/CORS header probe.
- `probe-speed.bin` — 512 KiB deterministic pseudo-random bytes used for the
  Range speed probe. The browser requests at most the first 256 KiB and stops
  early once enough data has arrived.

The URLs are recorded in `site/data/mirrors.json` under `probeUrls` and match
`core.DefaultLatencyProbeURL` / `core.DefaultSpeedProbeURL` in
`core/types.go`, so `cmd/sitegen` reproduces the same values.

Please keep both files stable (same paths and contents). They are served by
GitHub at:

- <https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-latency.txt>
- <https://raw.githubusercontent.com/cyqmq/mirrorgate/main/samples/probe-speed.bin>
