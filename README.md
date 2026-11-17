# AstraDrop

Condividi file e testo tra browser sulla stessa rete. HTML, CSS e JavaScript, Node.js 20+ e una sola dipendenza (`ws`). Nessuna compilazione richiesta.

## Avvio locale

```sh
npm ci
npm start
```

Apri `http://localhost:3000`. Sugli altri dispositivi usa l'indirizzo LAN del computer, disponibile in **Add device**. Per installare la PWA serve HTTPS attendibile.

## Hosting

Il server Node gestisce WebSocket, rilevamento dei dispositivi e inoltro dei trasferimenti. Le stanze sono conservate nella memoria del processo: usa una sola istanza del server.

### Vercel

La sola pubblicazione della cartella `public` mostra l'interfaccia ma non permette la condivisione: serve anche il backend.

Vercel supporta WebSocket, ma nuove connessioni possono raggiungere istanze diverse e le connessioni terminano al limite di durata della funzione. Questa versione usa stanze in memoria e non e ancora adattata a questa architettura. Prima di un deploy completo su Vercel occorre coordinare presenza e messaggi tra istanze tramite un servizio condiviso, oppure ospitare il backend su un server persistente e adattare il frontend a quell'indirizzo.

Riferimento: https://vercel.com/docs/functions/websockets

### Server Node persistente

`render.yaml` contiene una configurazione alternativa per Render con una sola istanza. Imposta un piano a pagamento: controlla il piano prima di creare il servizio. Avvio: `npm ci --omit=dev`, poi `npm start`. Health check: `/healthz`.

## Configurazione

- `PORT`: porta HTTP, predefinita `3000`.
- `TLS_CERT` e `TLS_KEY`: percorsi dei certificati per HTTPS locale.
- `TRUST_PROXY=1`: accetta gli header IP solo da un proxy su loopback.
- `TRUST_PROXY=render`: usa l'IP inoltrato quando `RENDER=true`.

I dispositivi LAN si vedono nella stessa stanza; sul server pubblico vengono raggruppati per IP pubblico. VPN e Private Relay possono separarli.

## Trasferimenti

Seleziona un dispositivo e invia file o testo. Il destinatario deve accettare. WebRTC trasferisce i dati direttamente; WebSocket fornisce un inoltro di riserva. Il server non salva file su disco.

Limiti: 256 MB per file, 256 MB di memoria per la ricezione e quattro trasferimenti attivi. Mantieni aperte le pagine e salva i file ricevuti prima di chiuderle. Le sessioni interrotte sono conservate per 90 secondi per consentire la riconnessione.

## File esclusi dal repository

Dipendenze installate, configurazioni locali, certificati, log, output di deploy e script di avvio specifici del PC non vengono pubblicati. `package-lock.json` rimane incluso per installazioni riproducibili.
