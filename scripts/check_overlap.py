"""Veri örtüşmesi denetimi: tur modelinin eğitim sohbetleri, replay örneklemindeki WildFeedback sohbetlerinde var mı?

Tur modeli (scripts/train_turn_model.py) WildChat 4.8M'in on parçasındaki en az 4 turlu sohbetlerle
eğitildi. Yeniden oynatma (scripts/evaluate_replay.py) ise WildFeedback'ten 20.000 sohbetlik örneklemde
yapılıyor. WildFeedback, WildChat 1M sohbetlerinden üretildi; WildChat 4.8M de 1M'in dönemini
kapsıyor. Aynı sohbet iki tarafta da varsa replay sonucu iyimser olabilir.

WildFeedback'te sohbet kimliği (conversation_hash) ya da kullanıcı kimliği yok (bkz.
scripts/fetch_wildfeedback.py). Bu yüzden eşleme sohbetin metnine dayanır; metnin kendisi hiçbir
çıktıya yazılmaz. Üç anahtar, en sıkıdan en gevşeğe:

    tam        bütün kullanıcı mesajları (küçük harf, boşluklar sadeleştirilmiş, mesaj başına ilk
               1.000 karakter); aynı sohbetin birebir kopyası
    ilk_iki    ilk iki kullanıcı mesajı; ekibin eğitimde dış testten çıkarmak için kullandığı anahtar
               (build_turn_dataset.py text_key) ile aynı tanım, ayrıca boşluklar sadeleştirilir
    ilk_mesaj  yalnızca ilk kullanıcı mesajı (en gevşek; aynı şablonla başlayan farklı sohbetleri
               de yakalar, üst sınır olarak raporlanır)

Karşılaştırılan WildChat kümeleri:
    egitim       tur modelinin eğitim bölümü (train_turn_model.py ile aynı bölme: Türkçe kullanıcılar
                 çıkarılır, kullanıcı bazlı %80)
    tur_tablosu  eğitim ve test bölümü birlikte (turns_48m)
    on_parca     indirilen on parçadaki bütün çok turlu sohbetler ve 150.000 sohbetlik örneklem

Girdi (önce üretilir, repoya eklenmez):
    data/processed/turns_48m.parquet, turns_48m_turkish.parquet   (scripts/build_turn_dataset.py)
    data/processed/wildchat48_multiturn.parquet, wildchat48_sample.parquet (scripts/fetch_wildchat48.py)
    data/processed/wildfeedback_conversations.parquet               (scripts/fetch_wildfeedback.py)
Çıktı (yalnızca sayılar ve WildFeedback sohbet numaraları; metin yok):
    outputs/overlap_check.json
    outputs/overlap_wildfeedback_ids.txt   replay örnekleminde eğitimle örtüşen sohbetlerin sohbet_id'si
                                           (evaluate_replay.py --exclude ile kullanılır)
    outputs/overlap_wildfeedback_ids_siki.txt  en katı liste: on parçadaki herhangi bir sohbetle üç
                                           anahtardan herhangi biri eşleşen replay sohbetleri

Çalıştırma:
    python scripts/check_overlap.py
"""

import json
import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from kafiai import config  # noqa: E402
from kafiai.data import PROCESSED  # noqa: E402
from kafiai.split import user_split  # noqa: E402

OUT = ROOT / "outputs" / "overlap_check.json"
IDS_OUT = ROOT / "outputs" / "overlap_wildfeedback_ids.txt"
STRICT_OUT = ROOT / "outputs" / "overlap_wildfeedback_ids_siki.txt"
MSG_CHARS = 1000
REPLAY_SIZE = 20000  # evaluate_replay.py varsayılanı


def _norm(text):
    return " ".join(str(text or "").split()).lower()[:MSG_CHARS]


def keys(msgs):
    """(tam, ilk_iki, ilk_mesaj) anahtarları; boş mesaj listesinde boş metinler."""
    msgs = [_norm(m) for m in list(msgs)]
    return "\x1f".join(msgs), " ".join(msgs[:2]).strip(), msgs[0] if msgs else ""


def key_sets(user_msgs):
    full, two, one = set(), set(), set()
    for msgs in user_msgs:
        f, t, o = keys(msgs)
        if f:
            full.add(f)
        if t:
            two.add(t)
        if o:
            one.add(o)
    return {"tam": full, "ilk_iki": two, "ilk_mesaj": one}


