"""Saha çalışması analizinin uydurma dosyalarla denenmesi (gerçek veri gerekmez)."""

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("analyze_field_study", ROOT / "scripts" / "analyze_field_study.py")
fs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fs)

T = "2026-12-10T09:00:00.000Z"


def ev(s, k, o, d, **kw):
    return {"t": T, "s": s, "k": k, "o": o, "d": d, **kw}


def participant(code, convs):
    events = [ev("", "", "calisma", "basladi")]
    for s, arm, answer, loop_end, again in convs:
        events += [ev(s, "", "send", "farkli"), ev(s, arm, "kol", arm), ev(s, arm, "strip", "tetiklendi"),
                   ev(s, arm, "strip", "gosterildi" if arm == "goster" else "gizlendi_rastgele")]
        if again:
            events += [ev(s, arm, "send", "benzer"), ev(s, arm, "card", "tetiklendi_ozur")]
        if answer:
            events += [ev(s, arm, "anket", "gosterildi"), ev(s, arm, "anket_cevap", "istedigini_alamadi", a=answer)]
        if loop_end:
            events.append(ev(s, arm, "loop_end", loop_end))
    events.append(ev("cccccccc", "", "send", "farkli"))  # tetiklenmemiş sohbet: birim değil
    return {"format": fs.FORMAT, "katilimci": code, "olaylar": events}


def test_conversation_rows_and_arm_comparison(tmp_path):
    a = participant("KAFI-01", [("aaaaaaaa", "goster", "hayir", "toparlandi", False), ("bbbbbbbb", "gizle", "evet", "birakildi", True)])
    b = participant("KAFI-02", [("dddddddd", "goster", "kismen", None, False), ("eeeeeeee", "gizle", None, "birakildi", True)])
    for p in (a, b):
        (tmp_path / f"{p['katilimci']}.json").write_text(json.dumps(p), encoding="utf-8")
    (tmp_path / "baska.json").write_text(json.dumps({"format": "x"}), encoding="utf-8")
    rows = fs.conversations(fs.load(tmp_path))
    assert len(rows) == 4
    out = fs.summarize(rows)
    assert out["sohbet"] == {"goster": 2, "gizle": 2}
    assert out["sonuclar"]["yeniden_tetik"]["goster"]["evet"] == 0
    assert out["sonuclar"]["yeniden_tetik"]["gizle"]["evet"] == 2
    assert out["sonuclar"]["anket_evet"]["gizle"] == {"n": 1, "evet": 1, "oran": 1.0, "aralik_95": out["sonuclar"]["anket_evet"]["gizle"]["aralik_95"]}
    diff = out["sonuclar"]["yeniden_tetik"]["fark_goster_eksi_gizle"]
    assert diff["fark"] == -1.0 and diff["aralik_95"][0] < diff["aralik_95"][1]
