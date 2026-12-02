"""Kör insan etiketlemesi için paketler: İngilizce (WildFeedback replay örneklemi) ve Türkçe (WildChat 4.8M).

Makale hakem istekleri 3a ve 4. İki kişi (A ve B) aynı mesajları birbirini ve modelin kararını
GÖRMEDEN etiketler. Etiketleme birimi bir kullanıcı mesajıdır; etiketleyici o mesaja kadar olan
sohbeti (önceki kullanıcı mesajları ve asistan cevapları) görür, sonrasını görmez. Bu, eklentinin
karar anıyla aynıdır. Tanımlar docs/12_kor_etiketleme.md'de, rehberin §3.1'iyle uyumlu.

Sorular:
    memnuniyetsiz   Kullanıcı bu mesajda bir önceki asistan cevabından memnun olmadığını gösteriyor mu?
                    (evet / hayır / emin değilim) — İngilizce ve Türkçe
    tekrar          Bu mesaj, kullanıcının daha önce istediği bir şeyi yeniden istemesi mi?
                    (evet / hayır / emin değilim) — yalnızca Türkçe (tekrar sinyali için)

Katmanlı örneklem (memnuniyetsizlik nadir olduğu için; her katman kendi havuzundan bağımsız, basit
rastgele seçilir; bir mesaj birden fazla katmana düşerse bir kez etiketlenir, analizde her katmanda sayılır):
    İngilizce (replay örneklemi, eğitimle örtüşen sohbetler çıkarılmış; scripts/check_overlap.py)
        rastgele     100  bütün uygun mesajlar arasından
        wf_dsat      100  WildFeedback'in "memnuniyetsiz" dediği mesajlar
        serit         50  eklentinin ("yeni" politika) gönderimden önce şerit çıkardığı mesajlar
        kart          50  eklentinin kart gösterdiği cevaptan sonraki kullanıcı mesajı
    Türkçe (WildChat 4.8M'in on parçasındaki Türkçe sohbetler, şablonlar çıkarılmış; sohbet başına en çok bir mesaj)
        rastgele      75  bütün uygun mesajlar
        onarim        50  güçlü onarım ifadesi olan mesajlar (memnuniyetsizlik sinyali)
        benzer        50  tekrar dedektörünün benzer dediği mesajlar (tekrar sinyali; havuzda daha az
                          sohbet varsa hepsi alınır)
Uygun mesaj: sohbetin ikinci ve sonraki kullanıcı mesajları (önünde bir asistan cevabı var), boş değil.

Çıktılar:
    data/etiketleme/etiketleme_<dil>_A.html, _B.html   etiketleme aracı; mesaj metinlerini içerir, depoya
                                                       girmez (data/etiketleme .gitignore'da). Tarayıcıda
                                                       açılır, internet gerektirmez, sonunda CSV indirir.
    outputs/etiketleme_anahtar_<dil>.csv               hangi mesaj, hangi katman, WildFeedback etiketi ve
                                                       eklentinin kararları; METİN YOK. Etiketleyiciler
                                                       bu dosyayı etiketleme bitene kadar açmaz.
Analiz: scripts/analyze_labels.py

Çalıştırma:
    python scripts/make_label_packages.py            # iki dil
    python scripts/make_label_packages.py --lang en
"""

import argparse
import csv
import hashlib
import html
import json
import random
import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "scripts"))

from kafiai import config  # noqa: E402
from kafiai.data import PROCESSED, SOURCES, clean_conversations, load_source  # noqa: E402
from kafiai.text import has_strong_repair  # noqa: E402

from evaluate_replay import detector_flags, load_model, load_reasons, predictions_for, replay  # noqa: E402

