# veracrypt-web

Page web statique pour ouvrir un conteneur VeraCrypt (AES) en **lecture seule**. Tout se passe dans le navigateur : ni le conteneur, ni le mot de passe, ni les fichiers ne quittent l'appareil.

La page tient en un seul fichier, [`docs/index.html`](docs/index.html). Téléchargez-le et ouvrez-le, même hors ligne.

## Utilisation

Choisissez le conteneur, saisissez le mot de passe et ajoutez les fichiers-clés s'il y en a. Un fichier-clé peut aussi servir seul, sans mot de passe.

Un clic sur un fichier l'ouvre dans un nouvel onglet si le navigateur sait l'afficher (texte, PDF, image, audio, vidéo, jusqu'à 1 Gio), sinon le télécharge. L'icône de droite télécharge toujours le fichier, ou le dossier en ZIP.

Un fichier que la page ne sait pas lire est affiché avec la raison. S'il se trouve dans un dossier téléchargé, le ZIP contient un fichier « Fichiers non inclus.txt » qui le signale.

## Ce qui est pris en charge

| | Pris en charge | Non pris en charge |
|---|---|---|
| Chiffrement | AES seul (AES-256-XTS) | Serpent, Twofish, Camellia, Kuznyechik, cascades |
| Dérivation de clé | SHA-512 (défaut de VeraCrypt), SHA-256, Argon2id, PIM | BLAKE2s, Whirlpool, Streebog |
| Volumes | Conteneurs standards et cachés, en-tête de secours | Disque ou partition système, volumes TrueCrypt |
| Fichiers-clés | Un ou plusieurs fichiers, avec ou sans mot de passe | Cartes à puce et jetons de sécurité, dossiers de fichiers-clés |
| Systèmes de fichiers | FAT12/16/32, exFAT, NTFS | ext4, APFS, etc. : l'image déchiffrée peut être exportée |
| NTFS | Fichiers fragmentés, à trous ou compressés (LZNT1) | Fichiers EFS ou CompactOS, contenu des liens et jonctions, flux secondaires |

Il faut un navigateur récent : Chrome ou Edge 123, Firefox 120, Safari 17.5, ou plus. Chrome et Edge sur ordinateur écrivent les téléchargements directement sur le disque. Les autres les gardent d'abord en mémoire, ce qui limite la taille des fichiers extraits.

Avec Argon2id, VeraCrypt impose 416 Mio de mémoire par défaut, et jusqu'à 1 Gio avec un PIM élevé : cela peut échouer sur un téléphone.

## Sécurité

- La page s'interdit toute requête réseau par une politique de sécurité (CSP), et n'autorise que son propre script, identifié par son empreinte.
- Elle n'embarque aucune bibliothèque tierce. AES-CBC et PBKDF2 viennent de WebCrypto ; XTS et Argon2id sont écrits ici et comparés à OpenSSL, à l'implémentation de référence et à de vrais conteneurs.
- Si vous l'utilisez depuis un site, vous faites confiance à ce site à chaque visite. Une copie locale évite ce risque.
- Les documents du conteneur ne peuvent exécuter aucun script : les onglets héritent de la CSP, et les fichiers HTML et SVG s'affichent comme du texte.
- « Verrouiller » arrête le worker qui détient les clés et ferme les onglets ouverts, mais aucun navigateur ne garantit l'effacement de la mémoire. Les fichiers téléchargés sont en clair.
- Ce code n'a pas fait l'objet d'un audit indépendant.

## Développement

Node.js 22.18 ou plus.

```sh
npm ci
npm run build       # produit docs/index.html
npm run typecheck
npm test            # tests unitaires (utilise la commande unzip)
npm run test:e2e    # test dans Chromium, à installer avec : npx playwright install chromium
```

`docs/index.html` est versionné : relancez `npm run build` après toute modification de `src/` ou `assembly/`. La compilation est reproductible, le script affiche l'empreinte SHA-256 du fichier.

Pour publier sur GitHub Pages, choisissez le dossier `/docs` de la branche dans les réglages du dépôt.

| Dossier | Contenu |
|---|---|
| `assembly/` | Argon2id en AssemblyScript (WebAssembly SIMD) |
| `src/core/` | En-tête, dérivation de clé, XTS, fichiers-clés, FAT, exFAT, NTFS, ZIP : sans dépendance au DOM |
| `src/worker.ts` | Worker qui détient les clés et lit le volume |
| `src/ui/` | Interface |
| `test/fixtures/` | Images et conteneurs de test, créés avec VeraCrypt 1.26.29, mkntfs et ntfs-3g par `scripts/make-fixtures.sh` |

## Licence

[MIT](LICENSE). Projet indépendant, sans lien avec les auteurs de VeraCrypt.
