// FLXSL Sound iOS — configuration.
// La coquille native injecte FLX_NATIVE_APP avant ce fichier : elle sert
// /api elle-même via le schéma flxsl:// et n'a besoin d'aucun relais.
// La PWA hébergée passe par le relais FLXSL (Worker Cloudflare) pour
// SoundCloud, ccMixter et l'audio ccMixter ; les transports publics restent
// en secours dans api.js.
window.FLX_NATIVE_APP = !!window.FLX_NATIVE_APP;
window.FLX_IOS = true;
window.FLX_YT_DIRECT = true;
window.FLX_SC_DIRECT = false;
window.FLX_SC_CLIENT_ID = "ZQwbK1JR6Svs9xsJzQ0oDqiegz0A2U8d";
window.FLX_API_BASE = window.FLX_NATIVE_APP
  ? ""
  : "https://flxsl-sound-relay.rust-centipede.workers.dev";
window.FLX_BUILD = "1.5.4-ios";
