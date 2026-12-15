# Metacom backlog

Review baseline [#573](https://github.com/metarhia/metacom/pull/573) at
`14269ef`. Priorities indicate the order of work within the current branch.
Checked items include the regression tests or commands that verify them.

## P0 · Delivery and resource lifetime

- [x] **Reject offline calls without a queue.** With `queueSize: 0`,
      a call made between close and reconnect could remain pending forever
      with `timeout: 0`. Direct and worker calls now fail once with 503.
      Covered in `test/cancel.js` and `test/cancel-router.js`.
- [x] **Withdraw a call cancelled while waiting for keys.** An aborted call
      previously reached the handler after verification. Cancellation now
      removes it from either queue until a sequence number is assigned.
      `test/protection-sealed.js` pauses verification and checks that both
      an aborted and a timed-out call have zero handler executions.
- [x] **Handle rejected record writes immediately.** A write exception
      used to produce a timeout followed by an invalid sequence. A failure
      after numbering now ends the session with `ERECORD` and rejects pending
      calls with `ECONNRESET`. `test/protection-rtc-session.js` exercises the
      exact RTC limit, one byte over and a successful call after reopening.
- [x] **Release expected protected downloads.** The worker owns the route
      until init. This removes the duplicate link reservation that survived
      cancellation. `test/protection-ports.js` cancels 50 downloads, verifies
      that another tab can download and checks refusal of a plain stream.
- [x] **Classify an empty hop list consistently.** The link now uses the
      same unknown network fallback as the connection description. See the
      policy checks in `test/link.js`.

## P1 · Simplify routing and protection

Preserve one upstream connection for ordinary and protected traffic.
Windows, the service worker and components inside one trusted process can
exchange data locally. Authorization to participate comes from the application.

- [x] **Keep multiplexing in trusted workers.** A router with an upstream
      accepts local ports only, including on upstream replacement. Keep
      `id → port` ownership across calls, replies, streams and cancellation.
      `test/proxy.js` and `test/protection-ports.js` cover shared connections.
- [x] **Remove transparent forwarding from RTC hosts.** The two xxii.chat
      hosts serve direct calls. Impress uses local worker ports. No application
      in the inspected checkouts supplied a peer upstream. `MetacomPeer`
      rejects the legacy RTC configuration. Missing methods retain the
      `503` response used during xxii.chat worker service teardown.
      See `test/peer.js`, `test/router.js` and `test/unregister.js`.
- [ ] **Separate peer identity, transport protection and content secrecy.**
      WebRTC protects [data channels](https://www.rfc-editor.org/rfc/rfc8831.html#section-5)
      and [media](https://www.rfc-editor.org/rfc/rfc8827.html#section-6.5) on
      each connection. A trusted host connecting two peers terminates each
      transport. Forward opaque application payloads unchanged when possible.
      For content private to the recipients, encrypt once at the producer and
      decrypt at consumption. Test byte equality across a relay. Keep routing
      metadata available without opening the payload.
- [ ] **Preserve authentication when reducing RTC record work.** A required
      session authenticates the endpoint according to policy. Selection controls
      which packets are sealed. xxii.chat checks `context.sealed` in `mesh.js`,
      binds the device to the session and uses `exportBinding` for server login.
      Define and test the admission rule for a verified RTC peer before relaxing
      any requirement. DTLS alone cannot set `context.sealed` or identify a user.
- [x] **Give each call and stream one owner.** The offline queue holds an
      entry until it is written or refused, so a call is always queued, in
      flight or settled. A call lists its uploads in `streams`; the router
      sends them together or fails them together. The link keeps record order
      only. See `test/cancel.js`, `test/router.js` and `test/link.js`.
- [x] **Define discovery after a change of upstream.** Local methods win over
      server ones of the same unit and reveal them when removed. A full
      introspection removes old stubs, an offline one only adds. Covered in
      `test/router.js` and `test/metacom.js`.
- [ ] **Check mixed versions during a browser update.** The RTC bridge now
      uses version 2 and binary chunks gain a kind byte during an endpoint
      session. Exercise an old tab with a new worker and the reverse. Record
      which pairs interoperate, how unsupported peers fail and how a tab
      reconnects after an update. Include a mixed client/server stream test.

## P1 · Repository maintenance

- [ ] **Check the browser build in CI.** After `npm ci`, run `npm run build`
      and `git diff --exit-code -- metacom.mjs` to catch a stale bundle.
      Verify that changing an ordered source without rebuilding fails the check.
      Exclude the generated file from automatic fixes.
- [x] **Compile the API usage examples.** `npm run types` now covers
      `types-check.ts` with the same strictness as the declarations. The
      signing callback, handler examples and RTC bridge version are aligned.
- [ ] **Limit browser exports.** `metarhia-build` 0.0.3 publishes every export
      of the selected modules, so helpers that modules share also leave the
      bundle. Let it read an optional `exports` list from `build.json`, fail
      on a listed name no module exports, and keep the present behavior without
      the list. The list here: `Metacom`, `MetacomProxy`, `MetacomRouter`,
      `MetacomPeer`, `MetacomRtcBridge`, `MetacomError`, the `Client*Transport`
      classes, `TRANSPORTS`, `RtcConnection`, `retireRtcGeneration`,
      `RtcChannelEndpoint`, `StreamQuota`, `MetaReadable`, `MetaWritable` and
      the functions under Helpers in the README, with both chunk codecs.
      XXII.chat imports `Metacom`, `MetacomProxy`, `MetacomPeer`,
      `MetacomError`, `RtcConnection` and `emitError` from the bundle.
- [x] **Clean up bind retries.** A failed attempt in `Server.listen` left its
      `listening` handler behind, so one success was announced several times.
      Each failure now removes it. `test/server.js` covers a busy port
      followed by success and by exhaustion.
- [ ] **Share codec test cases.** `test/chunks-node.js` and
      `test/chunks-browser.js` duplicate the basic encoding and decoding
      cases. Run one set of vectors against both implementations. Retain the
      platform-specific and cross-decoding cases. Cover multibyte IDs around
      the 255-byte boundary.

## P2 · Performance checks

- [x] **Respect transport backpressure.** `test/link.js` checks that a
      blocked channel resumes in order without replay, and that a late
      drain event cannot affect a new connection.
- [x] **Keep release measurements manual.** The latency probe and bulk
      stress scenarios moved out of test discovery. The [manual commands](benchmarks/README.md)
      cover codecs, ordinary and sealed RPC over one WebSocket, and volume.
- [ ] **Check outgoing message size before sealing.** When a transport
      has a known size limit, consider rejecting an oversized input before
      numbering. A subsequent valid RPC should succeed on the same session.
- [x] **Check queue limits in bytes.** Text counts in UTF-8 bytes. A record
      opens when it fits the 8 MiB window, a larger one alone. See
      `test/link.js` and `test/link-unsent.js`.
- [x] **Measure disconnect cost.** The offline queue is a map by call id, so
      `Metacom.queued` and the withdrawal of a call take constant time.
- [ ] **Extend manual performance coverage.** Compare the current
      same-process RPC benchmark with separate client and server processes,
      worker-routed calls, real WebRTC and representative streams. Include
      peak queued bytes and memory. Record handshake time separately.

## Consumer checks for changes to the protocol

These paths are relative to the respective application repositories.

| Consumer                                                                                 | Behavior to preserve                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| xxii.chat · `application/static/worker-runtime.js`, `upstream-auth.js`                   | Shared proxy, local methods, streams, session restoration and login binding           |
| xxii.chat · `application/static/call.js`, `call-relay.js`                                | Signaling RPC, control messages on a data channel, live audio and video tracks        |
| xxii.chat · `application/static/mesh.js`, `peer-transfer-link.js`, `hosted-peer-link.js` | Direct peer methods, reverse events, explicit application forwarding and file streams |
| xxii.chat · `application/static/video-swarm.js`                                          | Video pieces over RTC with the Metacom session disabled                               |
| xxii.chat · `application/static/protected-operation.js`, `protected-relay.js`            | Signed encrypted content can pass through a server without giving it content keys     |
| GlobalStorage · `lib/sync.js`, `lib/sync-routes.js`                                      | Supplied connection, page RPC, change events and binary streams for ranges            |
