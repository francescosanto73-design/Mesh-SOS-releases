-- Turni PV - stesso schema del server Python (turni_server.py), su Cloudflare D1.
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS persone(nome TEXT PRIMARY KEY, ordine INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS turni(
  id TEXT PRIMARY KEY, mese TEXT NOT NULL, tipo TEXT NOT NULL, d1 TEXT NOT NULL, d2 TEXT NOT NULL,
  tit TEXT NOT NULL, cam TEXT NOT NULL DEFAULT '', fest TEXT NOT NULL DEFAULT '', proposta INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS overrides(
  shift_id TEXT PRIMARY KEY, original_holder TEXT NOT NULL, new_holder TEXT NOT NULL, from_request TEXT);
CREATE TABLE IF NOT EXISTS requests(
  id TEXT PRIMARY KEY, shift_id TEXT NOT NULL, shift_label TEXT NOT NULL, mese TEXT NOT NULL,
  from_name TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
  accepted_by TEXT, accepted_at INTEGER, cancelled_at INTEGER);
CREATE INDEX IF NOT EXISTS requests_created ON requests(created_at DESC);
INSERT OR IGNORE INTO meta(k, v) VALUES('rev', '1');
-- Calendario perpetuo: sequenze di rotazione (ognuna vale dal giorno "dal" in poi).
CREATE TABLE IF NOT EXISTS rotazione(dal TEXT PRIMARY KEY, ordine TEXT NOT NULL, creato_da TEXT, creato_il INTEGER);
INSERT OR IGNORE INTO rotazione(dal, ordine) VALUES('2026-12-19', '["Annabella","Silvana","Luigi","Graziella","Antonella"]');
-- Commento obbligatorio delle richieste di cambio.
CREATE TABLE IF NOT EXISTS note_richieste(request_id TEXT PRIMARY KEY, testo TEXT NOT NULL);
-- Turni infrasettimanali: periodi aggiunti dall'amministratore e i loro turni (titolare NULL = libero).
CREATE TABLE IF NOT EXISTS periodi(id TEXT PRIMARY KEY, dal TEXT NOT NULL, al TEXT NOT NULL, giorno INTEGER NOT NULL,
  nota TEXT, creato_da TEXT, creato_il INTEGER);
CREATE TABLE IF NOT EXISTS extra_turni(id TEXT PRIMARY KEY, periodo TEXT NOT NULL, d1 TEXT NOT NULL, d2 TEXT NOT NULL, titolare TEXT);
CREATE INDEX IF NOT EXISTS extra_turni_d1 ON extra_turni(d1);
-- Proposte di turni infrasettimanali fatte da una persona (es. si ferma un giorno in piu): valgono solo
-- dopo l'approvazione dell'amministratore. stato: attesa | approvata | rifiutata | annullata | tolta.
CREATE TABLE IF NOT EXISTS proposte(id TEXT PRIMARY KEY, d1 TEXT NOT NULL, d2 TEXT NOT NULL, chi TEXT NOT NULL, nota TEXT NOT NULL,
  stato TEXT NOT NULL, creato_il INTEGER NOT NULL, deciso_da TEXT, deciso_il INTEGER);
CREATE INDEX IF NOT EXISTS proposte_d1 ON proposte(d1);
-- Registro delle novità: ogni cambiamento, per le notifiche a tutti.
CREATE TABLE IF NOT EXISTS eventi(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, autore TEXT, testo TEXT NOT NULL);
INSERT OR IGNORE INTO meta(k, v) SELECT 'push_last', CAST(COALESCE(MAX(id), 0) AS TEXT) FROM eventi;
-- Persone di riserva: non sono nella sequenza, ma possono coprire turni (cambi, turni liberi, assegnazioni).
CREATE TABLE IF NOT EXISTS riserve(nome TEXT PRIMARY KEY, creato_da TEXT, creato_il INTEGER);
-- Avvisi personali: un evento con destinatario arriva come notifica solo a quella persona.
CREATE TABLE IF NOT EXISTS eventi_per(evento_id INTEGER PRIMARY KEY, per TEXT NOT NULL);
-- Richieste di restituzione: chi ha un credito chiede a chi gli deve un turno di prendere un suo turno.
CREATE TABLE IF NOT EXISTS restituzioni(id TEXT PRIMARY KEY, shift_id TEXT NOT NULL, shift_label TEXT NOT NULL, mese TEXT NOT NULL,
  da TEXT NOT NULL, a TEXT NOT NULL, stato TEXT NOT NULL, creato_il INTEGER NOT NULL, deciso_il INTEGER);
CREATE INDEX IF NOT EXISTS restituzioni_stato ON restituzioni(stato, creato_il);
-- Chat di gruppo (messaggi conservati per sempre).
CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, autore TEXT NOT NULL, testo TEXT NOT NULL);
INSERT OR IGNORE INTO meta(k, v) SELECT 'chat_push_last', CAST(COALESCE(MAX(id), 0) AS TEXT) FROM chat;
-- Correzione dello storico: il turno di Ferragosto 2026 "di Vittoria" era un refuso del file iniziale (nessuno lo ha fatto).
UPDATE meta SET v = CAST(v AS INTEGER) + 1 WHERE k = 'rev' AND EXISTS (SELECT 1 FROM turni WHERE d1 = '2026-08-15' AND tit = 'Vittoria');
DELETE FROM overrides WHERE shift_id = '2026-08-15' AND EXISTS (SELECT 1 FROM turni WHERE d1 = '2026-08-15' AND tit = 'Vittoria');
DELETE FROM turni WHERE d1 = '2026-08-15' AND tit = 'Vittoria';

-- Messaggi automatici in chat (richieste di cambio e cambi accettati)
CREATE TABLE IF NOT EXISTS chat_auto(id INTEGER PRIMARY KEY);

-- Pagina "solo calendario": iscrizioni alle notifiche web (persona = chi si e scelto sulla pagina)
CREATE TABLE IF NOT EXISTS web_push(endpoint TEXT PRIMARY KEY, persona TEXT, creato_il INTEGER NOT NULL);

-- Turni volontari: infrasettimanali liberi presi dal calendario (le proposte approvate sono volontarie da sole)
CREATE TABLE IF NOT EXISTS volontari(shift_id TEXT PRIMARY KEY);
