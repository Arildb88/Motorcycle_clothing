# RideWear på hjemmeserver — iPad og telefon

Dette oppsettet bygger Flutter som webapp, serverer den med Nginx og sender
`/api/` videre til NestJS. PostgreSQL har et eget varig volum. Det bruker samme
prinsipp som Matbod, men et eget Compose-prosjekt og port 8092.

Offentlig adresse: **https://ridewear.tempo100.eu**.

## Første oppstart på Ubuntu-serveren

Kjør fra hjemmemappen. Docker og Docker Compose må allerede være installert.

```bash
git clone --branch feature/docker-web-preview https://github.com/Arildb88/Motorcycle_clothing.git RideWear
cd RideWear
python3 scripts/setup-docker-env.py
```

Oppsettsskriptet lager `.env.docker` med tre forskjellige tilfeldige hemmeligheter
og filrettigheter 600. Hvis filen allerede finnes, beholdes den urørt.
En fil som tidligere ble opprettet manuelt med tomme hemmeligheter må fylles
ut med `nano .env.docker`; generer hver verdi med `openssl rand -hex 32`.

**ORS-nøkkelen kan stå tom nå.** Innlogging, garderobe og profil kan testes uten
den. Stedsøk og ruteberegning viser en konfigurasjonsfeil; ingen falske steder,
ruter eller værdata brukes som erstatning. MET-vær krever ingen ORS-nøkkel,
men ruteavhengige anbefalinger kan ikke beregnes uten fungerende ruting.

MET-identifikasjonen er satt til prosjektets offentlige GitHub-adresse.
Den gamle lokale `apps/api/.env` brukes ikke av dette oppsettet og skal ikke
kopieres inn i image. Nøkler og `.env.docker` skal ikke committes.

```bash
sudo docker compose --env-file .env.docker -f compose.web.yml up -d --build
sudo docker compose --env-file .env.docker -f compose.web.yml ps
curl --fail http://127.0.0.1:8092/api/health
curl --head http://127.0.0.1:8092/
```

Første bygg laster ned Flutter og bygger API og webapp; det kan ta tid på den
lille hjemmeserveren. Ingen Flutter-installasjon trengs på selve serveren.
Bygget bruker Flutter 3.47.5 (samme SDK-familie som prosjektet); SDK-versjonen
kan styres med `FLUTTER_REF` i `.env.docker`. Pakkeversjoner følger lockfilen.

## Cloudflare Tunnel, som Matbod

I eksisterende tunnel **tempo100-acer**, legg til en ny publisert applikasjon:

| Innstilling | Verdi |
| --- | --- |
| Subdomain | `ridewear` |
| Domain | `tempo100.eu` |
| Service type | HTTP |
| Service URL | `localhost:8092` |

Dette gjelder når `cloudflared` kjører på Ubuntu-verten, som i det eksisterende
Matbod-oppsettet. Ikke send tunnelen direkte til API-port 3000. Hvis tunnelen
styres av en lokal YAML-fil, legg bare til denne ruten **før** eksisterende
catch-all og behold Matbod/Tempo100-rutene:

```yaml
- hostname: ridewear.tempo100.eu
  service: http://127.0.0.1:8092
```

Ikke erstatt hele tunnelkonfigurasjonen med dette utdraget. En containerisert
cloudflared på et annet nettverk kan ikke nå verten via sin egen localhost;
tilpass da nettverket eksplisitt før publisering.

Åpne **https://ridewear.tempo100.eu** i Safari eller Chrome. HTTPS er nødvendig
for sikker innlogging og posisjon i nettleseren. Ikke test innlogging via
`http://server-IP:8092`; porten er med vilje bundet til localhost. `curl` over
localhost brukes bare som teknisk helsesjekk. Du trenger ingen ruterportåpning.

Registrer en testkonto. Dette er en separat database; kontoer fra lokal
utviklingsdatabase følger ikke automatisk med. Eksterne OAuth- og SMTP-oppsett
er ikke konfigurert her. E-post/passord fungerer, men passordreset via e-post
krever et eget SMTP-oppsett. Annonser er deaktivert i webbygget.

## Legg til ORS-nøkkel senere

Åpne `nano .env.docker` og fyll inn `ORS_API_KEY`. Kjør deretter:

```bash
sudo docker compose --env-file .env.docker -f compose.web.yml up -d api
```

Dette oppdaterer API-konfigurasjonen uten å bygge webappen på nytt.

## Oppdatering

```bash
cd ~/RideWear
git pull --ff-only
sudo docker compose --env-file .env.docker -f compose.web.yml up -d --build
```

API oppdaterer eksisterende Prisma-migrasjoner ved oppstart. Datavolumet
beholdes ved rebuild/restart og vanlig `down`. **Ikke bruk `down -v`** hvis du
vil beholde kontoer og garderobe. Ikke endre databasepassordet bare i env-filen
etter første oppstart; et eksisterende Postgres-volum beholder sitt passord.

## Feilsøking og avgrensning

```bash
sudo docker compose --env-file .env.docker -f compose.web.yml logs --tail=80 api web
curl --fail https://ridewear.tempo100.eu/api/health
```

- `502` fra tunnelen: kontroller webcontaineren og at tunnelen peker på 8092.
- Byggfeil: behold første konkrete feilmelding fra bygget; ikke slett databasen.
- ORS-avvisning: kontroller servernøkkelen uten å publisere den i logger/chat.
- Vær utilgjengelig: kontroller MET-identifikasjon, nettverk og varseltidspunkt.
  Dette oppsettet velger ekte MET-data og aktiverer ingen mock-modus.
- Test nettleserinnlogging, garderobe, Arendal-stedsvalg, planlegging og vær på
  iPad/telefon. Webtesting erstatter ikke Android/iOS-testing av native funksjoner.

Database og API publiserer ingen vertsport. Bare Nginx har localhost-port 8092;
eksisterende Tempo100-port 3000 og Matbod-port 8091 påvirkes ikke.

## Verifikasjon for denne endringen

Compose-YAML og git-diff er kontrollert statisk. Miljøet der oppsettet ble laget
hadde verken Docker eller Flutter installert; image-bygg og nettleserflyt er
derfor ikke verifisert der. Kjør oppstart og helsesjekker ovenfor på serveren
før oppsettet regnes som ferdig testet. Ingen endringer er utført i DNS,
Cloudflare-tunnelen eller hjemmeserveren fra utviklingsmiljøet.
