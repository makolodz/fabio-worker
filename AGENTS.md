# Worker (terminal IoT) : guide pour agent IA

> Contexte commun aux quatre dépôts Fabio, invariants de sécurité et conventions : [PROJET.md](https://github.com/makolodz/fabio-backoffice/blob/main/docs/PROJET.md). Organisation du travail : [TRAVAIL.md](https://github.com/makolodz/fabio-backoffice/blob/main/docs/TRAVAIL.md). Lis-les d'abord ; ce fichier ne couvre que ce dépôt.

## Ce dépôt

Le **terminal IoT** : un service Node qui tourne sur le Raspberry Pi. Il lit les capteurs via MQTT (Zigbee2MQTT), applique les règles de sécurité **sans IA**, exécute les ordres de prise du fabmanager, rapporte au back-office (HTTPS, `Authorization: Bearer WORKER_API_TOKEN`).

## Commandes

```bash
pnpm install
cp .env.example .env                 # MQTT_URL, API_URL, WORKER_API_TOKEN, SIMULATED, seuils
pnpm emulator                        # broker MQTT aedes + appareils factices (pas de matériel)
pnpm worker                          # le worker (dans un autre terminal)
pnpm cmd laser on                    # scénarios : laser|presence|plug ... on|off, smoke 80, heat 90
pnpm typecheck && pnpm test          # à faire passer avant de dire « fini »
```

Pour des démos rapides : `PRESENCE_ABSENT_S=15`. Les capteurs de démo sont créés côté back-office avec `backoffice/scripts/seed-sensors.ts`.

## Carte du code

| Fichier | Contenu |
|---|---|
| `src/logic.ts` | Fonctions **pures** : états des prises, règle R1, seuils. Testées dans `logic.test.ts` : c'est là qu'on ajoute une règle |
| `src/worker.ts` | Connexion MQTT, appels API, relève des ordres toutes les 3 s, fermeture planifiée, file hors ligne, heartbeat |
| `src/emulator.ts` | Broker et appareils factices pour travailler sans matériel |
| `scripts/cmd.ts` | Déclenche des scénarios sur l'émulateur |
| `cache/` | Configuration, fermeture et file de mesures gardées localement (ignoré par git) |

## Règles propres à ce dépôt

- **Ne publier que des ordres OFF de sa propre initiative.** Allumer une prise n'est permis que pour un ordre explicite du fabmanager relevé via l'API.
- Un capteur muet donne un état **inconnu** (délai `STALE_S`), jamais « libre » ni « personne ».
- La sécurité doit continuer **sans Internet** : configuration et fermeture en cache, mesures en file d'attente, renvoyées au retour du réseau.
- Pas d'IA dans ce dépôt. Les règles sont déterministes et testées.
- Les noms des appareils Zigbee sont une convention : `prise-imprimante`, `prise-laser`, `presence-atelier`, `air-laser`, `temp-imprimante`. Le back-office relie un appareil à une machine depuis la page Terminal et capteurs.
- Les seuils (`RUNNING_W`, délai d'absence, températures) sont des hypothèses à **mesurer sur le vrai matériel** ; ne pas présenter une valeur par défaut comme une mesure.
- Sur le Pi : service systemd `fabio-worker` (dossier `~/fabio-worker`), Mosquitto en écoute locale avec identifiants. Voir `README.md` pour l'installation. `SIMULATED=false` seulement avec de vrais capteurs.
- La règle température s'appelle **R3** dans ce code et **R2** dans la présentation : même règle.

---

