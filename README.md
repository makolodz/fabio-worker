# Fabio — worker

Le worker lit les capteurs (Zigbee2MQTT) et l'imprimante (MQTT Bambu Lab), applique les règles de sécurité **sans IA**, et rapporte à l'API du back-office. Il tourne sur le Raspberry Pi.

| Règle | Ce que fait le worker |
|---|---|
| R1 | Machine en marche (puissance de sa prise) et atelier vide depuis `PRESENCE_ABSENT_S` : alerte. Capteur de présence muet = « inconnu », jamais « personne ». |
| R2 | Fin ou échec d'impression : coupe la prise (OFF). |
| R3 | Température au-dessus du seuil : alerte et coupe la prise (OFF). |
| R4 | Lancement à distance : seulement l'imprimante 3D, libre, prise alimentée et mesure fraîche ; sinon la demande est refusée (`failed`). |

Le worker ne publie que des ordres **OFF** : il ne rallume jamais une prise. La configuration (capteurs, seuils) est mise en cache dans `cache/config.json` : sans l'API, la sécurité continue avec le cache.

## Lancer en émulation (sans matériel)

```bash
# 1. back-office + base (voir ../backoffice/README.md), puis les capteurs de démo :
cd ../backoffice && pnpm tsx scripts/seed-sensors.ts
# 2. dans worker/ : copier .env.example en .env, y mettre WORKER_API_TOKEN (celui du back-office)
pnpm install
pnpm emulator        # broker MQTT (aedes) + appareils factices
pnpm worker          # dans un autre terminal
pnpm cmd laser on    # scénarios : laser on|off, presence on|off, smoke 80, heat 90, print start|finish|fail
pnpm demo:print      # demande de lancement d'impression, comme l'appli mobile
```

Pour des démos rapides, mettre `PRESENCE_ABSENT_S=15` dans `.env`.

Tout ce que le worker envoie est marqué **simulé** tant que `SIMULATED=true`.

## Passer au vrai matériel

1. Installer Mosquitto et Zigbee2MQTT sur le Pi (voir `../docs/`), appairer les appareils avec **ces noms** : `prise-imprimante`, `prise-laser`, `presence-atelier`, `air-laser`, `temp-imprimante` (sinon, changer les `mqtt_topic` des capteurs en base).
2. Dans `.env` : `MQTT_URL=mqtt://<ip du Pi>:1883`, identifiants MQTT, `SIMULATED=false`. Plus d'émulateur.
3. **Vérifier avec le vrai matériel** (ce sont des hypothèses, voir `src/logic.ts`) : noms des champs Zigbee2MQTT (`power`, `state`, `occupancy`, `pm25`…), seuil `RUNNING_W`, seuils d'alerte.
4. Imprimante Bambu Lab : écrire la vraie commande de lancement (`pollPrintJobs` ne fait que publier un ordre factice) et le rapport réel (`device/<série>/report`, MQTT LAN avec code d'accès). Le fichier à imprimer doit déjà être sur l'imprimante.

Tests de la logique : `pnpm test`.
