# 🎬 Ciné Commu

Regarder des films en direct avec sa commu : lecture synchronisée, chat, réactions. **200 personnes max par salon.**

## Lancer

```
npm install
npm start
```

Ouvre http://localhost:3000, choisis un pseudo et un code de salon, puis partage le lien d'invitation.

## Fonctionnement

- Le **premier arrivé est l'hôte** 👑 : il lance la vidéo et contrôle play / pause / avance pour tout le monde. Il peut donner le rôle d'hôte à un autre spectateur. Si l'hôte part, le plus ancien prend le relais.
- Vidéos acceptées : **liens YouTube**, **liens directs** (.mp4, .webm, .m3u8) et **tous les liens qui marchent dans VLC** (.mkv, .avi, HEVC, son AC3/DTS, liens http, flux IPTV…) grâce au **mode compatible VLC** : le serveur les convertit à la volée avec ffmpeg (inclus, rien à installer). Tu peux aussi déposer des fichiers dans le dossier `videos/`.
- Les spectateurs se recalent automatiquement toutes les 3 s (au-delà de 1,2 s d'écart). Ils gardent leur volume, le plein écran et un bouton « Resync ».
- Chat (anti-spam : 5 messages / 5 s) et réactions emoji qui volent sur la vidéo.

## Réglages

| Variable    | Défaut | Rôle                        |
|-------------|--------|-----------------------------|
| `PORT`      | 3000   | Port du serveur             |
| `MAX_USERS` | 200    | Nombre max de personnes par salon |
| `MAX_TRANSCODES` | 3 | Conversions ffmpeg simultanées max |
| `ALLOW_PRIVATE` | 0 | Mettre 1 pour autoriser les liens du réseau local (NAS…) |

## Mettre en ligne

N'importe quel hébergeur Node.js qui accepte les WebSockets (Render, Railway, Fly.io, un VPS…).

⚠️ Pour les fichiers du dossier `videos/`, c'est ton serveur qui envoie la vidéo à chaque spectateur : 200 personnes × un film HD (~5 Mb/s) ≈ 1 Gb/s de bande passante. Pour une grosse commu, préfère YouTube ou un lien hébergé sur un CDN.
