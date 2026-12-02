"""Saha çalışması analizi (makale hakem isteği 5; karar K54): katılımcıların indirdiği dosyaları birleştirir ve
iki kolu (öneri gösterildi / rastgele gizlendi) karşılaştırır.

Girdi: katılımcıların "Çalışma verisini indir" ile aldığı dosyalar (kafiai_saha_<kod>.json), bir klasörde.
Dosyalarda sohbet metni yoktur; olaylar sayaç şemasındaki sabit sözcükler, zaman, kol ve rastgele sohbet
numarasıdır (extension/src/core/study.ts).

Analiz birimi tetiklenen sohbettir: kolu atanmış (en az bir öneri tetiklenmiş) her sohbet bir satır.
Sohbet düzeyinde sonuçlar:
    anket            "Bu sohbette istediğini alamadığını hissediyor muydun?" cevabı (evet / kısmen / hayır)
    dongu_sonu       döngü nasıl bitti (loop_end: toparlandi / birakildi / yeni_sohbet)
    sohbet_sonucu    sohbet sonunda döngü sınıfı (conversation: dongu / normal)
    taze_baslat      karttan ya da şeritten yeni sohbete geçildi mi
    yeniden_tetik    ilk tetiklenmeden sonra aynı sohbette yeni bir öneri koşulu oluştu mu (döngü sürdü mü).
                     Tetiklenme, öneri gösterilmeden önce iki kolda aynı kuralla sayıldığı için karşılaştırılabilir.
                     (Gönderilen mesajın "benzer" sayılması kullanılmaz: kontrol kolunda tetikleyen mesajın kendisi
                     gönderilir, gösterme kolunda bekletilir; bu iki kolu eşitsiz sayardı.)
Kollar arası fark, %95 aralıkla (iki oranın farkı, Newcombe yöntemi). Katılımcılar arası kümelenme için
katılımcı başına özet de verilir; asıl test için katılımcıyı rastgele etki alan bir model önerilir.

Çalıştırma:
    python scripts/analyze_field_study.py klasor/            # klasördeki *.json dosyaları
Çıktı: outputs/saha_calismasi.json (yalnızca sayılar)
"""

import argparse
import json
import math
import sys
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FORMAT = "kafiai-saha-v1"


def wilson(k, n, z=1.96):
    if not n:
        return None
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return c - h, c + h


def newcombe(k1, n1, k2, n2):
    """İki bağımsız oranın farkı (p1 - p2) ve %95 aralığı (Newcombe, Wilson tabanlı)."""
    if not n1 or not n2:
        return None
    p1, p2 = k1 / n1, k2 / n2
    l1, u1 = wilson(k1, n1)
    l2, u2 = wilson(k2, n2)
    d = p1 - p2
    lo = d - math.sqrt((p1 - l1) ** 2 + (u2 - p2) ** 2)
    hi = d + math.sqrt((u1 - p1) ** 2 + (p2 - l2) ** 2)
    return {"fark": round(d, 4), "aralik_95": [round(lo, 4), round(hi, 4)]}


def load(folder):
    files = sorted(Path(folder).glob("*.json"))
    out = []
    for f in files:
        data = json.loads(f.read_text(encoding="utf-8"))
        if data.get("format") != FORMAT:
            print(f"Atlandı (biçim değil): {f.name}")
            continue
        out.append(data)
    return out


