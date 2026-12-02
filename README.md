# AstraDrop

Condividi file e testo tra browser sulla stessa rete. HTML, CSS e JavaScript, Node.js 24, WebSocket (`ws`) e Redis per il deploy distribuito. Nessuna compilazione richiesta.

**[Apri AstraDrop online](https://astradrop.onrender.com/)**

## Avvio locale

Installa Git e Node.js 24.x (`node --version` per controllare la versione installata). Da un terminale:

```sh
git clone https://github.com/fraa33/astradrop.git
cd astradrop
npm ci
npm start
```

Per fermare il server premi Ctrl+C nel terminale.

Apri `http://localhost:3000`. Sugli altri dispositivi usa l'indirizzo LAN del computer, disponibile in **Add device**. Per installare la PWA serve HTTPS attendibile.

## Hosting

Il server Node gestisce WebSocket, rilevamento dei dispositivi e inoltro dei trasferimenti. In locale funziona senza database; su Vercel usa Redis per coordinare le istanze.

### Vercel

Il backend supporta istanze multiple tramite Redis: presenza, identita delle sessioni e inoltro dei messaggi sono condivisi. `api/ws.mjs` esporta il server HTTP per Vercel; `vercel.json` pubblica `public`, instrada `/ws` e `/healthz` alla funzione e imposta la regione Francoforte. Il frontend continua a usare lo stesso indirizzo del sito.

1. In Vercel scegli **Add New > Project**, importa il repository `fraa33/astradrop` e usa la radice del progetto.
2. Mantieni il preset **Other**, Node.js **24.x** e **Fluid compute** attivo. La configurazione nel repository imposta la cartella di output `public`; non serve un comando di build personalizzato.
3. Collega un database Redis dal Marketplace oppure usa un provider esistente. Deve supportare connessioni **TCP/TLS**, **Lua/EVAL** e **Pub/Sub**. Una sola API HTTP REST non basta.
4. Aggiungi la variabile server **`REDIS_URL`** nelle impostazioni del progetto, usando la connection string del provider, ad esempio `rediss://default:PASSWORD@HOST:6379`. Non mettere questa stringa in file pubblici. Se il provider crea solo variabili con prefissi propri, copia il valore della URL TCP/TLS in `REDIS_URL`.
5. Esegui il deploy. Apri **`https://TUO-SITO.vercel.app/healthz`**: deve rispondere `{"status":"ok"}`. Apri lo stesso URL del sito su due dispositivi collegati alla stessa rete e verifica che si vedano.

Le connessioni WebSocket si riconnettono automaticamente quando Vercel termina la funzione (configurata a 300 secondi); le identita e le stanze sopravvivono al cambio di istanza. Le sessioni chiuse restano disponibili per 90 secondi. Se un'istanza scompare senza chiudere le connessioni, la sua presenza scade dopo circa 45 secondi, con ulteriori 90 secondi per riprendere la sessione. I trasferimenti mantengono il protocollo di conferma e ripresa gia usato dal browser.

Redis conserva solo metadati temporanei; i messaggi e gli eventuali frammenti inoltrati passano su Pub/Sub senza essere archiviati dall'app. WebRTC continua a trasferire i file direttamente quando possibile. Per i relay, il traffico attraversa anche Redis: scegli una regione vicina e un piano adeguato all'uso.

Produzione e anteprime sono isolate automaticamente usando progetto, ambiente e branch Vercel. `REDIS_NAMESPACE` permette di scegliere un namespace esplicito: se lo imposti, usa valori diversi per produzione e anteprime. Senza `REDIS_URL`, Vercel risponde con errore di backend invece di creare stanze isolate per istanza.

La configurazione e i test locali sono inclusi; il deploy effettivo e il test sui tuoi dispositivi richiedono il tuo progetto Vercel e il database Redis. Riferimenti: [WebSocket e stato distribuito](https://vercel.com/docs/functions/websockets), [header IP verificati da Vercel](https://vercel.com/docs/headers/request-headers#x-vercel-forwarded-for).

### Server Node persistente

`render.yaml` contiene una configurazione alternativa per Render con una sola istanza. Imposta un piano a pagamento: controlla il piano prima di creare il servizio. Avvio: `npm ci --omit=dev`, poi `npm start`. Health check: `/healthz`.

## Configurazione

- `PORT`: porta HTTP, predefinita `3000`.
- `TLS_CERT` e `TLS_KEY`: percorsi dei certificati per HTTPS locale.
- `TRUST_PROXY=1`: accetta gli header IP solo da un proxy su loopback.
- `TRUST_PROXY=render`: usa l'IP inoltrato quando `RENDER=true`.
- `REDIS_URL`: connessione Redis; obbligatoria su Vercel e facoltativa in locale.
- `REDIS_NAMESPACE`: isolamento opzionale delle stanze nel database condiviso.

Su Vercel viene usato esclusivamente l'header IP `x-vercel-forwarded-for` impostato dalla piattaforma. Le stanze non possono essere selezionate dal browser e un indirizzo mancante o non valido viene rifiutato.

I dispositivi LAN si vedono nella stessa stanza; sul server pubblico vengono raggruppati per IP pubblico. VPN e Private Relay possono separarli. Un IP pubblico condiviso non identifica in modo univoco una persona o una rete domestica: controlla sempre il dispositivo destinatario prima di accettare o inviare dati.

## Trasferimenti

Seleziona un dispositivo e invia file o testo. Il destinatario deve accettare. WebRTC trasferisce i dati direttamente; WebSocket fornisce un inoltro di riserva. Il server non salva file su disco.

Limiti: 256 MB per file, 256 MB di memoria per la ricezione e quattro trasferimenti attivi. Mantieni aperte le pagine e salva i file ricevuti prima di chiuderle. Le sessioni interrotte sono conservate per 90 secondi per consentire la riconnessione.

## Risoluzione dei problemi

- **Il secondo dispositivo non apre la pagina locale:** usa l'indirizzo LAN mostrato in Add device, non `localhost`, che indica il dispositivo sul quale è aperto il browser. Verifica che il server sia ancora in esecuzione e che il firewall consenta la connessione sulla rete privata.
- **I dispositivi non si vedono:** verifica che siano collegati alla stessa rete e che non usino una rete ospiti con isolamento dei client. Sul sito pubblico, controlla anche VPN e Private Relay: possono far apparire i dispositivi con IP pubblici diversi.
- **La pagina si apre ma i trasferimenti non partono:** controlla `/healthz`. Su Vercel, una risposta `503` richiede di verificare la configurazione di `REDIS_URL` e la raggiungibilità del database.
- **Un trasferimento si interrompe:** lascia aperte entrambe le pagine e attendi la riconnessione. La sessione può essere ripresa entro la finestra di 90 secondi; oltre tale limite, prova a inviare nuovamente il file.
- **La PWA non si installa:** usa un indirizzo HTTPS con certificato attendibile. Il semplice indirizzo HTTP della LAN non è sufficiente per l'installazione.

## File esclusi dal repository

Dipendenze installate, configurazioni locali, certificati, log, output di deploy e script di avvio specifici del PC non vengono pubblicati. `package-lock.json` rimane incluso per installazioni riproducibili.

## Verifica del backend

```sh
npm run check
npm test
```

`npm run check` verifica la sintassi dei file JavaScript senza avviare il server. Non sostituisce i test funzionali.

I test locali controllano avvio, risorse, rilevamento e inoltro. Per eseguire anche i test distribuiti, imposta `REDIS_TEST_URL` verso un Redis di test con TCP e Pub/Sub (database separato dalla produzione), poi esegui `npm test`. In alternativa, `REDIS_TEST_SERVER` puo indicare un eseguibile `redis-server`: il test avvia un server temporaneo senza persistenza. Il test distribuito avvia due processi Node separati e verifica isolamento delle reti, trasferimenti byte per byte, ripresa su un'altra istanza, sessioni concorrenti, scadenze, limite della stanza e indisponibilita di Redis.
