/* AYAN XD Pairing Panel — deployer config.
 *
 * Edit this file on each deployment to point the server picker at the
 * real backends. Leave a url empty ('') to use the same origin (the
 * deployment this page itself is served from) — that is the default,
 * so one deployment works standalone with no edits at all.
 *
 * The live backend can also override this list via the SERVERS_JSON
 * env var (GET /api/servers); if the backend returns a list, it wins.
 */
window.PAIRING_SERVERS = [
  { id: 'server1', name: 'Server 1 — Uppcoder Spark', url: '' },
  { id: 'server2', name: 'Server 2 — EUserv', url: '' }
];