PACK_DIR = ROOT / "data" / "etiketleme"
KEY_DIR = ROOT / "outputs"
LABEL_SEED = 20261202
REPLAY_SIZE = 20000
CONTEXT_CHARS = 2000  # bağlamdaki her mesaj en çok bu kadar karakter gösterilir
EN_STRATA = {"rastgele": 100, "wf_dsat": 100, "serit": 50, "kart": 50}
# Türkçe havuz küçük: on parçadaki Türkçe sohbetlerde (şablonlar çıkınca) benzer mesaj yalnızca ~30 sohbette
# var. Toplam ~150 sohbete ulaşmak için rastgele katman büyütüldü; katmanlar yine ayrı raporlanır.
TR_STRATA = {"rastgele": 75, "onarim": 50, "benzer": 50}
KEY_COLUMNS = ["madde", "dil", "katmanlar", "kaynak", "sohbet_id", "tur", "sohbet_tur_sayisi",
               "wf_memnuniyetsiz", "kafi_serit", "kafi_kart_onceki_cevapta", "kafi_kart_turu",
               "kafi_guclu_onarim", "kafi_benzer"]


# ---------------------------------------------------------------------------
# Mesaj tablosu: her uygun kullanıcı mesajı için eklentinin kararları
# ---------------------------------------------------------------------------

def message_table(df, id_col, source):
    """Her uygun mesaj için bir satır: kimlik, tur, WildFeedback etiketi (varsa) ve eklentinin kararları."""
    model, reasons = load_model(), load_reasons()
    rows = []
    for rec in df.itertuples(index=False):
        msgs = [str(m or "") for m in rec.user_msgs]
        answers = [str(a or "") for a in rec.assistant_msgs]
        if len(msgs) < 2:
            continue
        ds = {int(x) for x in getattr(rec, "dsat_turns", [])} if hasattr(rec, "dsat_turns") else None
        turns = replay(msgs, answers, model, reasons, "sonra", predictions_for(msgs, model, reasons))
        flags = detector_flags(msgs, use_variation=True)
        for t in range(1, len(msgs)):
            if not msgs[t].strip():
                continue
            prev_card = turns[t - 1]["card"]
            rows.append({
                "kaynak": source, "sohbet_id": str(getattr(rec, id_col)), "tur": t + 1, "sohbet_tur_sayisi": len(msgs),
                "wf_memnuniyetsiz": "" if ds is None else int(t in ds),
                "kafi_serit": int(bool(turns[t]["strip"] or turns[t].get("short_strip") or turns[t].get("short_repeat_strip"))),
                "kafi_kart_onceki_cevapta": int(bool(prev_card)), "kafi_kart_turu": prev_card or "",
                "kafi_guclu_onarim": int(has_strong_repair(msgs[t])), "kafi_benzer": int(bool(flags[t][0])),
            })
    return pd.DataFrame(rows)


def english_population():
    """evaluate_replay.py ile aynı 20.000 sohbet; eğitimle örtüşenler çıkarılır (check_overlap.py)."""
    df = pd.read_parquet(SOURCES["wildfeedback"])
    df = df[df.n_user_msgs >= 2]
    df = df.sample(REPLAY_SIZE, random_state=config.SEED) if len(df) > REPLAY_SIZE else df
    ids_file = ROOT / "outputs" / "overlap_wildfeedback_ids.txt"
    if ids_file.exists():
        drop = {int(x) for x in ids_file.read_text(encoding="utf-8").split()}
        df = df[~df.conv_id.isin(drop)]
    else:
        print("UYARI: outputs/overlap_wildfeedback_ids.txt yok; önce scripts/check_overlap.py çalıştırılmalı.")
    return df


def turkish_population():
    df = load_source("48m_turkish")
    reference = load_source("48m_sample") if SOURCES["48m_sample"].exists() else None
    df, _ = clean_conversations(df, template_reference=reference)
    return df


# ---------------------------------------------------------------------------
# Örneklem
# ---------------------------------------------------------------------------

