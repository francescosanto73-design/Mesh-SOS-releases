#!/usr/bin/env python3
"""Converte seed.json (dati iniziali dei turni) in istruzioni SQL per Cloudflare D1.

Uso: python3 seed_to_sql.py ../server/seed.json > seed.sql
Stessa logica di import_seed() in turni_server.py.
"""
import json
import sys


def q(v):
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, int):
        return str(v)
    return "'" + str(v).replace("'", "''") + "'"


def main(path):
    seed = json.load(open(path, encoding="utf-8"))
    out = []
    for i, nome in enumerate(seed.get("persone", [])):
        out.append(f"INSERT OR REPLACE INTO persone(nome, ordine) VALUES({q(nome)},{i});")
    for t in seed.get("turni", []):
        vals = [t["d1"], t["mese"], t["tipo"], t["d1"], t["d2"], t["tit"], t.get("cam", ""),
                t.get("fest", ""), 1 if t.get("proposta") else 0]
        out.append("INSERT OR REPLACE INTO turni(id,mese,tipo,d1,d2,tit,cam,fest,proposta) VALUES("
                   + ",".join(q(v) for v in vals) + ");")
    for o in seed.get("overrides", []):
        vals = [o["shift_id"], o["original_holder"], o["new_holder"], o.get("from_request")]
        out.append("INSERT OR REPLACE INTO overrides(shift_id,original_holder,new_holder,from_request) VALUES("
                   + ",".join(q(v) for v in vals) + ");")
    for r in seed.get("requests", []):
        vals = [r["id"], r["shift_id"], r["shift_label"], r["mese"], r["from"], r["status"], int(r["created_at"]),
                r.get("accepted_by"), r.get("accepted_at"), r.get("cancelled_at")]
        out.append("INSERT OR REPLACE INTO requests(id,shift_id,shift_label,mese,from_name,status,created_at,"
                   "accepted_by,accepted_at,cancelled_at) VALUES(" + ",".join(q(v) for v in vals) + ");")
    out.append("UPDATE meta SET v = CAST(v AS INTEGER) + 1 WHERE k='rev';")
    print("\n".join(out))


if __name__ == "__main__":
    main(sys.argv[1])
