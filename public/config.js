/* AYAN XD Pairing Panel — deployer config (fallback only).
 *
 * This is ONLY a fallback if the backend's GET /api/servers cannot be
 * reached. The real picker list always comes from the backend.
 *
 * SECURITY: never put backend URLs in this file (or any file under
 * public/). Upstream deployment URLs live ONLY in the server-side
 * UPSTREAMS_JSON env var — the browser only ever sees generic labels
 * like "Server 1" and talks to its own origin.
 */
window.PAIRING_SERVERS = [
  { id: 'server1', name: 'Server 1', local: true },
  { id: 'server2', name: 'Server 2', local: false }
];
