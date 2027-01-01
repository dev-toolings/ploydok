# Infrastructure locale Ploydok

Ce dossier décrit uniquement l'environnement de développement Compose. Le
descriptor de production est `installer/templates/docker-stack.yml`.

## Démarrage rapide

```bash
# Depuis la racine du repo
make infra-up
```

Le Compose local démarre Postgres, Redis, Caddy, BuildKit, le registry et
l'agent. Caddy écoute sur `8181`/`8543`; son API d'administration passe par un
socket Unix, et le proxy `caddy-admin` la publie uniquement sur `127.0.0.1:2020`.

## Vérifier l'admin API

```bash
curl -sf http://127.0.0.1:2020/config/
```

Une réponse `null` (config vide) ou un objet JSON indique que Caddy fonctionne.

## Variables d'environnement

Les secrets locaux persistants vivent dans `apps/api/.env.local`. Initialisez
les valeurs absentes avec :

```bash
make secrets-init
```

Ne régénérez pas `SESSION_SECRET` ou `MASTER_KEY` sur une installation active :
cela invaliderait respectivement les sessions et les données chiffrées.

## Arrêt

```bash
make infra-stop
```

Utilisez `make infra-down` uniquement lorsqu'il faut retirer les conteneurs et
réseaux de développement. Les volumes de données ne sont pas supprimés par
cette commande.

## Sécurité de l’API d’administration

**L'admin API Caddy ne doit JAMAIS être exposée publiquement.**

Caddy n'écoute plus l'admin API en TCP. Le mapping `127.0.0.1:2020:2019` du
proxy `caddy-admin` empêche une exposition sur les interfaces publiques de
l'hôte. Ne le remplacez jamais par un binding `0.0.0.0`.

Cette protection locale ne décrit pas à elle seule la frontière de production :
le réseau d'administration Caddy du stack doit également rester inaccessible
aux workloads utilisateurs. Caddy rejoint les réseaux projet, donc l'admin TCP
ne doit jamais y être publié.

## Configuration Caddy

Le `Caddyfile` dans `infra/caddy/Caddyfile` sert uniquement de bootstrap :
- `auto_https off` pour le développement local.
- En production, retirer cette directive ; Caddy gérera TLS via ACME (Let's Encrypt).
- La configuration opérationnelle (routes, upstreams) est injectée dynamiquement via
  `CaddyClient` depuis `apps/api/src/caddy/`.

## Agent

Le service `agent` est construit depuis `agent/Dockerfile`. Sous Linux, l’API
utilise le socket gRPC `/tmp/ploydok/agent.sock`. Sur Mac, Make ajoute
[`docker-compose.macos.yml`](docker-compose.macos.yml) pour joindre l’agent
sur `127.0.0.1:50051` avec authentification mutuelle par certificats. Les
certificats de développement restent dans `~/.ploydok-dev/agent-pki/`.

`make setup` attend que l’agent réponde depuis l’hôte avant de rendre la main.
Pour suivre sa première compilation, lancez `make agent-logs` dans un autre
terminal.
