"""Kör insan etiketlerinin analizi (makale hakem istekleri 3a ve 4).

Girdi:
    outputs/etiketleme_anahtar_<dil>.csv      scripts/make_label_packages.py üretir (metin yok)
    outputs/etiketleme_evren_<dil>.json       havuz büyüklükleri (ağırlıklı oranlar için)
    A ve B'nin etiketleme aracından indirdiği CSV dosyaları (etiketler_<dil>-A.csv, etiketler_<dil>-B.csv)
    İsteğe bağlı uzlaşma dosyası: madde, memnuniyetsiz[, tekrar] sütunlu CSV (anlaşmazlıklar konuşulduktan sonra)

Ölçüler (her biri %95 Wilson aralığıyla):
    uyum                 ham uyum ve Cohen kappa; "emin değilim" ayrı sınıf (üç sınıf) ve "hayır" sayılarak (iki sınıf)
    altın etiket         uzlaşma dosyası varsa o; yoksa katı (ikisi de "evet") ve gevşek (en az biri "evet")
    İngilizce
      taban              rastgele katmanda insanların "memnuniyetsiz" oranı
      wildfeedback       WildFeedback etiketinin insan etiketine göre kesinliği ve yakalaması; yakalama, havuz
                         büyüklükleriyle ağırlıklandırılır (wf_dsat katmanı WildFeedback=1 mesajların, rastgele
                         katmandaki WildFeedback=0 mesajlar WildFeedback=0 mesajların basit rastgele örneklemi)
      eklenti            şerit ve kart katmanlarında insanların "memnuniyetsiz" oranı (eklentinin insan etiketine
                         göre isabeti) ve aynı maddelerde WildFeedback'e göre isabet (ikisi yan yana)
    Türkçe
      taban              rastgele katmanda "memnuniyetsiz" ve "tekrar" oranı
      onarım sinyali     onarim katmanında "memnuniyetsiz" oranı (kesinlik); yakalama ağırlıklı
      tekrar sinyali     benzer katmanında "tekrar" oranı (kesinlik) ve "memnuniyetsiz" oranı; yakalama ağırlıklı

Çıktı: outputs/insan_etiketi_<dil>.json (yalnızca sayılar)

Çalıştırma:
    python scripts/analyze_labels.py --lang en --a etiketler_en-A.csv --b etiketler_en-B.csv [--uzlasma uzlasma_en.csv]
"""

import argparse
import csv
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
YES, NO, UNSURE = "evet", "hayir", "emin_degilim"


def wilson(k, n, z=1.96):
    if not n:
        return None
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(c - h, 4), round(c + h, 4)]


def rate(values):
    """0/1 listesinin oranı ve aralığı."""
    n, k = len(values), sum(values)
    return {"n": n, "evet": k, "oran": round(k / n, 4) if n else None, "aralik_95": wilson(k, n)}


def kappa(a, b):
    """Cohen kappa ve ham uyum (aynı uzunlukta etiket listeleri)."""
    n = len(a)
    if n == 0:
        return {"n": 0, "ham_uyum": None, "kappa": None}
    cats = sorted(set(a) | set(b))
    po = sum(x == y for x, y in zip(a, b)) / n
    pe = sum((a.count(c) / n) * (b.count(c) / n) for c in cats)
    k = None if pe == 1 else (po - pe) / (1 - pe)
    return {"n": n, "ham_uyum": round(po, 4), "kappa": None if k is None else round(k, 4)}


