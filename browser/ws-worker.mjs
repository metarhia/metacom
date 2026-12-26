import { MetacomProxy } from '/metacom.mjs';
import { hostFingerprint, secureUrl } from '/keys.mjs';

// Worker whose upstream is the harness server over WebSocket: it seals the
// calls of `secure` and the streams its tabs protect
const proxy = new MetacomProxy({
  url: secureUrl,
  reconnectTimeout: 100,
  protection: {
    session: 'required',
    trusted: [hostFingerprint],
    protect: ['secure'],
  },
});
proxy.open().catch(() => {});
self.addEventListener('install', (event) =>
  event.waitUntil(self.skipWaiting()),
);
self.addEventListener('activate', (event) =>
  event.waitUntil(self.clients.claim()),
);
