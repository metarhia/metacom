# Manual release benchmarks

Run these commands from the repository root when evaluating a release.
Keep these measurements outside `npm test`, browser tests and CI workflows.

| Command                | Measures                                                        |
| ---------------------- | --------------------------------------------------------------- |
| `npm run bench`        | Node.js and browser chunk encoding, decoding and round trips    |
| `npm run bench:rpc`    | WebSocket echo throughput and p50/p95 round-trip latency        |
| `npm run bench:volume` | Large transfers, concurrent RPC and event loop delay under load |

The RPC run starts a loopback server on an ephemeral port. One client uses
one WebSocket and one authenticated session for both ordinary and sealed
calls. Each call echoes an object containing a numeric ID. The server checks
the protection mode and the client checks each reply.

Each row uses 256 warmup calls followed by 2,048 measured calls, with either
1 or 32 requests in flight. Timing starts after session setup and API discovery.
The client and server share one Node.js process. The results describe small
messages on a local machine. Measure WebRTC, streams and remote deployments
separately. Repeat runs under comparable load using the same Node.js version.

The volume suite uses loopback WebSockets and a simulated RTC transport.
It exercises bursts of up to 9,000 calls, compares event loop delay during
ordinary and sealed bursts and sends a 512 MiB upload from a child process
while the server's crypto threads are busy. Run this resource-intensive
suite separately on a machine with sufficient free memory.