def replay_sample():
    """evaluate_replay.py ile aynı örneklem (en az iki kullanıcı mesajı, aynı tohum)."""
    df = pd.read_parquet(PROCESSED / "wildfeedback_conversations.parquet", columns=["conv_id", "user_msgs", "n_user_msgs"])
    df = df[df.n_user_msgs >= 2]
    return df.sample(REPLAY_SIZE, random_state=config.SEED) if len(df) > REPLAY_SIZE else df


def training_conversations():
    """train_turn_model.py ile aynı eğitim bölümündeki sohbet kimlikleri ve tur tablosundaki bütün sohbetler."""
    table = pd.read_parquet(PROCESSED / "turns_48m.parquet", columns=["conversation_hash", "hashed_ip"])
    turkish = pd.read_parquet(PROCESSED / "turns_48m_turkish.parquet", columns=["hashed_ip"])
    table = table[~table["hashed_ip"].isin(set(turkish["hashed_ip"]))].reset_index(drop=True)
    train_idx, _ = user_split(table, test_size=config.TEST_SIZE)
    return set(table.loc[train_idx, "conversation_hash"]), set(table["conversation_hash"])


def main():
    wf = replay_sample()
    train_hashes, table_hashes = training_conversations()
    multi = pd.read_parquet(PROCESSED / "wildchat48_multiturn.parquet", columns=["conversation_hash", "user_msgs"])
    sample = pd.read_parquet(PROCESSED / "wildchat48_sample.parquet", columns=["conversation_hash", "user_msgs"])
    pools = {
        "egitim": key_sets(multi[multi.conversation_hash.isin(train_hashes)].user_msgs),
        "tur_tablosu": key_sets(multi[multi.conversation_hash.isin(table_hashes)].user_msgs),
        "on_parca": key_sets(pd.concat([multi.user_msgs, sample.user_msgs], ignore_index=True)),
    }
    wf_keys = [keys(m) for m in wf.user_msgs]
    result = {
        "aciklama": "Replay örneklemindeki (WildFeedback, 20.000 sohbet) sohbetlerin tur modelinin eğitim "
                    "verisinde (WildChat 4.8M) geçip geçmediği. WildFeedback'te sohbet kimliği olmadığı için "
                    "eşleme metin anahtarıyla yapıldı; çıktıda metin yok.",
        "replay_sohbet": int(len(wf)),
        "egitim_sohbet": len(train_hashes),
        "tur_tablosu_sohbet": len(table_hashes),
        "on_parca_sohbet": int(multi.conversation_hash.nunique() + sample.conversation_hash.nunique()),
        "ortusme": {},
    }
    overlap_ids, strict_ids = set(), set()
    for pool_name, pool in pools.items():
        result["ortusme"][pool_name] = {}
        for i, key_name in enumerate(("tam", "ilk_iki", "ilk_mesaj")):
            hit = [cid for cid, k in zip(wf.conv_id, wf_keys) if k[i] and k[i] in pool[key_name]]
            result["ortusme"][pool_name][key_name] = {"sohbet": len(hit), "yuzde": round(100 * len(hit) / len(wf), 3)}
            # Replay'den çıkarılacaklar: eğitimle tam ya da ilk iki mesaj eşleşmesi (ekibin kullandığı anahtar ve daha sıkısı)
            if pool_name == "egitim" and key_name in ("tam", "ilk_iki"):
                overlap_ids.update(int(c) for c in hit)
            strict_ids.update(int(c) for c in hit)
    result["cikarilacak_sohbet"] = len(overlap_ids)
    result["cikarma_kurali"] = "eğitim bölümüyle 'tam' ya da 'ilk_iki' anahtarı eşleşen replay sohbetleri"
    result["siki_cikarilacak_sohbet"] = len(strict_ids)
    result["siki_cikarma_kurali"] = "on parçadaki herhangi bir sohbetle üç anahtardan herhangi biri eşleşen replay sohbetleri"
    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    IDS_OUT.write_text("".join(f"{c}\n" for c in sorted(overlap_ids)), encoding="utf-8")
    STRICT_OUT.write_text("".join(f"{c}\n" for c in sorted(strict_ids)), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    print(f"Yazıldı: {OUT.relative_to(ROOT)}, {IDS_OUT.relative_to(ROOT)}, {STRICT_OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