def conversations(participants):
    """Kolu atanmış her sohbet için bir kayıt."""
    rows = []
    for part in participants:
        by_conv = defaultdict(list)
        for e in part["olaylar"]:
            if e.get("s"):
                by_conv[e["s"]].append(e)
        for conv, events in by_conv.items():
            arms = {e["k"] for e in events if e.get("k")}
            if not arms:
                continue  # öneri tetiklenmemiş sohbet: çalışmanın birimi değil
            arm = sorted(arms)[0]
            triggers = [i for i, e in enumerate(events) if e["d"].startswith("tetiklendi") and e["o"] in ("strip", "card", "hint")]
            answers = [e.get("a") for e in events if e["o"] == "anket_cevap"]
            loop_end = [e["d"] for e in events if e["o"] == "loop_end"]
            conv_end = [e["d"] for e in events if e["o"] == "conversation"]
            rows.append({
                "katilimci": part["katilimci"],
                "kol": arm,
                "tetiklenen": Counter(e["o"] for e in events if e["d"].startswith("tetiklendi")),
                "anket": answers[0] if answers else None,
                "anket_gosterildi": any(e["o"] == "anket" and e["d"] == "gosterildi" for e in events),
                "dongu_sonu": loop_end[-1] if loop_end else None,
                "sohbet_sonucu": conv_end[-1] if conv_end else None,
                "taze_baslat": any((e["o"] == "card_action" and e["d"] == "taze_baslat") or (e["o"] == "strip_action" and e["d"] == "yeni_sohbet") for e in events),
                "yeniden_tetik": len(triggers) >= 2,
            })
    return rows


def share(rows, pred):
    k = sum(1 for r in rows if pred(r))
    return k, len(rows)


def summarize(rows):
    arms = {"goster": [r for r in rows if r["kol"] == "goster"], "gizle": [r for r in rows if r["kol"] == "gizle"]}
    result = {"sohbet": {k: len(v) for k, v in arms.items()}, "sonuclar": {}}
    outcomes = {
        "anket_evet_ya_da_kismen": (lambda r: r["anket"] is not None, lambda r: r["anket"] in ("evet", "kismen")),
        "anket_evet": (lambda r: r["anket"] is not None, lambda r: r["anket"] == "evet"),
        "dongu_birakildi": (lambda r: r["dongu_sonu"] is not None, lambda r: r["dongu_sonu"] == "birakildi"),
        "dongu_toparlandi": (lambda r: r["dongu_sonu"] is not None, lambda r: r["dongu_sonu"] == "toparlandi"),
        "sohbet_dongu": (lambda r: r["sohbet_sonucu"] is not None, lambda r: r["sohbet_sonucu"] == "dongu"),
        "taze_baslat": (lambda r: True, lambda r: r["taze_baslat"]),
        "yeniden_tetik": (lambda r: True, lambda r: r["yeniden_tetik"]),
    }
    for name, (eligible, positive) in outcomes.items():
        entry = {}
        counts = {}
        for arm, rs in arms.items():
            base = [r for r in rs if eligible(r)]
            k, n = share(base, positive)
            counts[arm] = (k, n)
            ci = wilson(k, n)
            entry[arm] = {"n": n, "evet": k, "oran": round(k / n, 4) if n else None,
                          "aralik_95": [round(ci[0], 4), round(ci[1], 4)] if ci else None}
        entry["fark_goster_eksi_gizle"] = newcombe(*counts["goster"], *counts["gizle"])
        result["sonuclar"][name] = entry
    result["anket_yanit_orani"] = {arm: round(sum(r["anket"] is not None for r in rs) / max(1, sum(r["anket_gosterildi"] for r in rs)), 4)
                                   for arm, rs in arms.items()}
    per = defaultdict(lambda: {"goster": 0, "gizle": 0})
    for r in rows:
        per[r["katilimci"]][r["kol"]] += 1
    result["katilimci_basina_sohbet"] = dict(per)
    result["not"] = ("Birim tetiklenen sohbet. Aynı katılımcının sohbetleri bağımsız değildir; aralıklar bunu hesaba "
                     "katmaz. Makaledeki asıl test için katılımcıyı rastgele etki alan lojistik model önerilir.")
    return result


def main():
    ap = argparse.ArgumentParser(description="Saha çalışması analizi")
    ap.add_argument("folder", type=Path)
    ap.add_argument("--out", type=Path, default=ROOT / "outputs" / "saha_calismasi.json")
    args = ap.parse_args()
    participants = load(args.folder)
    if not participants:
        sys.exit("Klasörde geçerli dosya yok.")
    rows = conversations(participants)
    result = {"katilimci": len(participants), **summarize(rows)}
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
