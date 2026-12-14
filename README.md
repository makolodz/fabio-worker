# Fabio : worker IoT

Le programme qui tourne sur le Raspberry Pi du fablab. Il lit les capteurs Zigbee, applique les règles de sécurité **sans IA**, exécute les ordres du fabmanager et rapporte tout à l'API du back-office. Il continue de protéger l'atelier quand Internet tombe.

> **Étape du parcours :** BUT MMI, 3e année (semestre 5, novembre-décembre 2026), en parallèle de mon alternance. SAÉ « IoT connecté » de l'IUT Clermont Auvergne, réalisée en solo en trois semaines.

## Le projet Fabio

Fabio est le compagnon d'un fablab. Des capteurs Zigbee (prises qui mesurent la puissance, radar de présence, qualité de l'air, température) remontent leurs mesures à un Raspberry Pi, qui les transmet à une API. Les makers suivent l'atelier depuis leur téléphone, et le fabmanager le pilote depuis un back-office web.

| Dépôt | Rôle | Stack |
|---|---|---|
| [fabio-backoffice](https://github.com/makolodz/fabio-backoffice) | API, écrans du fabmanager, base de données, IA, notifications push | Next.js, Prisma, PostgreSQL |
| [fabio-mobile](https://github.com/makolodz/fabio-mobile) | Appli des makers et du fabmanager | Expo, React Native, Expo Router |
| **fabio-worker** (ici) | Terminal IoT sur le Raspberry Pi : capteurs, règles de sécurité, ordres | Node.js, TypeScript, MQTT |
| [landing](https://github.com/makolodz/landing) | Site vitrine, en ligne sur [fabio.maxiko.fr](https://fabio.maxiko.fr) | Astro, Three.js |

```
Capteurs Zigbee -> Zigbee2MQTT -> Mosquitto -> worker -> API du back-office -> appli mobile et back-office web
```

## Les règles de sécurité

Elles tournent sur place, dans le worker, et ne dépendent ni d'Internet ni de l'IA.

| Règle | Déclencheur | Action |
|---|---|---|
| R1 | Une machine tourne (puissance de sa prise) et l'atelier est vide depuis `PRESENCE_ABSENT_S` | Alerte |
| R3 | Température au-dessus du seuil | Alerte et coupure de la prise |

Les principes qui ne bougent pas :

- Le worker **ne fait que couper** de lui-même. Il ne rallume une prise que sur ordre explicite du fabmanager.
- Un capteur muet donne l'état **« inconnu »**, jamais « libre » ni « personne ».
- Les alertes ont un délai de répit (`ALERT_COOLDOWN_S`) pour ne pas noyer le fabmanager.

## Ce que fait le worker

- **Ordres du back-office**, relevés toutes les 3 s : allumer ou éteindre une prise, ouvrir l'appairage Zigbee pendant 2 minutes. Le compte rendu renvoie l'**état réel** de la prise. Le back-office abandonne un ordre resté plus de 5 minutes sans réponse.
- **Fermeture planifiée** : chaque jour à l'heure réglée dans le back-office, toutes les prises sont coupées, sauf celles des machines en marche, coupées dès qu'elles s'arrêtent.
- **Fonctionnement hors ligne** : configuration, seuils et fermeture sont gardés en cache dans `cache/`. Si l'API ne répond plus, mesures, états et alertes attendent dans une file locale, dans l'ordre et avec leur heure d'origine, puis partent au retour de la connexion.
- **Battement de cœur** toutes les 30 s : le back-office affiche le terminal en ligne ou hors ligne.
- **Nouveaux capteurs sans code** : le worker lit la liste des appareils de Zigbee2MQTT, déduit les capacités de chacun (puissance, présence, particules fines…) et normalise leurs messages. Un capteur appairé apparaît dans le back-office et se suit en un clic.

## Lancer sans matériel

L'émulateur joue le broker MQTT (aedes) et des appareils factices. Il faut le [back-office](https://github.com/makolodz/fabio-backoffice) démarré, avec ses capteurs de démo (`pnpm tsx scripts/seed-sensors.ts` dans le back-office).

```bash
pnpm install
cp .env.example .env     # y mettre WORKER_API_TOKEN, le même que celui du back-office
pnpm emulator            # broker MQTT et appareils factices
pnpm worker              # dans un autre terminal
```

Puis on joue des scénarios :

```bash
pnpm cmd laser on        # la laser se met à tourner
pnpm cmd presence off    # l'atelier se vide : R1 déclenche après PRESENCE_ABSENT_S
pnpm cmd heat 90         # surchauffe : R3 alerte et coupe la prise
pnpm cmd smoke 80        # particules fines près de la laser (µg/m³)
pnpm cmd door open       # capteur d'ouverture : il n'existe qu'après un appairage lancé du back-office
```

`PRESENCE_ABSENT_S=15` dans `.env` raccourcit les démos. Tant que `SIMULATED=true`, tout ce que le worker envoie est marqué « simulé » à l'écran.

## Passer au vrai matériel

1. Sur le Pi : Mosquitto et Zigbee2MQTT, avec la clé ZBDongle-E. Appairer les appareils sous ces noms : `prise-imprimante`, `prise-laser`, `presence-atelier`, `air-laser`, `temp-imprimante` (ou adapter le `mqtt_topic` des capteurs en base).
2. Dans `.env` : `MQTT_URL=mqtt://<IP du Pi>:1883`, les identifiants MQTT et `SIMULATED=false`.
3. Mesurer sur le vrai matériel ce qui reste une hypothèse dans [`src/logic.ts`](src/logic.ts) : noms des champs Zigbee2MQTT, seuil de marche `RUNNING_W`, seuils d'alerte.

Mosquitto doit exiger un identifiant (`MQTT_USERNAME`, `MQTT_PASSWORD`) et ne jamais être exposé sur Internet. Le worker s'authentifie auprès de l'API avec son propre jeton (`WORKER_API_TOKEN`).

## Code et tests

| Fichier | Rôle |
|---|---|
| [`src/logic.ts`](src/logic.ts) | Logique pure, sans réseau : lecture des mesures, règles R1 et R3, fermeture planifiée, capacités des appareils |
| [`src/worker.ts`](src/worker.ts) | MQTT, appels à l'API, file d'attente et cache |
| [`src/emulator.ts`](src/emulator.ts) | Broker et appareils factices |

La logique est séparée des entrées-sorties pour être testée sans matériel : `pnpm test`. La CI GitHub Actions lance le typage, les tests et une recherche de secrets sur tout l'historique (gitleaks).
