"""Kör etiket analizinin ölçüleri (uydurma etiketlerle; veri gerekmez)."""

import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("analyze_labels", ROOT / "scripts" / "analyze_labels.py")
al = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(al)


def test_kappa_perfect_and_chance():
    assert al.kappa([1, 0, 1, 0], [1, 0, 1, 0]) == {"n": 4, "ham_uyum": 1.0, "kappa": 1.0}
    k = al.kappa([1, 1, 0, 0], [1, 0, 1, 0])
    assert k["ham_uyum"] == 0.5 and k["kappa"] == 0.0


def test_wilson_and_weighted_recall():
    lo, hi = al.wilson(5, 10)
    assert lo < 0.5 < hi
    # WF=1 havuzu 50, WF=0 havuzu 950; P(h|1)=0.8, P(h|0)=0.04 -> yakalama 40 / (40 + 38)
    assert al.weighted_recall(0.8, 0.04, 50, 950) == round(40 / 78, 4)
    assert al.weighted_recall(None, 0.1, 1, 1) is None


def test_gold_strict_lenient_and_adjudicated():
    a = {"m1": "evet", "m2": "evet", "m3": "hayir"}
    b = {"m1": "evet", "m2": "emin_degilim", "m3": "hayir"}
    g = al.gold(a, b, {"m2": "evet"}, "memnuniyetsiz")
    assert g["kati"] == {"m1": 1, "m2": 0, "m3": 0}
    assert g["gevsek"] == {"m1": 1, "m2": 1, "m3": 0}
    assert g["uzlasma"] == {"m2": 1}


def test_analyze_en_uses_strata_correctly():
    key = [
        {"madde": "r1", "katmanlar": "rastgele", "wf_memnuniyetsiz": "0"},
        {"madde": "r2", "katmanlar": "rastgele", "wf_memnuniyetsiz": "1"},
        {"madde": "w1", "katmanlar": "wf_dsat", "wf_memnuniyetsiz": "1"},
        {"madde": "s1", "katmanlar": "serit", "wf_memnuniyetsiz": "0"},
        {"madde": "k1", "katmanlar": "kart|rastgele", "wf_memnuniyetsiz": "0"},
    ]
    golds = {"kati": {"r1": 0, "r2": 1, "w1": 1, "s1": 1, "k1": 0}}
    out = al.analyze_en(key, {"uygun_mesaj": 100, "wf_memnuniyetsiz_mesaj": 10}, golds)["kati"]
    assert out["taban_insan"]["n"] == 3  # r1, r2, k1
    assert out["wildfeedback"]["kesinlik_P_insan_evet_WF1"]["oran"] == 1.0  # r2, w1
    assert out["wildfeedback"]["P_insan_evet_WF0"]["n"] == 2  # r1, k1
    assert out["eklenti"]["serit"]["insan_etiketine_gore_isabet"]["oran"] == 1.0
    assert out["eklenti"]["serit"]["wildfeedback_etiketine_gore_isabet"]["oran"] == 0.0
