# FLXSL Sound iOS

Version iOS de FLXSL Sound : coquille native Swift + WKWebView (interface
française, crédit FLXSL visible) et PWA installable en complément.

## Contenu

- `pwa/` — application web complète, prête pour GitHub Pages (source unique
  de l'interface).
- `ios/` — projet XcodeGen : AppDelegate/SceneDelegate, `WebViewController`,
  `AppSchemeHandler` (sert `flxsl://app` et `/api`), `PlayerBridge` (AVPlayer,
  écran verrouillé, commandes distantes), `APIService` (SoundCloud, ccMixter).
- `relay/` — Worker Cloudflare optionnel (`/sc`, `/resolve`, `/proxy`,
  `/cc/audio`, `/yt/*`), utile pour la PWA si vous l'hébergez vous-même.
- `serve.mjs` — serveur local pour tester la PWA (`node serve.mjs`).

## Application native

```bash
node sync-web.mjs          # copie pwa/ vers ios/Web/
cd ios
xcodegen generate
open FLXSLSound.xcodeproj  # nécessite macOS + Xcode
```

Le workflow `.github/workflows/ios.yml` produit un IPA **non signé** sur un
runner macOS : il faut ensuite le signer avec Sideloadly/AltStore et un Apple
ID gratuit (signature 7 jours). Aucun compte Apple Developer payant n'est
nécessaire.

## PWA

Le workflow `.github/workflows/pages.yml` publie `pwa/` sur GitHub Pages.
La PWA ne dépend d'aucun relais pour YouTube, Audius, Archive, radio-browser
et les webradios. SoundCloud passe par un transport public CORS ; ccMixter
n'est complet que dans l'application native (son API et ses fichiers refusent
les requêtes sans Referer).

## Sources publiques

FLXSL Sound n'utilise que des sources et API publiques. Aucun contournement
de DRM, de compte payant ou de paywall. Les webradios restent en `live:true`,
exclues du Flow et non téléchargeables. Le crédit « Made by FLXSL » ne doit
jamais être retiré.
