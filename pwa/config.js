// FLXSL Sound iOS — configuration.
// La coquille native injecte FLX_NATIVE_APP avant ce fichier : elle sert
// /api elle-même via le schéma flxsl:// et n'a besoin d'aucun relais.
// La PWA hébergée utilise un transport public pour SoundCloud et le relais
// FLXSL pour l'audio ccMixter.
window.FLX_NATIVE_APP = !!window.FLX_NATIVE_APP;
window.FLX_IOS = true;
window.FLX_YT_DIRECT = true;
window.FLX_SC_DIRECT = !window.FLX_NATIVE_APP;
window.FLX_SC_CLIENT_ID = "ZQwbK1JR6Svs9xsJzQ0oDqiegz0A2U8d";
window.FLX_API_BASE = window.FLX_NATIVE_APP
  ? ""
  : "https://flxsl-sound-relay.longhaired-gauge.workers.dev";
window.FLX_BUILD = "1.5.3-ios.1";
