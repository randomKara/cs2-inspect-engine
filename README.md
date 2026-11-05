# skin-engine

Moteur de prévisualisation des skins CS2 : exploration des seeds ultra rapide (WebGL2, tous navigateurs) et générateur de captures utilisant le même code.

| Dossier | Rôle |
|---|---|
| `core/` | calculs purs, sans affichage : tirage du seed, placement, paramètres |
| `render/` | WebGL2 : peinture (un shader par style de peinture) + rendu de l'arme |
| `viewer/` | composant web `<skin-viewer>` |
| `shot/` | générateur de captures (Chromium sans écran + même code) |
| `pipeline/` | fichiers du jeu → modèles, textures KTX2, paramètres JSON ; décompilation des shaders |
| `tests/` | images de référence capturées dans le jeu + tests de non-régression |

Les fichiers de Valve (modèles, textures, shaders décompilés) ne sont jamais versionnés : `pipeline/` les régénère depuis une installation de CS2 dans `assets/`.

## Utilisation prévue (public)

MIAM n'est qu'un client parmi d'autres. Trois portes d'entrée, toutes servies par le même moteur :

- **Composant web** : `<script type="module" src=".../skin-viewer.js">` puis `<skin-viewer weapon="ak47" paint="44" seed="661" float="0.15">`.
- **Intégration iframe** : `/embed?weapon=ak47&paint=44&seed=661&float=0.15`, pour les sites qui ne veulent pas de JS.
- **API de captures** : `GET /v1/shot?weapon=ak47&paint=44&seed=661&float=0.15&view=side` → image WebP, mise en cache.
