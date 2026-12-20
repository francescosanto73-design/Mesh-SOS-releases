// Turni PV - calendario perpetuo.
// Regola (verificata sui turni pianificati 2026-2027):
//   - un turno ogni sabato-domenica;
//   - per ogni festività nazionale che cade da lunedì a venerdì, un turno vigilia + festivo;
//   - orari: weekend dalle 12:00 del sabato alle 20:00 della domenica; vigilia + festivo dalle 20:00 della vigilia
//     alle 20:00 del festivo;
//   - se il festivo cade di venerdì, il weekend resta dalle 12:00 del sabato e la notte del venerdì (20:00 -> 12:00
//     del sabato) e un turno a parte, libero da assegnare (lo crea il worker: vedi notteVenerdi), fuori dalla rotazione;
//   - i turni si assegnano a rotazione, nell'ordine della sequenza in vigore.
// La sequenza può cambiare nel tempo: ogni "segmento" vale dal giorno "dal" al successivo,
// e il primo turno dal giorno "dal" in poi tocca al primo nome della sua sequenza.

export const MESI_LUNGHI = ["Gennaio", "Febbraio", "Marzo", "Aprile", "Maggio", "Giugno", "Luglio", "Agosto",
  "Settembre", "Ottobre", "Novembre", "Dicembre"];

const DAY = 86400000;
export const toDate = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
export const ymd = (d) => d.toISOString().slice(0, 10);
export const addDays = (d, n) => new Date(d.getTime() + n * DAY);

function pasqua(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mese = Math.floor((h + l - 7 * m + 114) / 31), giorno = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, mese - 1, giorno));
}

const festivitaCache = new Map();
export function festivita(y) {
  if (festivitaCache.has(y)) return festivitaCache.get(y);
  const p = pasqua(y), f = new Map();
  const add = (d, nome) => f.set(ymd(d), nome);
  add(new Date(Date.UTC(y, 0, 1)), "Capodanno");
  add(new Date(Date.UTC(y, 0, 6)), "Epifania");
  add(p, "Pasqua");
  add(addDays(p, 1), "Pasquetta");
  add(new Date(Date.UTC(y, 3, 25)), "Festa della Liberazione");
  add(new Date(Date.UTC(y, 4, 1)), "Festa del Lavoro");
  add(new Date(Date.UTC(y, 5, 2)), "Festa della Repubblica");
  add(new Date(Date.UTC(y, 7, 15)), "Ferragosto");
  add(new Date(Date.UTC(y, 10, 1)), "Tutti i Santi");
  add(new Date(Date.UTC(y, 11, 8)), "Immacolata");
  add(new Date(Date.UTC(y, 11, 25)), "Natale");
  add(new Date(Date.UTC(y, 11, 26)), "Santo Stefano");
  festivitaCache.set(y, f);
  return f;
}
const nomeFesta = (d) => festivita(d.getUTCFullYear()).get(ymd(d));

/** Turni (senza titolare) il cui id (d1, o il sabato per un weekend anticipato) e tra da e a, inclusi, in ordine. */
export function turniTra(da, a) {
  const out = [];
  for (let d = toDate(da), fine = toDate(a); d <= fine; d = addDays(d, 1)) {
    const dopo = addDays(d, 1), wd = d.getUTCDay();
    if (wd === 6) { // sabato-domenica
      const fest = [nomeFesta(d), nomeFesta(dopo)].filter(Boolean).join("; ");
      out.push({ d1: ymd(d), d2: ymd(dopo), tipo: "s/d", fest });
    } else { // vigilia + festivo, se il festivo cade da lunedì a venerdì (sabato e domenica sono già nel weekend)
      const fest = nomeFesta(dopo), wd2 = dopo.getUTCDay();
      if (fest && wd2 >= 1 && wd2 <= 5) out.push({ d1: ymd(d), d2: ymd(dopo), tipo: "festivo", fest });
    }
  }
  return out;
}

/** Turni con titolare, da `da` a `a`, secondo i segmenti di rotazione [{dal, ordine}] ordinati per dal. */
export function turniAssegnati(segmenti, da, a) {
  const out = [];
  for (let s = 0; s < segmenti.length; s++) {
    const seg = segmenti[s];
    const fineSeg = s + 1 < segmenti.length ? ymd(addDays(toDate(segmenti[s + 1].dal), -1)) : a;
    const fine = fineSeg < a ? fineSeg : a;
    if (fine < da || fine < seg.dal) continue;
    const lista = turniTra(seg.dal, fine);
    lista.forEach((t, i) => {
      if ((t.id || t.d1) < da) return;
      const d2 = toDate(t.d2);
      out.push({ ...t, tit: seg.ordine[i % seg.ordine.length], cam: "", proposta: false,
        mese: `${MESI_LUNGHI[d2.getUTCMonth()]} ${d2.getUTCFullYear()}` });
    });
  }
  return out;
}

/** Venerdì festivi tra da e a (inclusi): la loro notte (20:00 -> 12:00 del sabato) e un turno libero a parte. */
export function venerdiFestivi(da, a) {
  const out = [];
  for (let d = toDate(da), fine = toDate(a); d <= fine; d = addDays(d, 1)) {
    const f = d.getUTCDay() === 5 && nomeFesta(d);
    if (f) out.push({ d1: ymd(d), d2: ymd(addDays(d, 1)), festa: f });
  }
  return out;
}

/** Il turno generato che inizia in `d1`, oppure null. */
export function turnoGenerato(segmenti, d1) {
  if (!segmenti.length || d1 < segmenti[0].dal) return null;
  return turniAssegnati(segmenti, d1, d1).find((t) => (t.id || t.d1) === d1) || null;
}
