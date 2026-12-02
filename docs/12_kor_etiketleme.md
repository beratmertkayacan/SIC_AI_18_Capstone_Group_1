# Bölüm 12: Kör İnsan Etiketlemesi (Hakem İstekleri 3a ve 4)

**Proje:** Kâfi AI
**Amaç:** Yeniden oynatmadaki "memnuniyetsizlik" etiketleri WildFeedback'ten geliyor ve WildFeedback'in etiketleri bir dil modeliyle üretildi. Hakemlerin "etiketler modelden geliyor" eleştirisine cevap olarak aynı mesajları iki insan, modelin ve eklentinin kararını görmeden etiketler. Türkçe sohbetlerde aynı işlem, eklentinin tekrar ve memnuniyetsizlik sinyallerinin Türkçede de çalışıp çalışmadığını gösterir.
**Araçlar:** `scripts/make_label_packages.py` (paket), `scripts/analyze_labels.py` (analiz)

Bu bölüm [Bölüm 11'deki etiket rehberinin](11_etiket_rehberi.md) memnuniyetsizlik tanımını (§3.1) kullanır, ama yalnızca hakemlerin istediği tek soruyu (Türkçede iki soruyu) sorar. Rehberdeki dört boyutlu tam etiketleme bundan ayrı bir çalışmadır.

## 1. Ne etiketlenir?

Etiketleme birimi **bir kullanıcı mesajıdır.** Etiketleyici sohbeti o mesaja kadar görür: önceki kullanıcı mesajları ve asistan cevapları. Sonrasını görmez. Bu, eklentinin karar verdiği anla aynıdır.

| Soru | Seçenekler | Dil |
|---|---|---|
| **Memnuniyetsiz:** Kullanıcı bu mesajda, bir önceki asistan cevabından memnun olmadığını gösteriyor mu? | Evet / Hayır / Emin değilim | İngilizce ve Türkçe |
| **Tekrar:** Bu mesaj, kullanıcının daha önce istediği bir şeyi yeniden istemesi mi (aynı ya da farklı kelimelerle)? | Evet / Hayır / Emin değilim | Yalnızca Türkçe |

**Memnuniyetsiz = Evet** (rehber §3.1'deki "açık" ya da "örtük"):
* Kullanıcı önceki cevabın tamamının ya da bir parçasının yanlış, eksik ya da istenmeyen olduğunu söylüyor ("hâlâ hata veriyor", "bu değil", "that's not what I asked"). Kibarca söylemesi fark etmez.
* Kullanıcı yorum yapmadan aynı isteği yeniden istiyor ve önceki cevabın o isteği karşılamadığı görülüyor.

**Memnuniyetsiz = Hayır:**
* Yeni bir istek, sıradaki adım, yeni bir koşul ("bir de glutensiz olsun") ya da planlı bir seri ("şimdi aynısını B için yap").
* "Teşekkürler", "tamam", "devam" gibi geri bildirim taşımayan mesajlar.
* Değişiklik isteği tek başına ("ikinci örneği değiştir") memnuniyetsizlik değildir.

**Emin değilim:** İfade iki yöne de okunabiliyorsa. Kısaca nedenini not alanına yazın.

**Tekrar = Evet:** Kullanıcı daha önce istediği bir şeyi yeniden istiyor; kelimeler farklı olabilir ("ankaranın başkenti neresidir?" → "ankaranın başkenti hangi şehir"). Planlı seri ve yeni bir alt istek tekrar değildir.

## 2. Hangi mesajlar? (katmanlı örneklem)

Memnuniyetsizlik WildFeedback'te mesajların yalnızca %5'inde var; 300 tamamen rastgele mesajda bu yaklaşık 15 mesaj eder. Bu kadar azıyla güvenilir oran çıkmaz. Bu yüzden ekip katmanlı seçime karar verdi. Her katman kendi havuzundan bağımsız, basit rastgele seçilir. Bir mesaj iki katmana düşerse bir kez etiketlenir, analizde ikisinde de sayılır. Etiketleyiciler hangi katmandan geldiğini görmez; iki etiketleyici maddeleri farklı rastgele sırada görür.

**İngilizce** (WildFeedback replay örneklemi, 20.000 sohbet; tur modelinin eğitim verisiyle örtüşen 1.383 sohbet çıkarıldı, bkz. [Bölüm 5, K55](05_architecture_decisions.md))

| Katman | Sayı | Havuz |
|---|---|---|
| rastgele | 100 | Bütün uygun mesajlar (86.416 mesaj, 18.617 sohbet) |
| wf_dsat | 100 | WildFeedback'in "memnuniyetsiz" dediği mesajlar (havuz 5.101) |
| serit | 50 | Eklentinin gönderimden önce şerit çıkardığı mesajlar (havuz 2.278) |
| kart | 50 | Eklentinin kart gösterdiği cevaptan sonraki kullanıcı mesajı (havuz 3.281) |

İngilizce pakette 299 madde, 289 farklı sohbet var: bir mesaj hem wf_dsat hem serit katmanına düştü ve bir kez etiketlenir.

**Türkçe** (WildChat 4.8M'in on parçasındaki Türkçe sohbetler, şablonlar çıkarılmış; sohbet başına en çok bir mesaj)

| Katman | Sayı | Havuz |
|---|---|---|
| rastgele | 75 | Bütün uygun mesajlar (1.492 mesaj, 267 sohbet) |
| onarim | 50 | Güçlü onarım ifadesi olan mesajlar (memnuniyetsizlik sinyali; havuz 101 mesaj) |
| benzer | 31 | Tekrar dedektörünün benzer dediği mesajlar (tekrar sinyali; havuzdaki 31 sohbetin hepsi) |

Türkçe pakette 152 madde, 133 farklı sohbet var. Benzer mesaj havuzu küçük olduğu için hedef 50'ye ulaşılamadı; bu yüzden rastgele katman büyütüldü. Uygun mesaj: sohbetin ikinci ve sonraki kullanıcı mesajları (önünde bir asistan cevabı var).

## 3. Adım adım

1. **Paket:** `python scripts/make_label_packages.py`. Çıktılar:
   * `data/etiketleme/etiketleme_<dil>_A.html` ve `_B.html`: etiketleme aracı. Mesaj metinlerini içerir; depoya girmez. Etiketleyicilere özel olarak gönderilir.
   * `outputs/etiketleme_anahtar_<dil>.csv`: hangi madde hangi sohbetin hangi mesajı, hangi katmanda, WildFeedback ne demiş, eklenti ne yapmış. **Metin yok.** Etiketleyiciler bu dosyayı etiketleme bitene kadar açmaz.
   * `outputs/etiketleme_evren_<dil>.json`: havuz büyüklükleri (ağırlıklı oranlar için).
2. **Etiketleme:** A ve B kendi dosyasını tarayıcıda açar (internet gerekmez). Önce açıklama ekranı gelir. Her maddede sohbet o mesaja kadar görünür, etiketlenecek mesaj çerçevelidir. Kısayollar: `E` evet, `H` hayır, `B` emin değilim; Türkçede ikinci soru için `1`, `2`, `3`; `→` sonraki. Etiketler tarayıcıda kendiliğinden saklanır, kapatıp sonra devam edilebilir. Bitince **CSV indir** ile dosya alınır.
3. **Kurallar:** A ve B birbirini görmeden ve etiketleme bitene kadar konuşmadan çalışır. Etiketleyiciler kuralları yazanlardan olabilir; bu bir sınırdır ve raporda yazılır.
4. **Uyum:** `python scripts/analyze_labels.py --lang en --a etiketler_en-A.csv --b etiketler_en-B.csv`. Uyum, uzlaşmadan önce raporlanır.
5. **Uzlaşma (isteğe bağlı):** Anlaşmazlıklar konuşulur ve `madde,memnuniyetsiz[,tekrar]` sütunlu bir dosyaya yazılır; analiz `--uzlasma` ile yeniden çalıştırılır.

## 4. Analiz

`analyze_labels.py` şunları hesaplar (her oran %95 Wilson aralığıyla):

* **Uyum:** ham uyum ve Cohen kappa; üç sınıf, "emin değilim"i "hayır" sayan iki sınıf ve yalnızca emin olunan maddeler ayrı ayrı. Başlangıç hedefi rehberdeki gibi en az %80 ham uyum ve en az 0,60 kappa (§7.3).
* **Altın etiket:** uzlaşma dosyası varsa o. Yoksa iki tanım yan yana: katı (ikisi de evet) ve gevşek (en az biri evet).
* **İngilizce:**
  * İnsanlara göre taban oran (rastgele katman).
  * WildFeedback etiketinin insanlara göre kesinliği P(insan evet | WF evet) ve WF hayır dediğinde insanların evet deme oranı. Yakalama, havuz büyüklükleriyle ağırlıklandırılır: wf_dsat katmanı WF=1 mesajların, rastgele katmandaki WF=0 mesajlar da WF=0 mesajların basit rastgele örneklemidir.
  * Eklentinin şerit ve kartlarının insan etiketine göre isabeti; aynı maddelerde WildFeedback'e göre isabet yanında verilir. Böylece replay'deki isabetin modelin etiketleri yüzünden şişip şişmediği doğrudan görülür.
* **Türkçe:** taban oranlar; onarım sinyalinin "memnuniyetsiz" kesinliği, tekrar sinyalinin "tekrar" kesinliği ve ağırlıklı yakalamaları.

Kart katmanında etiketlenen mesaj, kartın gösterildiği cevaptan sonraki kullanıcı mesajıdır. Bu, replay'deki tanımın ("o tur ya da sonraki tur") katı yarısıdır; replay sonucuyla karşılaştırırken `outputs/replay_cards.csv` içindeki `memnuniyetsiz_sonraki_tur` sütunu kullanılır.

## 5. Sınırlar

* İki etiketleyici de ekipten. Bağımsız etiketleyici bulunursa aynı paket onlara da verilebilir.
* İngilizce sohbetler İngilizce okuyan ekip üyelerince etiketlenir.
* Türkçe havuz küçük (on parçadaki 267 sohbet). Sonuçlar "Türkçede çalışıyor mu?" sorusuna ilk kanıttır, genel doğruluk değildir.
* Kart katmanında etiketlenen yalnızca sonraki mesajdır; kartın gösterildiği turdaki mesaj ayrı etiketlenmez.
