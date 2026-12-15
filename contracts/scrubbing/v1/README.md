# Scrubbing contract v1

Esempi condivisi della pulizia dei dati personali: per ogni nome di campo se il suo valore va
nascosto, per ogni testo libero il risultato atteso dopo la pulizia. Ogni SDK CloseYourIt li prova
sulla propria pulizia; un risultato diverso fa fallire i suoi controlli.

## Fonte canonica

I risultati attesi sono quelli del backend, che è l'autorità sui dati personali:
`closeyourit-rails`, `app/services/ingest/pii_scrubbing.rb` (`sensitive_name?` per i nomi di campo,
`scrub_message` per i testi). I testi vengono da `spec/services/ingest/pii_scrubbing_spec.rb`, dove
il backend li prova già con lo stesso risultato; i pochi casi in più seguono le stesse regole. Il
commit letto è in `../LOCK.json`.

Il contratto è nato in `closeyourit-dart` (CYDA-35) perché `closeyourit-docs`, dove vivono gli altri
contratti, non era disponibile. Quando `closeyourit-docs` lo recepisce, `LOCK.json` va ri-puntato lì
(stesso schema del contratto `ingest`) senza cambiare i file qui sotto.

## Cosa copre

- `fixtures/keys.json` — nomi di campo dei dati strutturati (dati extra, attributi, contesti) e se
  il loro valore diventa `[FILTERED]`. La regola è quella **comune a errori e log**: le parole lunghe
  come `password` e `credential` si riconoscono anche nei nomi composti. Quelle brevi come
  `pan`, `pin` e `auth` contano come parole intere. `span_id`, `mapping` e `author`
  restano leggibili. La regola include i nomi composti espliciti del server come `userpin`.
- `fixtures/messages.json` — testi liberi (messaggi d'errore e di log) e il testo atteso. Si nasconde
  **il valore**, il nome del campo resta leggibile: `password=hunter2` diventa
  `password=[FILTERED]`, `Authorization: Bearer …` diventa `Authorization: [FILTERED]`, un indirizzo
  email nel testo diventa `[FILTERED]`.

## Cosa non copre

- Gli indirizzi web nei campi strutturati (`url`, `href`, `referer`…): il backend ne toglie la query,
  gli SDK la trattano ciascuno a modo suo. Restano fuori finché non c'è una regola comune.
- Le intestazioni HTTP come dato strutturato e le regole del canale prestazioni.

## Regola per gli SDK

Su ogni esempio elencato il risultato deve essere **identico**. Su testi non elencati un SDK può
nascondere di più del backend (per esempio una credenziale citata in prosa, `rejected with Bearer
…`), mai di meno: una protezione in più non è una differenza da tollerare, è un'aggiunta dichiarata
nei test dell'SDK.

## Aggiornare il contratto

`SHA256SUMS` contiene l'impronta di ogni file di questa cartella; `../LOCK.json` contiene l'impronta
di `SHA256SUMS`. Per cambiare un esempio bisogna cambiare il file, rigenerare le impronte dalla
cartella `v1`:

```sh
sha256sum ./README.md ./fixtures/keys.json ./fixtures/messages.json ./manifest.json > SHA256SUMS
sha256sum SHA256SUMS
```

aggiornare `sha256sums` in `../LOCK.json` e copiare la cartella identica negli altri repository.
Un esempio cambiato senza aggiornare le impronte fa fallire i controlli.