def read_csv(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def labels_by_item(rows, question):
    return {r["madde"]: r.get(question, "").strip() for r in rows if r.get(question, "").strip()}


def agreement(a, b, question):
    common = sorted(set(a) & set(b))
    three = kappa([a[m] for m in common], [b[m] for m in common])
    binar = kappa([int(a[m] == YES) for m in common], [int(b[m] == YES) for m in common])
    sure = [m for m in common if a[m] != UNSURE and b[m] != UNSURE]
    return {"ortak_madde": len(common), "uc_sinif": three, "iki_sinif_emin_degilim_hayir": binar,
            "emin_olunanlarda": kappa([a[m] for m in sure], [b[m] for m in sure]),
            "emin_degilim_A": sum(a[m] == UNSURE for m in common), "emin_degilim_B": sum(b[m] == UNSURE for m in common)}


def gold(a, b, adjudicated, question):
    """{madde: 0/1} sözlükleri: uzlaşma, katı ve gevşek."""
    common = set(a) & set(b)
    out = {"kati": {m: int(a[m] == YES and b[m] == YES) for m in common},
           "gevsek": {m: int(a[m] == YES or b[m] == YES) for m in common}}
    if adjudicated:
        out["uzlasma"] = {m: int(v == YES) for m, v in adjudicated.items() if v in (YES, NO)}
    return out


def in_stratum(key_row, name):
    return name in key_row["katmanlar"].split("|")


def weighted_recall(p_pos_given_flag, p_pos_given_noflag, n_flag, n_noflag):
    """P(işaret | insan evet), havuz büyüklükleriyle: N1·P(h|1) / (N1·P(h|1) + N0·P(h|0))."""
    if p_pos_given_flag is None or p_pos_given_noflag is None:
        return None
    a, b = n_flag * p_pos_given_flag, n_noflag * p_pos_given_noflag
    return round(a / (a + b), 4) if a + b else None


def analyze_en(key, population, golds):
    out = {}
    n_all = population["uygun_mesaj"]
    n_wf1 = population["wf_memnuniyetsiz_mesaj"]
    for name, g in golds.items():
        rows = [r for r in key if r["madde"] in g]
        rnd = [r for r in rows if in_stratum(r, "rastgele")]
        wf1 = [r for r in rows if in_stratum(r, "wf_dsat") or (in_stratum(r, "rastgele") and r["wf_memnuniyetsiz"] == "1")]
        wf0 = [r for r in rnd if r["wf_memnuniyetsiz"] == "0"]
        p1 = rate([g[r["madde"]] for r in wf1])
        p0 = rate([g[r["madde"]] for r in wf0])
        entry = {
            "taban_insan": rate([g[r["madde"]] for r in rnd]),
            "taban_wildfeedback_ayni_maddeler": rate([int(r["wf_memnuniyetsiz"] == "1") for r in rnd]),
            "wildfeedback": {
                "kesinlik_P_insan_evet_WF1": p1,
                "P_insan_evet_WF0": p0,
                "yakalama_agirlikli": weighted_recall(p1["oran"], p0["oran"], n_wf1, n_all - n_wf1),
                "rastgele_katmanda_uyum": kappa([g[r["madde"]] for r in rnd], [int(r["wf_memnuniyetsiz"] == "1") for r in rnd]),
            },
            "eklenti": {},
        }
        for stratum in ("serit", "kart"):
            sub = [r for r in rows if in_stratum(r, stratum)]
            entry["eklenti"][stratum] = {"insan_etiketine_gore_isabet": rate([g[r["madde"]] for r in sub]),
                                         "wildfeedback_etiketine_gore_isabet": rate([int(r["wf_memnuniyetsiz"] == "1") for r in sub])}
        out[name] = entry
    return out


def analyze_tr(key, population, golds_dsat, golds_rep):
    out = {}
    n_all = population["uygun_mesaj"]
    pools = population["havuzlar"]
    for name in golds_dsat:
        gd, gr = golds_dsat[name], golds_rep.get(name, {})
        rows = [r for r in key if r["madde"] in gd]
        rnd = [r for r in rows if in_stratum(r, "rastgele")]
        rep = [r for r in rows if in_stratum(r, "onarim")]
        sim = [r for r in rows if in_stratum(r, "benzer")]
        p_rep = rate([gd[r["madde"]] for r in rep])
        p_norep = rate([gd[r["madde"]] for r in rnd if r["kafi_guclu_onarim"] == "0"])
        sim_rep = [r for r in sim if r["madde"] in gr]
        p_sim = rate([gr[r["madde"]] for r in sim_rep])
        p_nosim = rate([gr[r["madde"]] for r in rnd if r["kafi_benzer"] == "0" and r["madde"] in gr])
        out[name] = {
            "taban_memnuniyetsiz": rate([gd[r["madde"]] for r in rnd]),
            "taban_tekrar": rate([gr[r["madde"]] for r in rnd if r["madde"] in gr]),
            "onarim_sinyali": {"kesinlik_memnuniyetsiz": p_rep, "P_memnuniyetsiz_sinyal_yok": p_norep,
                               "yakalama_agirlikli": weighted_recall(p_rep["oran"], p_norep["oran"], pools["onarim"], n_all - pools["onarim"])},
            "tekrar_sinyali": {"kesinlik_tekrar": p_sim, "P_tekrar_sinyal_yok": p_nosim,
                               "yakalama_agirlikli": weighted_recall(p_sim["oran"], p_nosim["oran"], pools["benzer"], n_all - pools["benzer"]),
                               "memnuniyetsiz_orani": rate([gd[r["madde"]] for r in sim])},
            "eklenti_onerisi_olan_maddeler": rate([gd[r["madde"]] for r in rows if r["kafi_serit"] == "1" or r["kafi_kart_onceki_cevapta"] == "1"]),
        }
    return out


def main():
    ap = argparse.ArgumentParser(description="Kör insan etiketlerinin analizi")
    ap.add_argument("--lang", choices=["en", "tr"], required=True)
    ap.add_argument("--a", type=Path, required=True, help="A'nın CSV dosyası")
    ap.add_argument("--b", type=Path, required=True, help="B'nin CSV dosyası")
    ap.add_argument("--uzlasma", type=Path, help="anlaşmazlıklar konuşulduktan sonraki etiketler (isteğe bağlı)")
    ap.add_argument("--out", type=Path, help="çıktı (varsayılan outputs/insan_etiketi_<dil>.json)")
    args = ap.parse_args()

    key = read_csv(ROOT / "outputs" / f"etiketleme_anahtar_{args.lang}.csv")
    population = json.loads((ROOT / "outputs" / f"etiketleme_evren_{args.lang}.json").read_text(encoding="utf-8"))
    rows_a, rows_b = read_csv(args.a), read_csv(args.b)
    adj = read_csv(args.uzlasma) if args.uzlasma else []
    known = {r["madde"] for r in key}
    for name, rows in (("A", rows_a), ("B", rows_b)):
        unknown = {r["madde"] for r in rows} - known
        if unknown:
            raise SystemExit(f"{name} dosyasında anahtarda olmayan {len(unknown)} madde var; dosya başka pakete ait olabilir.")

    questions = ["memnuniyetsiz"] + (["tekrar"] if args.lang == "tr" else [])
    result = {"dil": args.lang, "anahtar_madde": len(key), "uyum": {}}
    golds = {}
    for q in questions:
        a, b = labels_by_item(rows_a, q), labels_by_item(rows_b, q)
        result["uyum"][q] = agreement(a, b, q)
        golds[q] = gold(a, b, labels_by_item(adj, q) if adj else None, q)
    result["etiketlenen"] = {"A": len(labels_by_item(rows_a, "memnuniyetsiz")), "B": len(labels_by_item(rows_b, "memnuniyetsiz"))}
    if args.lang == "en":
        result["sonuclar"] = analyze_en(key, population, golds["memnuniyetsiz"])
    else:
        result["sonuclar"] = analyze_tr(key, population, golds["memnuniyetsiz"], golds["tekrar"])
    result["not"] = ("Katı altın etiket: iki etiketleyici de 'evet'. Gevşek: en az biri 'evet'. 'uzlasma' yalnızca "
                     "uzlaşma dosyası verildiyse. Aralıklar %95 Wilson.")
    out = args.out or ROOT / "outputs" / f"insan_etiketi_{args.lang}.json"
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    print(f"Yazıldı: {out}")


if __name__ == "__main__":
    main()
