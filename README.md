# Fabio — worker

Le worker lit les capteurs (Zigbee2MQTT), applique les règles de sécurité **sans IA**, et rapporte à l'API du back-office. Il tourne sur le Raspberry Pi.

| Règle | Ce que fait le worker |
|---|---|
| R1 | Machine en marche (puissance de sa prise) et atelier vide depuis `PRESENCE_ABSENT_S` : alerte. Capteur de présence muet = « inconnu », jamais « personne ». |
| R3 | Température au-dessus du seuil : alerte et coupe la prise (OFF). |

Le worker ne publie que des ordres **OFF** : il ne rallume jamais une prise. La configuration (capteurs, seuils) est mise en cache dans `cache/config.json` : sans l'API, la sécurité continue avec le cache.

## Lancer en émulation (sans matériel)

```bash
# 1. back-office + base (voir ../backoffice/README.md), puis les capteurs de démo :
cd ../backoffice && pnpm tsx scripts/seed-sensors.ts
# 2. dans worker/ : copier .env.example en .env, y mettre WORKER_API_TOKEN (celui du back-office)
pnpm install
pnpm emulator        # broker MQTT (aedes) + appareils factices
pnpm worker          # dans un autre terminal
pnpm cmd laser on    # scénarios : laser on|off, presence on|off, smoke 80, heat 90, plug printer on
```

Pour des démos rapides, mettre `PRESENCE_ABSENT_S=15` dans `.env`.

Tout ce que le worker envoie est marqué **simulé** tant que `SIMULATED=true`.

## Passer au vrai matériel

1. Installer Mosquitto et Zigbee2MQTT sur le Pi (voir `../docs/`), appairer les appareils avec **ces noms** : `prise-imprimante`, `prise-laser`, `presence-atelier`, `air-laser`, `temp-imprimante` (sinon, changer les `mqtt_topic` des capteurs en base).
2. Dans `.env` : `MQTT_URL=mqtt://<ip du Pi>:1883`, identifiants MQTT, `SIMULATED=false`. Plus d'émulateur.
3. **Vérifier avec le vrai matériel** (ce sont des hypothèses, voir `src/logic.ts`) : noms des champs Zigbee2MQTT (`power`, `state`, `occupancy`, `pm25`…), seuil `RUNNING_W`, seuils d'alerte.

Tests de la logique : `pnpm test`.

## Terminal : ordres, fermeture, robustesse

- **Ordres du back-office** (relevés toutes les 3 s) : allumer / éteindre une prise sur demande du
  fabmanager, ouvrir l'appairage Zigbee (`permit_join`, 2 min). Compte rendu renvoyé à l'API.
- **Fermeture planifiée** (réglée dans le back-office, gardée en cache dans `cache/closure.json`) :
  chaque jour à l'heure dite, toutes les prises sont coupées, sauf celles des machines en marche,
  coupées dès qu'elles s'arrêtent. Elle s'applique même sans Internet.
- **File locale** (`cache/queue.json`) : si l'API est injoignable, mesures, états et alertes sont gardés
  dans l'ordre avec leur heure d'origine, puis renvoyés au retour de la connexion.
- **Battement de cœur** toutes les 30 s : le back-office affiche le terminal en ligne / hors ligne.
- **Prise en charge générique** : le worker lit `zigbee2mqtt/bridge/devices`, déduit les capacités de
  chaque appareil de ses `exposes` et normalise ses messages; un nouveau capteur apparaît dans le
  back-office (Terminal & capteurs) sans changer le code, et se suit en un clic.
- Le terminal s'authentifie auprès de l'API avec son jeton (`WORKER_API_TOKEN`). Sur le vrai Pi,
  Mosquitto doit exiger un identifiant (`MQTT_USERNAME` / `MQTT_PASSWORD`) et ne pas être exposé
  sur Internet.

Émulateur : `door open|close` pilote un capteur d'ouverture qui n'apparaît qu'après un appairage
(pour démontrer la prise en charge générique).
