# Google-innlogging på ridewear.tempo100.eu

Denne endringen støtter nettleserversjonen. Native Android/iOS bruker fortsatt
sine eksisterende innloggingsmetoder. Google er skjult til serveren har en
GOOGLE_CLIENT_ID. Det opprettes ingen ny tabell eller avhengighet.

## Google-oppsett

1. Åpne https://console.cloud.google.com/ og velg prosjektet ditt. Du kan bruke
   samme prosjekt som Matbod, men opprett en egen OAuth-klient for RideWear.
2. I Google Auth Platform / Clients oppretter du en klient av typen
   **Web application**, med navn **RideWear web**.
3. Legg til denne Authorized JavaScript origin: **https://ridewear.tempo100.eu**.
   Ingen sti eller avsluttende skråstrek. Dette oppsettet bruker Google Identity
   Services-popup og krever ingen callback-URL under Authorized redirect URIs.
4. Fyll ut appnavn, supportadresse og kontakt i Branding. Hvis appen står i
   Testing, legg til Google-kontoene som skal teste under Audience / Test users.
5. Kopier klient-ID-en som slutter på `.apps.googleusercontent.com`.

Dette er ikke samme innloggingsflyt som Matbods server-OAuth: her brukes GIS
med serververifisert ID-token. Klienthemmeligheten brukes derfor ikke og skal
ikke legges i Flutter eller sendes i chat.

## Server

I ~/RideWear/.env.docker legger du til:

```env
GOOGLE_CLIENT_ID=DIN_KLIENT_ID.apps.googleusercontent.com
```

Etter å ha hentet endringen på feature/docker-web-preview:

```bash
git pull --ff-only
sudo docker compose --env-file .env.docker -f compose.web.yml up -d --build api web
```

Google-knappen vises på innlogging/registrering når /api/auth/providers melder
Google aktivert. Første innlogging oppretter konto direkte, uten passordregistrering.
Eksisterende Google-identitet logger inn på samme bruker-ID.
Eksisterende konto med Gmail eller verifisert Google Workspace-adresse kobles direkte.
Andre adresser, som Hotmail, ber om eksisterende RideWear-passord én gang i
Google-flyten. Deretter holder Google alene. Dersom kontoen bare har en annen
sosial innloggingsmetode, brukes fortsatt Profil for å koble Google.

## Verifikasjon

Serveren sjekker signatur, forventet klient-ID, utløp, bekreftet e-post og nonce.
En 10-minutters utfordring kan fullføres bare én gang, også ved samtidige kall.
Google-identiteten lagres etter stabil Google sub-ID, ikke etter visningsnavn.
Linking krever RideWear-innlogging og samme bruker som startet utfordringen.
Ingen Google access/refresh-token lagres. RideWear utsteder sitt eget JWT.
Eksisterende ratebegrensning for auth-endepunkter gjelder også disse rutene.

API-build og målrettede Google-tester ble kjørt. Flutter-verktøy og Google-
klientoppsett var ikke tilgjengelig i utviklingsmiljøet. Webbygget og ekte
innlogging må derfor bekreftes på server/iPad. Test ny konto, gjentatt innlogging,
kansellert popup, e-postkonflikt og eksplisitt tilkobling fra Profil.