def draw(table, pools, sizes, seed, one_per_conversation=False):
    """Her katman kendi havuzundan bağımsız basit rastgele örneklem. Döner: seçilen satırlar ve katman listeleri."""
    rng = random.Random(seed)
    chosen = {}
    for name, size in sizes.items():
        idx = list(table.index[pools[name]])
        if one_per_conversation:
            # Sohbet başına bir mesaj: önce sohbet seçilir, sonra o sohbette havuza giren mesajlardan biri.
            by_conv = {}
            for i in idx:
                by_conv.setdefault(table.at[i, "sohbet_id"], []).append(i)
            convs = sorted(by_conv)
            picked_convs = rng.sample(convs, min(size, len(convs)))
            picked = [rng.choice(sorted(by_conv[c])) for c in picked_convs]
        else:
            picked = rng.sample(sorted(idx), min(size, len(idx)))
        if len(picked) < size:
            print(f"  UYARI: '{name}' katmanında yalnızca {len(picked)} uygun mesaj var (hedef {size}).")
        for i in picked:
            chosen.setdefault(i, []).append(name)
    return chosen


def item_code(lang, sohbet_id, tur):
    return lang.upper() + "-" + hashlib.sha1(f"{lang}|{sohbet_id}|{tur}".encode()).hexdigest()[:8]


# ---------------------------------------------------------------------------
# Etiketleme aracı (tek HTML dosyası)
# ---------------------------------------------------------------------------

QUESTIONS = {
    "memnuniyetsiz": "Kullanıcı bu mesajda, bir önceki asistan cevabından memnun olmadığını gösteriyor mu?",
    "tekrar": "Bu mesaj, kullanıcının daha önce istediği bir şeyi yeniden istemesi mi (aynı ya da farklı kelimelerle)?",
}


def build_html(lang, annotator, items, questions):
    payload = json.dumps({"paket": f"{lang}-{annotator}", "etiketleyici": annotator, "dil": lang,
                          "sorular": [{"ad": q, "metin": QUESTIONS[q]} for q in questions], "maddeler": items},
                         ensure_ascii=False).replace("</", "<\\/")
    title = f"Kâfi AI kör etiketleme ({'İngilizce' if lang == 'en' else 'Türkçe'}, {annotator})"
    return TEMPLATE.replace("__TITLE__", html.escape(title)).replace("__DATA__", payload)


