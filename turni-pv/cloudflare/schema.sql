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