TEMPLATE = r"""<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
:root{--bg:#f7f1e8;--card:#fffaf3;--ink:#2b2118;--muted:#7a6a58;--line:#e3d6c4;--accent:#5a3e22;--user:#efe3d1;--asst:#ffffff;--hl:#c9a875}
@media (prefers-color-scheme: dark){:root{--bg:#1f1812;--card:#2a211a;--ink:#f3ebe0;--muted:#b9a68f;--line:#45372a;--accent:#d8b88a;--user:#3a2d21;--asst:#2f261e;--hl:#c9a875}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;z-index:2}
header b{font-size:15px}.bar{flex:1;min-width:120px;height:8px;background:var(--line);border-radius:4px;overflow:hidden}.bar i{display:block;height:100%;background:var(--accent)}
main{max-width:860px;margin:0 auto;padding:16px}
.msg{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin:8px 0;white-space:pre-wrap;word-wrap:break-word}
.msg small{display:block;color:var(--muted);font-size:12px;margin-bottom:4px;white-space:normal}
.u{background:var(--user)}.a{background:var(--asst)}.target{outline:3px solid var(--hl);outline-offset:2px}
.panel{position:sticky;bottom:0;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-top:16px;box-shadow:0 -4px 16px rgba(0,0,0,.08)}
.q{margin:6px 0 10px}.q p{margin:0 0 6px;font-weight:600}.opts{display:flex;gap:8px;flex-wrap:wrap}
button{font:inherit;border:1px solid var(--line);background:var(--asst);color:var(--ink);border-radius:8px;padding:7px 14px;cursor:pointer}
button.on{background:var(--accent);color:var(--bg);border-color:var(--accent)}button:disabled{opacity:.45;cursor:default}
.nav{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px}.nav .sp{flex:1}
textarea{width:100%;font:inherit;border:1px solid var(--line);border-radius:8px;padding:6px;background:var(--asst);color:var(--ink)}
.intro{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
.muted{color:var(--muted)}kbd{border:1px solid var(--line);border-radius:4px;padding:0 4px;font-size:12px}
</style></head><body>
<header><b id="h"></b><div class="bar"><i id="pb"></i></div><span id="cnt" class="muted"></span><button id="exp">CSV indir</button></header>
<main id="m"></main>
<script id="data" type="application/json">__DATA__</script>
<script>
const D = JSON.parse(document.getElementById('data').textContent);
const KEY = 'kafi-etiket-' + D.paket;
let S = {i: 0, started: false, labels: {}};
try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); if (s) S = s; } catch (e) {}
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} };
const done = () => D.maddeler.filter(m => D.sorular.every(q => (S.labels[m.madde] || {})[q.ad])).length;
const esc = t => t.replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
document.getElementById('h').textContent = 'Kör etiketleme · ' + (D.dil === 'en' ? 'İngilizce' : 'Türkçe') + ' · ' + D.etiketleyici;
function intro() {
  document.getElementById('m').innerHTML = `<div class="intro"><h2>Başlamadan önce</h2>
  <p>Bu dosyada ${D.maddeler.length} madde var. Her maddede bir sohbetin <b>bir kullanıcı mesajına kadar</b> olan kısmını göreceksin. Son mesaj çerçeveli. Sohbetin devamını görmeyeceksin; eklentinin ne karar verdiğini de görmeyeceksin.</p>
  <ul><li><b>Memnuniyetsiz:</b> Kullanıcı bu mesajda bir önceki asistan cevabının yanlış, eksik ya da istenmeyen olduğunu söylüyor ya da gösteriyor mu? Kibarca söylemesi fark etmez. Yeni bir istek, yeni bir koşul ya da "teşekkürler" tek başına memnuniyetsizlik değildir.</li>
  ${D.sorular.some(q => q.ad === 'tekrar') ? '<li><b>Tekrar:</b> Kullanıcı daha önce istediği bir şeyi yeniden mi istiyor (aynı ya da farklı kelimelerle)? Planlı bir seri ("şimdi B için de yap") tekrar değildir.</li>' : ''}
  <li>Karar veremiyorsan <b>Emin değilim</b> seç ve istersen nota kısaca nedenini yaz.</li></ul>
  <p class="muted">Kısayollar: <kbd>E</kbd> evet, <kbd>H</kbd> hayır, <kbd>B</kbd> emin değilim (ilk soru); ${D.sorular.length > 1 ? '<kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> ikinci soru; ' : ''}<kbd>→</kbd> sonraki, <kbd>←</kbd> önceki. Etiketlerin bu tarayıcıda kendiliğinden kaydedilir; bitince üstteki <b>CSV indir</b> düğmesiyle dosyayı al ve gönder. Diğer etiketleyiciyle konuşma.</p>
  <button id="go" class="on">${S.started ? 'Kaldığın yerden devam et' : 'Başla'}</button></div>`;
  document.getElementById('go').onclick = () => { S.started = true; save(); show(); };
}
function show() {
  const m = D.maddeler[S.i], L = S.labels[m.madde] || {};
  let h = `<p class="muted">Madde ${S.i + 1} / ${D.maddeler.length} · <code>${m.madde}</code></p>`;
  m.baglam.forEach((x, k) => {
    const last = k === m.baglam.length - 1;
    h += `<div class="msg ${x.rol === 'kullanici' ? 'u' : 'a'}${last ? ' target' : ''}"><small>${x.rol === 'kullanici' ? 'Kullanıcı' : 'Asistan'}${last ? ' · etiketlenecek mesaj' : ''}${x.kisaltildi ? ' · kısaltıldı' : ''}</small>${esc(x.metin)}</div>`;
  });
  h += '<div class="panel">';
  D.sorular.forEach((q, qi) => {
    h += `<div class="q"><p>${q.metin}</p><div class="opts">` + [['evet', 'Evet'], ['hayir', 'Hayır'], ['emin_degilim', 'Emin değilim']].map(([v, t]) =>
      `<button data-q="${q.ad}" data-v="${v}" class="${L[q.ad] === v ? 'on' : ''}">${t}</button>`).join('') + '</div></div>';
  });
  h += `<textarea id="note" rows="1" placeholder="Not (isteğe bağlı)">${esc(L.not || '')}</textarea>
  <div class="nav"><button id="prev" ${S.i === 0 ? 'disabled' : ''}>← Önceki</button><span class="sp"></span>
  <button id="next" class="on">${S.i === D.maddeler.length - 1 ? 'Bitir' : 'Sonraki →'}</button></div></div>`;
  document.getElementById('m').innerHTML = h;
  document.querySelectorAll('[data-q]').forEach(b => b.onclick = () => set(b.dataset.q, b.dataset.v));
  document.getElementById('note').oninput = e => { (S.labels[m.madde] = S.labels[m.madde] || {}).not = e.target.value; save(); };
  document.getElementById('prev').onclick = () => go(-1);
  document.getElementById('next').onclick = () => go(1);
  const t = document.querySelector('.target'); if (t) t.scrollIntoView({block: 'center'});
  progress();
}
function set(q, v) { const m = D.maddeler[S.i]; (S.labels[m.madde] = S.labels[m.madde] || {})[q] = v; S.labels[m.madde].zaman = new Date().toISOString(); save(); show(); }
function go(d) {
  const m = D.maddeler[S.i];
  if (d > 0 && !D.sorular.every(q => (S.labels[m.madde] || {})[q.ad])) { alert('Önce bu maddedeki soruları yanıtla.'); return; }
  if (d > 0 && S.i === D.maddeler.length - 1) { finish(); return; }
  S.i = Math.max(0, Math.min(D.maddeler.length - 1, S.i + d)); save(); show(); window.scrollTo(0, 0);
}
function finish() {
  document.getElementById('m').innerHTML = `<div class="intro"><h2>Teşekkürler</h2><p>${done()} / ${D.maddeler.length} madde etiketlendi. Şimdi <b>CSV indir</b> düğmesiyle dosyayı indir ve gönder. Dosyayı açıp değiştirme.</p><button id="back">Maddelere dön</button></div>`;
  document.getElementById('back').onclick = show; progress();
}
function progress() { const n = done(); document.getElementById('pb').style.width = (100 * n / D.maddeler.length) + '%'; document.getElementById('cnt').textContent = n + ' / ' + D.maddeler.length; }
function csvCell(v) { v = v == null ? '' : String(v); return /[",\n;]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }
document.getElementById('exp').onclick = () => {
  const cols = ['madde', 'etiketleyici', ...D.sorular.map(q => q.ad), 'not', 'zaman'];
  const rows = D.maddeler.map(m => { const L = S.labels[m.madde] || {}; return [m.madde, D.etiketleyici, ...D.sorular.map(q => L[q.ad] || ''), L.not || '', L.zaman || '']; });
  const text = '﻿' + [cols, ...rows].map(r => r.map(csvCell).join(',')).join('\n') + '\n';
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], {type: 'text/csv;charset=utf-8'}));
  a.download = 'etiketler_' + D.paket + '.csv'; document.body.append(a); a.click(); a.remove();
};
document.addEventListener('keydown', e => {
  if (!S.started || e.target.tagName === 'TEXTAREA' || !document.querySelector('.panel')) return;
  const k = e.key.toLowerCase(), q0 = D.sorular[0].ad, q1 = D.sorular[1] && D.sorular[1].ad;
  if (k === 'e') set(q0, 'evet'); else if (k === 'h') set(q0, 'hayir'); else if (k === 'b') set(q0, 'emin_degilim');
  else if (q1 && k === '1') set(q1, 'evet'); else if (q1 && k === '2') set(q1, 'hayir'); else if (q1 && k === '3') set(q1, 'emin_degilim');
  else if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1);
});
progress(); S.started ? show() : intro();
</script></body></html>
"""


# ---------------------------------------------------------------------------
# Paket
# ---------------------------------------------------------------------------

def context(msgs, answers, t):
    out = []
    for k in range(t + 1):
        for rol, text in (("kullanici", msgs[k]), ("asistan", answers[k] if k < t and k < len(answers) else None)):
            if text is None:
                continue
            text = str(text)
            out.append({"rol": rol, "metin": text[:CONTEXT_CHARS], "kisaltildi": len(text) > CONTEXT_CHARS})
    return out


def make(lang):
    if lang == "en":
        df = english_population()
        table = message_table(df, "conv_id", "WildFeedback")
        pools = {"rastgele": pd.Series(True, index=table.index), "wf_dsat": table.wf_memnuniyetsiz == 1,
                 "serit": table.kafi_serit == 1, "kart": table.kafi_kart_onceki_cevapta == 1}
        sizes, questions, one_per = EN_STRATA, ["memnuniyetsiz"], False
        convs = {str(r.conv_id): r for r in df.itertuples(index=False)}
    else:
        df = turkish_population()
        table = message_table(df, "conversation_hash", "WildChat 4.8M (Türkçe)")
        pools = {"rastgele": pd.Series(True, index=table.index), "onarim": table.kafi_guclu_onarim == 1,
                 "benzer": table.kafi_benzer == 1}
        sizes, questions, one_per = TR_STRATA, ["memnuniyetsiz", "tekrar"], True
        convs = {str(r.conversation_hash): r for r in df.itertuples(index=False)}
    print(f"[{lang}] {len(df):,} sohbet, {len(table):,} uygun mesaj; havuzlar: "
          + ", ".join(f"{k} {int(v.sum()):,}" for k, v in pools.items()))
    chosen = draw(table, pools, sizes, LABEL_SEED + (0 if lang == "en" else 1), one_per_conversation=one_per)

    items, keys = [], []
    for i, strata in chosen.items():
        row = table.loc[i]
        rec = convs[row.sohbet_id]
        msgs, answers = [str(m or "") for m in rec.user_msgs], [str(a or "") for a in rec.assistant_msgs]
        code = item_code(lang, row.sohbet_id, int(row.tur))
        items.append({"madde": code, "baglam": context(msgs, answers, int(row.tur) - 1)})
        keys.append({"madde": code, "dil": lang, "katmanlar": "|".join(strata), **{c: row[c] for c in KEY_COLUMNS if c in row.index}})

    PACK_DIR.mkdir(parents=True, exist_ok=True)
    for annotator, offset in (("A", 11), ("B", 29)):
        order = items[:]
        random.Random(LABEL_SEED + offset + (0 if lang == "en" else 1)).shuffle(order)
        (PACK_DIR / f"etiketleme_{lang}_{annotator}.html").write_text(build_html(lang, annotator, order, questions), encoding="utf-8")
    keys.sort(key=lambda k: k["madde"])
    key_file = KEY_DIR / f"etiketleme_anahtar_{lang}.csv"
    with key_file.open("w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=KEY_COLUMNS, lineterminator="\n")
        w.writeheader()
        w.writerows(keys)
    population = {
        "uygun_mesaj": int(len(table)), "sohbet": int(len(df)),
        "havuzlar": {k: int(v.sum()) for k, v in pools.items()},
        "wf_memnuniyetsiz_mesaj": int((table.wf_memnuniyetsiz == 1).sum()) if lang == "en" else None,
        "secilen_madde": len(items),
        "katman_buyuklukleri": {k: sum(1 for s in chosen.values() if k in s) for k in sizes},
    }
    (KEY_DIR / f"etiketleme_evren_{lang}.json").write_text(json.dumps(population, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"[{lang}] {len(items)} madde. Yazıldı: data/etiketleme/etiketleme_{lang}_A.html, _B.html; "
          f"{key_file.relative_to(ROOT)}; outputs/etiketleme_evren_{lang}.json")


def main():
    ap = argparse.ArgumentParser(description="Kör etiketleme paketleri")
    ap.add_argument("--lang", choices=["en", "tr"], action="append")
    args = ap.parse_args()
    for lang in args.lang or ["en", "tr"]:
        make(lang)


if __name__ == "__main__":
    main()
