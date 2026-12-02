import { platformFor } from "../adapters/registry";
import { BLANK_AFTER_SEND_MS, BLANK_TICKS, experimentOn, NAV_POLL_MS, POLL_MS } from "../config";
import { ConstraintProbe } from "../core/constraint-probe";
import { ConstraintNote } from "../ui/constraint-note";
import { chromeStorage } from "../core/chrome-storage";
import { extensionAlive } from "../core/extension-context";
import {
  CounterStore,
  firstLenBucket,
  lenBucket,
  loopOutcome,
  slotOf,
  type Dims,
  type EventName,
  type Phase,
} from "../core/counters";
import { ExitCardPolicy } from "../core/exit-card-policy";
import { buildFreshStartDraft } from "../core/fresh-start";
import { HistoryWatcher, historySeed, historySignature } from "../core/history-watcher";
import { isPopupMessage, MSG_OPEN_CARD, type ConversationSnapshot } from "../core/messages";
import { isPersonal } from "../core/personal";
import { hasStrongRepair } from "../core/strong-repair";
import { normalizeText } from "../core/text";
import { ringLevel, ringText } from "../core/ring";
import {
  AFFIRM_STREAK,
  ConversationSignals,
  isOfferDecline,
  isShortRepair,
  RESTATE_MAX_RULES,
  SHORT_REPEAT_STREAK,
} from "../core/signals";
import { RepeatDetector } from "../core/repeat-detector";
import { Session } from "../core/session";
import {
  DEFAULT_SETTINGS,
  parseSettings,
  PENDING_FRESH_KEY,
  SETTINGS_KEY,
  SettingsStore,
  type Settings,
} from "../core/settings";
import { taskNorm, taskType, type TaskType } from "../core/tasks";
import { EXACT_REPEAT_THRESHOLD, turnFeatures } from "../core/turn-features";
import { MODEL_MIN_TURN, predict, reasonByKey, type Prediction, type Reason } from "../core/turn-model";
import {
  buildJudgeTurns,
  confirmsLoop,
  JUDGE,
  JUDGE_MESSAGE,
  judgeAction,
  needsConfirm,
  parseVerdict,
  shouldAsk,
  userMessageNumber,
  type JudgeReply,
  type JudgeTurn,
} from "../core/judge";
import { JUDGE_REASON, JUDGE_REPAIR_TEXT, JUDGE_REPEAT_ANSWERED, JUDGE_REPEAT_TEXT, JUDGE_REPEAT_UNMET } from "../ui/exit-card";
import { copyToClipboard } from "../ui/clipboard";
import { ExitCard } from "../ui/exit-card";
import { Ring } from "../ui/ring";
import { Strip } from "../ui/strip";
import { Survey } from "../ui/survey";
import { StudyClient } from "../core/study-client";
import { STUDY_KEY, STUDY_MESSAGE, SURVEY_QUESTIONS } from "../core/study";

/** "Taze başlat" ile açılan yeni sohbetin tanınması için geçerlilik süresi. */
const FRESH_START_WINDOW_MS = 10 * 60 * 1000;

/** Sadeleştirilmiş metindeki kelime sayısı; metnin kendisi saklanmaz. */
const wordCount = (text: string): number => normalizeText(text).split(" ").filter((w) => w !== "").length;

/** true: bu sayfada bir platform bulundu ve eklenti başladı. */
function main(): boolean {
  const url = new URL(location.href);
  const entry = platformFor(url);
  if (!entry) return false; // tanımadığımız sitede sessizce devre dışı (K10)
  const { adapter, capabilities, platform } = entry;

  const session = new Session(adapter.conversationKey(url));
  const detector = new RepeatDetector(); // yalnızca bellekte; sohbet değişince silinir
  // Sohbet sinyalleri (K32): özür döngüsü, döngüden çıkış, belirsiz istek, konu kayması. Yalnızca bellekte.
  const signals = new ConversationSignals();
  /** Bu sohbette sayılmış sinyaller: her biri sohbet başına bir kez sayılır (yalnızca bellekte). */
  const seenSignals = new Set<string>();
  const strip = new Strip();
  const exitCard = new ExitCard();
  const ring = new Ring();
  const policy = new ExitCardPolicy();
  const store = new SettingsStore(chromeStorage);
  const counters = new CounterStore(chromeStorage);
  // Saha çalışması (K54): varsayılan kapalı. Etkinse sohbetin kolu (öneri göster/gizle), metinsiz olay
  // günlüğü ve kısa anket. Olaylar arka plan çalışanına gider; o tek yazıcıdır.
  const study = new StudyClient({
    storage: chromeStorage,
    send: (events) => {
      if (!extensionAlive()) return;
      void Promise.resolve(chrome.runtime.sendMessage({ type: STUDY_MESSAGE, events })).catch(() => undefined);
    },
  });
  void study.load();
  const survey = new Survey();
  // Bu sohbetteki kullanıcı mesajları: yalnızca bellekte, tur modelinin öznitelikleri ve sohbet
  // sonucu için. Sohbet değişince ya da sayfa kapanınca silinir; hiçbir yere yazılmaz.
  let userTexts: string[] = [];
  /**
   * Açılan sohbette sayfada çizilmediği için okunamayan eski mesaj sayısı (sanal liste, Claude).
   * Sıfırdan büyükse ilk mesaj bilinmez: görev türü ve tur modeli bu sohbette kullanılmaz,
   * tur sayısı yine doğru tutulur.
   */
  let hiddenTurns = 0;
  /** Görev türü ilk mesajdan çıkarılır; ilk mesaj okunamadıysa bilinmez. */
  const currentTask = (): TaskType | null =>
    hiddenTurns === 0 && userTexts[0] !== undefined ? taskType(userTexts[0]) : null;
  let lastPrediction: Prediction | null = null;
  /** Bu ziyarette kullanıcı en az bir mesaj gönderdi mi? (Yalnızca bakılan eski sohbetler sayılmaz.) */
  let sentThisVisit = false;
  /** Bu sohbet "Taze başlat" ile mi açıldı? */
  let freshFollowup = false;
  /** Bu sohbette bir döngü sinyali görüldü mü ve kullanıcı taze başlatı kullandı mı (sohbet sonu ölçümü)? */
  let loopSeen = false;
  let freshStartUsed = false;
  /** Sohbet kişisel ya da duygusal görünüyor mu? Öyleyse bu sohbette öneri gösterilmez. */
  let personal = false;
  /** Bu sohbette öncekine çok benzeyen mesaj sayısı ("Bu sohbet" bölümü için) */
  let similarCount = 0;
  /** Bu sohbette halkanın ulaştığı en yüksek seviye (sayaç tekrarını önlemek için) */
  let ringPeak = 0;
  let ringExplained = false;
  /** Bu sohbette kısa tekrar şeridi ve onay zinciri önerisi gösterildi mi (her biri sohbet başına bir kez)? */
  let shortRepeatOffered = false;
  /** Kısa onarım şeridinin en son çıktığı tur; art arda iki turda çıkmasın diye. */
  let lastShortStripTurn = -1;
  /**
   * Onay zinciri önerisi bu sohbette karara bağlandı mı (gösterildi ya da kalıcı bir nedenle gizlendi)?
   * Sohbet başına bir kez: sayım modunda da "tetiklendi" bir kez sayılsın ki iki mod karşılaştırılabilsin.
   */
  let affirmHintDecided = false;
  /** Şu an açık şeridin beklettiği mesaj; aynı mesaj için tekrar Enter'da şerit ikinci kez sayılmasın. */
  let heldText: string | null = null;
  /** Konsola yazılan son halka seviyesi; elle doğrulamada seviye değişimini tek satırda görmek için */
  let ringLogged = 0;
  /**
   * Anlam desteği (K51 taslağı; yalnızca izin verildiyse). answers[i], userTexts[i]'ye gelen cevabın
   * bellekteki başı ve sonudur; sekme belleğinde kalır, hiçbir yere yazılmaz. judgeSeq geç gelen bir
   * cevabın başka bir sohbete ya da tura uygulanmasını önler.
   */
  let answers: (string | null)[] = [];
  let judgeAskedTurn = -1;
  let judgeSeq = 0;
  let judgeRing: 0 | 1 | 2 = 0;
  let judgeWhy = "";
  let judgeReason: Reason | null = null;
  /** Onay modu: kararın geldiği (ya da gelmediği kesinleşen) tur, döngüyü onaylayıp onaylamadığı ve bekleyen kart. */
  let judgeSettledTurn = -1;
  let judgeConfirmed = true;
  let cardWaitingTurn = -1;
  /**
   * Aynı istek kartı: aynı önceki soru için bir kez (kullanıcının kaçıncı mesajı olduğu saklanır); farklı bir
   * soruya dönüş, son karttan en az repeat_cooldown_turns tur sonra yeniden kart açabilir.
   */
  const repeatSeen = new Set<number>();
  let lastRepeatTurn = -100;
  /** Açık kart bir aynı istek kartı mı (kapanınca kısa bekleme süresi uygulanır). */
  let shownCardIsRepeat = false;
  const resetJudge = () => {
    repeatSeen.clear();
    lastRepeatTurn = -100;
    judgeSettledTurn = -1;
    judgeConfirmed = true;
    cardWaitingTurn = -1;
    answers = [];
    judgeAskedTurn = -1;
    judgeSeq += 1;
    judgeRing = 0;
    judgeWhy = "";
    judgeReason = null;
  };

  // Ayarlar yüklenene kadar (null) eklenti hiçbir şey yapmaz.
  let settings: Settings | null = null;
  /**
   * Eklenti yeniden yüklendiyse bu sekmedeki betik eski sürümdür ve eklentiyle bağı kopmuştur. Çökmek yerine
   * bir kez söyler, açık öneriyi kapatır ve hiçbir şey yapmaz; sekme yenilenince yeni sürüm çalışır.
   */
  let contextLost = false;
  const alive = () => {
    if (contextLost) return false;
    if (extensionAlive()) return true;
    contextLost = true;
    console.log("[KafiAI] eklenti yeniden yüklendi ya da güncellendi; bu sekme eski sürümle kaldı. Sekmeyi yenilediğinde Kâfi yeniden çalışır.");
    strip.hide();
    exitCard.hide();
    ring.hide();
    return false;
  };
  const active = () => settings?.enabled === true && alive();
  /** Arka plan çalışanına mesaj: bağ koptuysa sendMessage eşzamanlı hata fırlatır; reddedilmiş söze çevrilir. */
  const sendToBackground = (msg: unknown): Promise<JudgeReply | undefined> => {
    try {
      return chrome.runtime.sendMessage(msg) as Promise<JudgeReply | undefined>;
    } catch (e) {
      return Promise.reject(e);
    }
  };
  /** Öneri gösterme açık mı? Kapalıyken ("yalnızca say") hiçbir şey bekletilmez ya da gösterilmez. */
  const suggesting = () => active() && settings?.suggestionsEnabled === true;
  /** Bu platformda öneri gösterilebilir mi (platform kaydı, K19)? */
  const intervening = () => capabilities.interventions === "full";
  const phase = (): Phase => (suggesting() ? "oneri" : "sayim");
  // Kısıt kontrolü (deney, varsayılanı kapalı): kullanıcıya hiçbir şey göstermez, yalnızca kararı konsola
  // sayı ve etiketle yazar. Bayrak kapalıyken hiçbir şey okumaz (src/core/constraint-probe.ts).
  // Kısıt notu (ayrı deney, varsayılanı kapalı): ardışık iki ihlalde ikinci cevabın altında bir kez; öneriler
  // kapalıysa, platform müdahaleye izin vermiyorsa ya da sohbet kişiselse gösterilmez.
  const constraintNote = new ConstraintNote();
  const constraintProbe = new ConstraintProbe({
    enabled: () => active() && (experimentOn("kisitKontrolu") || experimentOn("kisitNotu")),
    read: () => adapter.lastExchange?.() ?? null,
    userTexts: () => ({ texts: userTexts, hidden: hiddenTurns }),
    log: (line) => console.log(line),
    schedule: (fn, ms) => {
      window.setTimeout(fn, ms);
    },
    noteEnabled: () => experimentOn("kisitNotu") && suggesting() && intervening() && !personal,
    showNote: (key, text) => constraintNote.show(adapter.responseElement?.(key) ?? null, text),
  });

  /** Sayaç boyutları: yalnızca kısa, sabit sözcükler (K18). Mesaj metni buraya girmez. */
  const dims = (extra: Dims = {}): Dims => ({
    platform,
    slot: slotOf(new Date()),
    task: currentTask() ?? undefined,
    len: lenBucket(session.turns),
    ...extra,
  });
  const record = (event: EventName, detail: string, extra: Dims = {}) => {
    const d = dims(extra);
    counters.record(event, d, detail, phase());
    study.log(event, detail, d); // çalışma etkin değilse hiçbir şey yapmaz
  };

  /** Sohbet bitti (başka sohbete geçildi ya da sekme kapandı): sonucu bir kez say. */
  const endConversation = () => {
    if (sentThisVisit && userTexts.length > 0) {
      // Tur sayısı mesaj listesinden alınır: adres değişince oturum sayacı çoktan sıfırlanmış olur.
      const turns = userTexts.length + hiddenTurns;
      const extra: Dims = { len: lenBucket(turns) };
      if (hiddenTurns === 0) extra.first_len = firstLenBucket(userTexts[0] ?? "");
      record("conversation", loopOutcome(userTexts), extra);
      if (freshFollowup) record("fresh_followup", lenBucket(turns));
      if (loopSeen) {
        // Döngü nasıl bitti: taze başlat kullanıldı, döngü sürerken çıkıldı ya da aynı sohbette toparlandı.
        const outcome = freshStartUsed ? "yeni_sohbet" : signals.looping ? "birakildi" : "toparlandi";
        record("loop_end", outcome, { len: lenBucket(turns) });
        console.log(`[KafiAI] döngü sonucu: ${outcome}`);
      }
    }
    sentThisVisit = false;
    freshFollowup = false;
    loopSeen = false;
    freshStartUsed = false;
  };

  /**
   * Anlam desteği (K51 taslağı): izin varsa son turları arka plan çalışanı üzerinden sunucuya sorar.
   * Karar yaklaşık bir saniyede gelir; o arada yeni mesaj gönderildiyse ya da sohbet değiştiyse atılır.
   * Hata ya da zaman aşımında hiçbir şey değişmez, kurallar bugünkü gibi çalışır.
   */
  const askJudge = () => {
    const gate = {
      consent: settings?.semanticEnabled === true,
      configured: JUDGE.endpoint !== "",
      personal,
      turns: session.turns,
      lastAskedTurn: judgeAskedTurn,
    };
    if (!active() || !shouldAsk(gate) || userTexts.length === 0) return;
    judgeAskedTurn = session.turns;
    const seq = ++judgeSeq;
    const turn = session.turns;
    record("judge", "soruldu");
    const request = { type: JUDGE_MESSAGE, turlar: buildJudgeTurns(userTexts, answers) };
    const userCount = userTexts.length;
    sendToBackground(request).then(
      (reply: JudgeReply | undefined) => {
        if (seq !== judgeSeq || session.turns !== turn || !active()) return;
        if (!reply?.ok) {
          const why = reply?.ok === false ? reply.hata : "cevap_yok";
          record("judge", why === "zaman_asimi" ? "zaman_asimi" : "hata");
          console.log(`[KafiAI] anlam: karar gelmedi (${why})`);
          settleJudge(turn, true);
          return;
        }
        applyJudge(parseVerdict(reply.data), turn, reply.ms, request.turlar, userCount);
      },
      () => {
        record("judge", "hata");
        if (seq === judgeSeq && session.turns === turn) settleJudge(turn, true);
      },
    );
  };

  /**
   * Onay modu: karar kesinleşti. Karar gelmediyse kart bugünkü gibi gösterilir (confirmed = true);
   * kurallardan gelen bir kart bu kararı bekliyorsa koşula yeniden bakılır.
   */
  const settleJudge = (turn: number, confirmed: boolean) => {
    judgeSettledTurn = turn;
    judgeConfirmed = confirmed;
    if (cardWaitingTurn === turn && session.turns === turn) {
      cardWaitingTurn = -1;
      maybeShowExitCard();
    }
  };

  const applyJudge = (verdict: ReturnType<typeof parseVerdict>, turn: number, ms: number, sentTurns: JudgeTurn[], sentUserCount: number) => {
    if (!verdict) {
      record("judge", "hata");
      console.log("[KafiAI] anlam: karar okunamadı");
      settleJudge(turn, true);
      return;
    }
    // Yalnızca sayı ve etiket; gerekçe ve öneri metni günlüğe yazılmaz.
    console.log(`[KafiAI] anlam: güven ${verdict.guven.toFixed(2)}, tür ${verdict.tur}, döngü ${verdict.dongu ? "evet" : "hayır"}, süre ${ms} ms`);
    if (verdict.dongu) record("judge", "dongu_dedi");
    // Son mesaj onarım kelimesi taşıyor ama kısa onarım şeridine girmeyecek kadar uzun mu? Yalnızca evet/hayır
    // olarak karar kuralına gider; metin değerlendirici koduna geçmez.
    const lastText = userTexts[userTexts.length - 1] ?? "";
    const repairWords = hasStrongRepair(lastText) && !isShortRepair(lastText);
    const action = judgeAction(verdict, repairWords);
    if (action.repair) {
      // Anlam onarımı: kelime kuralının tek başına emin olamadığı uzun onarım, anlamdan doğrulandı.
      record("judge", "onarim_dedi");
      if (!action.sameRequest) {
        signals.markLastSimilar();
        policy.setRepeats(signals.recentSimilar);
      }
      judgeReason = {
        key: JUDGE_REASON,
        short: "Anlam desteği",
        why: verdict.gerekce || JUDGE_REPAIR_TEXT.why,
        tip: verdict.oneri || JUDGE_REPAIR_TEXT.tip,
      };
      policy.noteJudge(turn);
      console.log("[KafiAI] anlam: uzun onarım mesajı, önceki cevap karşılamamış; kart denenecek");
    }
    if (action.sameRequest) {
      // 3-gram'ın kaçırdığı yeniden yazım: benzer mesaj sinyali ve kart politikası güncellenir.
      signals.markLastSimilar();
      policy.setRepeats(signals.recentSimilar);
    }
    judgeRing = action.ring;
    judgeWhy = verdict.gerekce;
    if (action.card) {
      judgeReason = { key: JUDGE_REASON, short: "Anlam desteği", why: verdict.gerekce, tip: verdict.oneri };
      policy.noteJudge(turn);
    }
    // Aynı istek kartı: ikinci soruşta ya da araya başka sorular girdikten sonra, cevaptan sonra.
    const msgNo = userMessageNumber(sentTurns, verdict.oncekiTur, sentUserCount);
    const repeatCard =
      action.repeat !== null && (msgNo === null || !repeatSeen.has(msgNo)) && turn - lastRepeatTurn >= JUDGE.repeat_cooldown_turns;
    if (repeatCard) {
      if (msgNo !== null) repeatSeen.add(msgNo);
      lastRepeatTurn = turn;
      const key = action.repeat === "cevaplanmis" ? JUDGE_REPEAT_ANSWERED : JUDGE_REPEAT_UNMET;
      judgeReason = { key, short: "Aynı istek", ...JUDGE_REPEAT_TEXT[key] };
      policy.noteJudge(turn);
      console.log(
        `[KafiAI] anlam: aynı istek (önceki mesaj ${msgNo ?? "bilinmiyor"}, önceki cevap ${action.repeat === "cevaplanmis" ? "karşılamış" : "karşılamamış"}, ` +
          `aynı bilgiye dönüş ${verdict.ayniBilgiyeDonus ? "evet" : "hayır"}, son cevap yeni bilgi ${verdict.sonCevapYeniBilgi ? "evet" : "hayır"}), kart denenecek`,
      );
    }
    updateRing();
    const waiting = cardWaitingTurn === turn;
    settleJudge(turn, confirmsLoop(verdict));
    if ((action.card || action.repair || repeatCard) && !waiting) maybeShowExitCard();
  };

  /** Cevap bitti: kart koşulu sağlanıyorsa, kullanıcı yazmaya başlamadan çıkış kartını göster. */
  const maybeShowExitCard = () => {
    if (strip.visible || exitCard.visible) return;
    const source = policy.triggerSource(session.turns);
    if (source === null) return;
    // Onay modu (K51 taslağı): bu turda değerlendiriciye soruldu ve karar henüz gelmedi; kart kararı bekler.
    // Yalnızca confirm_sources listesindeki kaynaklar (bugün tur modeli) değerlendiricinin onayını bekler.
    const awaitsJudge = needsConfirm(source) && judgeAskedTurn === session.turns;
    if (awaitsJudge && judgeSettledTurn !== session.turns) {
      cardWaitingTurn = session.turns;
      return;
    }
    record("card", `tetiklendi_${source}`);
    // Kart modelin yüksek güvenli tahmininden geliyorsa gerekçesi ve önerisi gösterilir.
    const reason =
      source === "model"
        ? (lastPrediction?.reasons[0] ?? null)
        : source === "ozur" || source === "tekrar"
          ? reasonByKey(source)
          : source === "anlam"
            ? judgeReason
            : null;
    const hide = (why: string) => {
      record("card", `gizlendi_${why}`);
      console.log(`[KafiAI] çıkış kartı gösterilmedi (${why}, tur ${session.turns})`);
    };
    if (policy.inCooldown(session.turns)) return hide("bekleme");
    // Değerlendirici döngüyü onaylamadı: kart çıkmaz ve bekleme süresi başlamaz (yeniden oynatmayla aynı).
    if (awaitsJudge && !judgeConfirmed) return hide("anlam");
    // Bu turda şerit zaten araya girdi; kart bekleme süresi başlatmadan bir sonraki tura kalır.
    if (policy.stripShownThisTurn(session.turns)) return hide("serit");
    if (!settings?.exitCardEnabled) return hide("kapali");
    if (!intervening()) return hide("platform");
    if (personal) {
      policy.dismissed(session.turns);
      return hide("kisisel");
    }
    if (!suggesting()) {
      // Aynı bekleme kuralı işlesin diye kapatılmış gibi say.
      policy.dismissed(session.turns);
      return hide("sayim");
    }
    const composer = adapter.composer();
    if (!composer || !composer.empty) return hide("yaziyor");
    if (study.withhold("kart")) {
      // Saha çalışması, kontrol kolu (K54): kart gösterilmez; bekleme kuralı gösterilip kapatılmış gibi işler.
      policy.dismissed(session.turns);
      study.noteTrigger("kart", session.turns);
      return hide("rastgele");
    }
    showCard(source, reason, composer.anchor);
    study.noteTrigger("kart", session.turns);
  };

  /** "Bu sohbet" bölümünden kart açılabilir mi? */
  const cardAvailable = () =>
    suggesting() && intervening() && !personal && userTexts.length > 0 && !strip.visible && !exitCard.visible && adapter.composer() !== null;

  /** Çıkış kartını gösterir: kendiliğinden (norm, model) ya da pencereden istenince (elle). */
  const showCard = (source: "norm" | "model" | "ozur" | "tekrar" | "anlam" | "elle", reason: Prediction["reasons"][number] | null, anchor: Element) => {
    console.log(`[KafiAI] çıkış kartı gösterildi (tur ${session.turns}, ${source}${reason ? `: ${reason.key}` : ""})`);
    shownCardIsRepeat = reason?.key === JUDGE_REPEAT_ANSWERED || reason?.key === JUDGE_REPEAT_UNMET;
    record("card", `gosterildi_${source}`);
    ring.hide();
    exitCard.show(
      anchor,
      session.turns,
      policy.norm,
      {
        // Bellekteki liste, sayfadan okunandan uzunsa onu kullan: sanal liste kullanan sitelerde
        // eski mesajlar kaydırınca sayfadan kalkar ama bu ziyarette gönderilenler bellekte durur.
        getDraft: () => {
          const onPage = adapter.readHistory();
          // Sohbet başka bir konuya kaydıysa taslağa yalnızca şu anki konunun istekleri girer (K32).
          const own = signals.segments > 1 ? userTexts.slice(signals.segmentStart) : userTexts;
          if (userTexts.length < onPage.length) return buildFreshStartDraft(onPage);
          // Yeniden hatırlatılan kurallar taslağın başına (K48); sıra numaraları bellekteki listeye göre.
          const rules = signals.restatedTurns.map((i) => userTexts[i] ?? "");
          return buildFreshStartDraft(own, rules, RESTATE_MAX_RULES);
        },
        focusedDraft: () => signals.segments > 1 && userTexts.length >= adapter.readHistory().length,
        ruleRestated: () => signals.restatedTurns.length > 0,
        onFreshStart: async (draft) => {
          const copied = await copyToClipboard(draft);
          if (copied) {
            // Yeni sohbet açılınca tanınabilsin diye yalnızca platform ve süre yazılır.
            void chromeStorage.set({ [PENDING_FRESH_KEY]: { platform, until: Date.now() + FRESH_START_WINDOW_MS } });
            window.open(adapter.newChatUrl(), "_blank", "noopener");
            record("card_action", "taze_baslat");
            freshStartUsed = true;
          }
          console.log(`[KafiAI] taze başlat: ${copied ? "panoya kopyalandı, yeni sohbet açıldı" : "kopyalanamadı"}`);
          return copied;
        },
        onNever: source === "elle" ? undefined : () => {
          console.log("[KafiAI] kullanıcı 'Bir daha gösterme' dedi");
          record("card_action", "bir_daha_gosterme");
          void store.update({ exitCardEnabled: false });
        },
        onDismiss: (kind) => {
          policy.dismissed(session.turns, shownCardIsRepeat ? JUDGE.repeat_cooldown_turns : undefined);
          if (kind !== "taze") adapter.focusComposer(); // kart kapanınca odak mesaj kutusuna döner
          // Yalnızca ara ve kapat burada sayılır: taze_baslat, yerinde_degil ve bir_daha_gosterme kendi
          // işleyicilerinde bir kez sayıldı; kapanışları ek bir "kapat" değildir.
          if (kind === "ara") record("card_action", "ara");
          else if (kind === "kapat") record("card_action", "kapat");
          console.log(`[KafiAI] çıkış kartı kapandı (${kind})`);
        },
        onNotRelevant: () => {
          console.log("[KafiAI] kullanıcı model önerisi için 'Yerinde değildi' dedi");
          record("card_action", "yerinde_degil");
        },
        onClarify: (sentence) => {
          const ok = adapter.insertText(sentence);
          if (ok) record("card_action", "netlestir");
          console.log(`[KafiAI] karttan netleştirme kalıbı eklendi: ${ok ? "evet" : "HAYIR (eklenemedi)"}`);
          return ok;
        },
      },
      reason,
      { manual: source === "elle" },
    );
  };

  /**
   * Onay zinciri önerisi: kullanıcı modelin soruyla biten cevaplarına üst üste kısa onaylarla karşılık
   * verdi. Cevabın altında çıkar, gönderimi bekletmez, odağı almaz; sohbet başına bir kez.
   */
  const maybeShowAffirmHint = () => {
    if (affirmHintDecided || signals.affirmStreak < AFFIRM_STREAK) return;
    const composer = adapter.composer();
    if (!composer) return; // sayfa hazır değil; karar sonraki cevaba kalır
    // Karşı-olgusal sayım (şerit ve kartla aynı desen): koşul sağlandı, ardından gösterildi ya da gizlendi.
    record("hint", "tetiklendi");
    const hide = (why: "platform" | "kisisel" | "sayim" | "serit" | "kart" | "rastgele", final: boolean) => {
      // Kalıcı nedenler (platform, kişisel sohbet, yalnızca say) bu sohbette değişmez: bir kez sayılır.
      // Geçici nedenlerde (aynı turda şerit ya da kart) öneri sonraki onayda yeniden denenebilir.
      if (final) affirmHintDecided = true;
      record("hint", `gizlendi_${why}`);
      console.log(`[KafiAI] onay zinciri önerisi gösterilmedi (${why})`);
    };
    if (!intervening()) return hide("platform", true);
    if (personal) return hide("kisisel", true);
    if (!suggesting()) return hide("sayim", true);
    if (exitCard.visible) return hide("kart", false);
    if (strip.visible || policy.stripShownThisTurn(session.turns)) return hide("serit", false);
    if (study.withhold("onay")) {
      study.noteTrigger("onay", session.turns);
      return hide("rastgele", true); // saha çalışması, kontrol kolu (K54)
    }
    affirmHintDecided = true;
    study.noteTrigger("onay", session.turns);
    heldText = null; // bu şerit bir mesajı bekletmiyor
    record("hint", "gosterildi");
    console.log(`[KafiAI] onay zinciri önerisi gösterildi (üst üste ${signals.affirmStreak} kısa onay)`);
    ring.hide();
    strip.show(
      composer.anchor,
      {
        onSendAnyway: () => undefined,
        onClose: () => record("hint", "kapat"),
        onNotRelevant: () => {
          console.log("[KafiAI] kullanıcı onay önerisi için 'Yerinde değildi' dedi");
          record("hint", "yerinde_degil");
        },
        onRepair: (sentence, id) => {
          const ok = adapter.insertText(sentence);
          const detail = id === "next_step" ? "adim_yaz" : "ozetlet";
          if (ok) record("hint", detail);
          console.log(`[KafiAI] onay önerisi cümlesi eklendi (${detail}): ${ok ? "evet" : "HAYIR (eklenemedi)"}`);
        },
      },
      { attempt: 1, exact: false, task: currentTask(), kind: "affirm_hint" },
    );
  };

  /**
   * Saha çalışması anketi (K54): bir öneri gösterildikten ya da kontrol kolunda gizlendikten sonraki ilk
   * cevap bitişinde, iki kolda aynı kuralla. Açık bir şerit, kart ya da öneri varsa sonraki cevaba kalır.
   */
  const maybeShowSurvey = () => {
    if (!study.surveyDue(session.turns) || strip.visible || exitCard.visible || survey.visible) return;
    if (!intervening() || personal || !suggesting()) return;
    const composer = adapter.composer();
    if (!composer) return;
    const d = dims();
    study.surveyShown(d);
    console.log("[KafiAI] saha çalışması: kısa soru gösterildi");
    survey.show(composer.anchor, SURVEY_QUESTIONS, {
      onAnswer: (questionId, optionId) => study.surveyAnswered(questionId, optionId, d),
      onClose: (skipped) => study.surveyClosed(skipped, d),
    });
  };

  /** Tur modeli: kullanıcının o ana kadarki mesajlarından döngü olasılığı. Metin günlüğe yazılmaz. */
  const updatePrediction = (turns: number) => {
    // Geçmişin bir kısmı okunamadıysa öznitelikler eksik kalır; model bu sohbette çalışmaz.
    if (capabilities.model !== "on" || hiddenTurns > 0 || userTexts.length < MODEL_MIN_TURN) return;
    lastPrediction = predict(turnFeatures(userTexts));
    // Kullanıcı az önce döngüden çıktığını söylediyse (teşekkür, "oldu") model kartı açmaz.
    if (!signals.exited) policy.noteRisk(lastPrediction.level, turns);
    console.log(
      `[KafiAI] model: olasılık %${Math.round(lastPrediction.probability * 100)}, ${lastPrediction.level}, ` +
        `gerekçe ${lastPrediction.reasons.map((r) => r.key).join(", ")}`,
    );
  };

  /**
   * Halka (K29): yalnızca öneriler açıkken, bu platformda öneri gösterilebiliyorken, sohbet kişisel
   * değilken ve ayarı açıkken görünür. Şerit ya da kart açıkken üst üste binmesin diye gizlenir.
   */
  const updateRing = () => {
    const composer = adapter.composer();
    const allowed = suggesting() && intervening() && !personal && settings?.ringEnabled === true && userTexts.length > 0;
    if (!allowed || !composer || strip.visible || exitCard.visible) {
      ring.hide();
      return;
    }
    const ringSignals = {
      prediction: signals.exited ? null : lastPrediction,
      similarCount: signals.recentSimilar,
      apologyStreak: signals.apologyStreak,
      vagueStreak: signals.vagueStreak,
      shortRepeatStreak: signals.shortRepeatStreak,
      shortRepair: signals.shortRepair,
      ignoredRepair: signals.answerIgnoredRepair,
      judgeRing,
      judgeWhy,
    };
    const level = ringLevel(ringSignals);
    if (level !== ringLogged) {
      // Yalnızca sayılar yazılır; mesaj metni günlüğe girmez.
      console.log(
        `[KafiAI] halka: seviye ${ringLogged} → ${level} (benzer ${ringSignals.similarCount}, özür ${ringSignals.apologyStreak}, ` +
          `belirsiz ${ringSignals.vagueStreak}, kısa tekrar ${ringSignals.shortRepeatStreak}, ` +
          `kısa onarım ${ringSignals.shortRepair ? "evet" : "hayır"}, model ${ringSignals.prediction?.level ?? "yok"}, anlam ${judgeRing})`,
      );
      ringLogged = level;
    }
    ring.update(composer.anchor, level, ringText(ringSignals), () => {
      if (ringExplained) return;
      ringExplained = true;
      record("ring", "aciklama");
    });
    // Halka şerit ya da kart yüzünden gizlenip yeniden çizilse de her seviye sohbet başına bir kez sayılır.
    if (level > ringPeak) {
      ringPeak = level;
      record("ring", `yukseldi_${level}`);
    }
  };

  /**
   * Kullanıcı mesajını sohbet sinyallerine işler. Kullanıcı döngüden çıktıysa ya da konu değiştiyse
   * o ana kadarki benzer mesaj denemeleri çıkış kartını artık açtırmaz.
   */
  const recordSignal = (
    detail:
      | "ozur_dongusu"
      | "cikis"
      | "konu_kaymasi"
      | "belirsiz"
      | "duzeltme_alinmadi"
      | "mesaj_kisaldi"
      | "toparlandi"
      | "kural_hatirlatildi",
  ) => {
    // Yalnızca bu ziyarette yazılan sohbetler sayılır; eski bir sohbete bakmak sayılmaz.
    if (!sentThisVisit || seenSignals.has(detail)) return;
    seenSignals.add(detail);
    record("signal", detail);
  };

  const noteUserSignals = (text: string, similar: boolean) => {
    const segmentsBefore = signals.segments;
    const loopBefore = signals.recentSimilar > 0 || signals.apologyStreak > 0 || signals.vagueStreak >= 2;
    signals.noteUser(text, { similar });
    if (signals.exited && loopBefore) recordSignal("cikis");
    if (signals.restatedNow) {
      console.log("[KafiAI] kullanıcı bir kuralı yeniden hatırlattı");
      recordSignal("kural_hatirlatildi");
    }
    // Döngü sırasında şikayet bir öncekinin yarısından kısa: veride bu turlardan sonra döngü daha seyrek bitiyor.
    const previousText = userTexts[userTexts.length - 2];
    if (loopBefore && previousText !== undefined && hasStrongRepair(text) && wordCount(text) * 2 <= wordCount(previousText)) {
      recordSignal("mesaj_kisaldi");
    }
    if (signals.looping || signals.shortRepair) loopSeen = true;
    if (signals.segments > segmentsBefore) recordSignal("konu_kaymasi");
    if (signals.vagueStreak >= 2) recordSignal("belirsiz");
    policy.setRepeats(signals.recentSimilar);
    if (signals.exited || signals.segments > segmentsBefore) {
      policy.clearRepeats();
      judgeRing = 0;
      judgeWhy = "";
      console.log(`[KafiAI] ${signals.exited ? "döngüden çıkış mesajı" : "yeni konu"}: halka ve kart sinyalleri sıfırlandı`);
    }
  };

  /** Yeni boş bir sohbet "Taze başlat"tan mı geldi? İşaret bir kez kullanılır ve silinir. */
  const checkFreshStart = async () => {
    try {
      const stored = await chromeStorage.get([PENDING_FRESH_KEY]);
      const pending = stored[PENDING_FRESH_KEY] as { platform?: unknown; until?: unknown } | undefined;
      if (!pending) return;
      await chromeStorage.remove([PENDING_FRESH_KEY]);
      if (pending.platform === platform && typeof pending.until === "number" && pending.until >= Date.now()) {
        freshFollowup = true;
      }
    } catch {
      /* depolama okunamazsa yalnızca bu sayaç eksik kalır */
    }
  };

  // Sohbet değişince sayfada kalan önceki sohbetin mesajları (bkz. resetConversation).
  let staleHistory: string | null = null;
  let emptyTicks = 0;
  let lastSendAt = 0;
  const readFreshHistory = (): string[] => {
    const texts = adapter.readHistory();
    if (staleHistory !== null && texts.length > 0) {
      if (historySignature(texts) === staleHistory) return [];
      staleHistory = null; // sayfa yeni sohbete geçti
    }
    return texts;
  };
  /**
   * Kaydedilmemiş bir sohbette (adres anahtarı yok: geçici sohbet ya da ilk mesaj öncesi)
   * kullanıcı yeni sohbet açınca adres değişmeyebilir. Mesaj gönderilmiş ama sayfada birkaç
   * ölçüm boyunca hiç kullanıcı mesajı yoksa sohbet değişmiş sayılır.
   */
  const blankedInPlace = (): boolean => {
    if (session.key !== null || session.turns === 0 || Date.now() - lastSendAt < BLANK_AFTER_SEND_MS) {
      emptyTicks = 0;
      return false;
    }
    emptyTicks = adapter.readHistory().length === 0 ? emptyTicks + 1 : 0;
    return emptyTicks >= BLANK_TICKS;
  };
  const history = new HistoryWatcher(
    readFreshHistory,
    (texts) => {
      if (!active()) return;
      // Kullanıcı bu arada kendisi mesaj gönderdiyse karışmayalım.
      const seed = historySeed(texts, adapter.historyTotal?.());
      if (!session.seedTurns(seed.turns)) return;
      hiddenTurns = seed.hidden;
      // Geçmişteki mesajlar da canlı gönderim gibi işlenir: görev türü ilk mesajdan,
      // tekrar denemeleri sırayla karşılaştırarak (kalibrasyondaki simülasyonla aynı kural).
      // İlk mesaj okunamadıysa görev türü bilinmez; kart genel normla çalışır.
      if (texts[0] !== undefined && !seed.partial) policy.setTask(taskType(texts[0]));
      for (const text of texts) {
        const check = detector.check(text);
        if (check.similar) similarCount += 1;
        noteUserSignals(text, check.similar);
        if (isPersonal(text)) personal = true;
        detector.remember(text);
      }
      userTexts = [...texts];
      answers = texts.map(() => null);
      if (!seed.partial && texts.length >= MODEL_MIN_TURN && capabilities.model === "on") {
        lastPrediction = predict(turnFeatures(userTexts));
      }
      updateRing();
      console.log(
        seed.partial
          ? `[KafiAI] sohbet geçmişi okundu: ${seed.turns} kullanıcı mesajından ${texts.length} tanesi sayfada`
          : `[KafiAI] sohbet geçmişi okundu: ${texts.length} kullanıcı mesajı`,
      );
    },
  );
  const historyTimer = window.setInterval(() => history.tick(Date.now()), POLL_MS);
  let skipNextCheck = false; // onarım cümlesi eklendiyse, bir sonraki gönderimde tekrar sorma

  /** Ayarlar ilk kez yüklendi ya da değişti. */
  const applySettings = (next: Settings) => {
    const wasActive = active();
    const first = settings === null;
    const semanticBefore = settings?.semanticEnabled;
    settings = next;
    if (first) console.log(`[KafiAI] ayarlar: ${next.enabled ? "açık" : "kapalı"}, çıkış kartı ${next.exitCardEnabled ? "açık" : "kapalı"}`);
    if (first) console.log(`[KafiAI] öneriler: ${next.suggestionsEnabled ? "açık" : "kapalı (yalnızca say)"}`);
    // Anlam desteğinin durumu: elle denemede neden sorulmadığı ilk satırlardan anlaşılsın (ilk yüklemede ve değişince).
    if (first || next.semanticEnabled !== semanticBefore) {
      const server = JUDGE.endpoint ? "sunucu var" : "sunucu adresi yok (KAFI_JUDGE_URL ile derle)";
      console.log(`[KafiAI] anlam desteği: ${next.semanticEnabled ? "açık" : "kapalı (Ayarlar'dan açılır)"}, ${server}, ${JUDGE.min_turn}. mesajdan itibaren sorulur`);
    }
    if (!next.enabled || !next.suggestionsEnabled || !next.ringEnabled) ring.hide();
    if (!next.enabled || !next.suggestionsEnabled) {
      strip.hide();
      exitCard.hide();
    }
    if (!next.enabled) {
      history.cancel();
      skipNextCheck = false;
      if (wasActive) console.log("[KafiAI] eklenti kapatıldı");
      return;
    }
    if (!wasActive) {
      // Yeni açıldı (ya da sayfa yeni yüklendi): kapalıyken sayım yapılmadı, baştan başla.
      session.restart();
      constraintProbe.reset();
      constraintNote.hideAll();
      detector.reset();
      signals.reset();
      seenSignals.clear();
      policy.reset();
      userTexts = [];
      resetJudge();
      hiddenTurns = 0;
      lastPrediction = null;
      sentThisVisit = false;
      personal = false;
      similarCount = 0;
      if (session.key !== null) history.begin(Date.now());
      else void checkFreshStart();
      if (!first) console.log("[KafiAI] eklenti açıldı");
    }
  };
  store
    .load()
    .then(applySettings)
    .catch(() => applySettings(DEFAULT_SETTINGS));
  chrome.storage.onChanged.addListener((changes, area) => {
    const change = changes[SETTINGS_KEY];
    if (area === "local" && change) applySettings(parseSettings(change.newValue));
    const studyChange = changes[STUDY_KEY];
    if (area === "local" && studyChange) study.setState(studyChange.newValue);
  });

  // Mesaj metni hiçbir zaman günlüğe yazılmaz; yalnızca uzunluğu.
  const stop = adapter.start({
    onBeforeSend: ({ text, anchor }) => {
      if (!active()) return false;
      // Şerit açıkken aynı mesaj için yeniden Enter: şerit görünür kalır, gönderim beklemede kalır ve
      // tetiklendi/gosterildi ikinci kez sayılmaz (tek karar, tek sayım).
      if (strip.visible && heldText !== null && heldText === text) return true;
      const check = detector.check(text);
      // Kısa onarım ("olmadı", "yanlış"): tekrar değil ama neyin olmadığını söylemiyor.
      // İlk mesajda anlamı yok; önce bir cevap gelmiş olmalı.
      // Soruyla biten cevaba verilen yalın "hayır" bir teklifi geri çevirmektir, şerit çıkmaz.
      const shortRepairMsg =
        !check.similar && session.turns > 0 && isShortRepair(text) && !isOfferDecline(text, signals.lastAnswerAskedQuestion);
      // Art arda iki turda kısa onarım şeridi çıkmaz: "try again" üst üste yazılınca şerit her turda
      // çıkıp çıkış kartını sürekli ertelemesin (bir turda tek müdahale kuralı). Halka yine sayar.
      // lastShortStripTurn, şeridin ait olduğu mesajın tur numarasıdır (şimdiki turdan bir fazla): aynı
      // turda "Kapat" (düzenlemeye dönüş) sonrası yeniden gönderimde de, bir sonraki turda da şerit yeniden çıkmaz.
      const shortRepair = shortRepairMsg && lastShortStripTurn < session.turns;
      // Aynı kısa mesaj ("devam") üçüncü kez: neyle ve nasıl devam edeceğini yazmayı öner (sohbet başına bir kez).
      const shortRepeat =
        !check.similar && !shortRepairMsg && !shortRepeatOffered && signals.previewShortRepeat(text) === SHORT_REPEAT_STREAK;
      // Birebir olmayan yeniden yazımda gönderim bekletilmez; halka ve kart yine de sayar.
      if (!check.hold && !shortRepair && !shortRepeat) {
        skipNextCheck = false;
        return false;
      }
      const kind: "short_repair" | "short_repeat" | "repeat" = shortRepair ? "short_repair" : shortRepeat ? "short_repeat" : "repeat";
      const suffix = kind === "short_repair" ? "_kisa" : kind === "short_repeat" ? "_tekrar" : "";
      record("strip", `tetiklendi${suffix}`);
      if (skipNextCheck) {
        // Onarım cümlesi az önce eklendi: aynı mesaj için tekrar sorulmaz.
        skipNextCheck = false;
        record("strip", "gizlendi_bekleme");
        return false;
      }
      if (!intervening()) {
        record("strip", "gizlendi_platform");
        return false;
      }
      if (personal || isPersonal(text)) {
        record("strip", "gizlendi_kisisel"); // kişisel ya da duygusal sohbet: araya girme
        return false;
      }
      if (!suggesting()) {
        record("strip", "gizlendi_sayim"); // yalnızca say: mesaja dokunma
        return false;
      }
      if (study.withhold("serit")) {
        // Saha çalışması, kontrol kolu (K54): mesaj bekletilmeden gider. Kayıt tutma kuralları (sohbet başına
        // bir kısa tekrar şeridi, aynı turda kart yok) gösterilmiş gibi işler; iki kolun tetiklenmeleri eşleşsin.
        record("strip", "gizlendi_rastgele");
        if (kind === "short_repeat") shortRepeatOffered = true;
        if (kind === "short_repair") lastShortStripTurn = session.turns + 1;
        policy.noteStrip(session.turns + 1);
        study.noteTrigger("serit", session.turns);
        return false;
      }
      study.noteTrigger("serit", session.turns);
      console.log(
        kind === "short_repair"
          ? "[KafiAI] kısa onarım mesajı, gönderim bekletildi"
          : kind === "short_repeat"
            ? `[KafiAI] aynı kısa mesaj ${SHORT_REPEAT_STREAK}. kez, gönderim bekletildi`
            : `[KafiAI] benzer mesaj, gönderim bekletildi (skor ${check.score.toFixed(2)})`,
      );
      record("strip", `gosterildi${suffix}`);
      if (kind === "short_repeat") shortRepeatOffered = true;
      if (kind === "short_repair") lastShortStripTurn = session.turns + 1; // mesaj gönderilince bu tur numarasını alacak
      policy.noteStrip(session.turns + 1); // mesaj gönderilince bu tur numarasını alacak
      exitCard.hide();
      heldText = text;
      const task = currentTask();
      const stripContext = {
        // Kısa onarımda önceki denemeler, tekrarda yalnızca bu mesajın kendi tekrarları sayılır.
        attempt: shortRepair ? signals.recentSimilar + 1 : check.matches + 1,
        exact: check.score >= EXACT_REPEAT_THRESHOLD,
        task,
        kind,
      };
      ring.hide();
      strip.show(anchor, {
        onSendAnyway: () => {
          console.log("[KafiAI] kullanıcı 'Yine de gönder' dedi");
          record("strip_action", "yine_de_gonder");
          adapter.submitHeld();
        },
        onNotRelevant: () => {
          console.log("[KafiAI] kullanıcı 'Yerinde değildi' dedi");
          record("strip_action", "yerinde_degil");
          adapter.submitHeld();
        },
        onClose: () => {
          console.log("[KafiAI] kullanıcı düzenlemeye döndü");
          record("strip_action", "duzenle");
          adapter.focusComposer();
        },
        onFreshStart: () => {
          console.log("[KafiAI] kullanıcı şeritten 'Yeni sohbete geç' dedi");
          record("strip_action", "yeni_sohbet");
          const composer = adapter.composer();
          if (composer) showCard("elle", null, composer.anchor);
        },
        onRepair: (sentence, id) => {
          const ok = adapter.insertText(sentence);
          skipNextCheck = ok;
          if (ok) record("repair_button", id);
          console.log(`[KafiAI] onarım cümlesi eklendi: ${ok ? "evet" : "HAYIR (eklenemedi)"}`);
        },
      }, stripContext);
      return true;
    },
    onSend: ({ text }) => {
      if (!active()) return;
      history.cancel();
      staleHistory = null;
      lastSendAt = Date.now();
      strip.hide();
      const n = session.recordSend();
      sentThisVisit = true;
      if (n === 1) policy.setTask(taskType(text));
      heldText = null;
      if (exitCard.visible) {
        // Kalıcı bir seçimden sonra (taze başlat kopyalandı, bir daha gösterme) kart yalnızca onay
        // ekranıdır: üstünden gönderim ek bir "kapat" sayılmaz.
        if (!exitCard.ended) record("card_action", "kapat"); // kartı yok sayıp yazmaya devam etti
        exitCard.hide();
        policy.dismissed(n, shownCardIsRepeat ? JUDGE.repeat_cooldown_turns : undefined);
      }
      const check = detector.check(text);
      detector.remember(text);
      userTexts.push(text);
      if (check.similar) similarCount += 1;
      if (!personal && isPersonal(text)) {
        personal = true;
        exitCard.hide();
        console.log("[KafiAI] sohbet kişisel görünüyor; bu sohbette öneri gösterilmeyecek");
      }
      // Çıkış kartı için döngü işareti: son dört mesajdaki benzer mesajlar (K33). Öneriler açık da
      // kapalı da olsa aynı kural işler; böylece iki mod karşılaştırılabilir.
      noteUserSignals(text, check.similar);
      const shortRepair = signals.shortRepair;
      record(
        "send",
        shortRepair ? "kisa_onarim" : check.tooShort ? "kisa" : check.similar ? "benzer" : check.variation ? "varyasyon" : "farkli",
      );
      updatePrediction(n);
      updateRing();

      const verdict = shortRepair
        ? "KISA ONARIM (tekrar denemesi sayıldı)"
        : check.tooShort
          ? `kısa, karşılaştırılmadı${signals.shortRepeatStreak > 1 ? ` (aynı kısa mesaj üst üste ${signals.shortRepeatStreak}. kez)` : ""}`
          : check.similar
            ? check.hold
              ? "BENZER"
              : "benzer yeniden yazım (bekletilmedi, halka ve kart için sayıldı)"
            : check.variation
              ? "varyasyon isteği"
              : "farklı";
      console.log(
        `[KafiAI] mesaj gönderildi: ${text.length} karakter, oturumda ${n}. mesaj, ${verdict} (skor ${check.score.toFixed(2)})`,
      );
    },
    onResponseComplete: () => {
      if (!active()) return;
      console.log("[KafiAI] cevap bitti");
      // Cevabın yalnızca başı ve sonu, yalnızca bellekte okunur (K32). İzin varsa anlam desteğine de gider.
      const answer = adapter.lastResponse?.() ?? null;
      signals.noteAnswer(answer);
      if (userTexts.length > 0) answers[userTexts.length - 1] = answer;
      if (signals.apologyStreak > 0) console.log(`[KafiAI] cevap özürle başladı (üst üste ${signals.apologyStreak})`);
      policy.noteApologies(signals.apologyStreak, session.turns);
      if (signals.looping) loopSeen = true;
      if (signals.recoveredNow) {
        // Kart politikası bir sonraki gönderimde güncel sayıyı alır (yeniden oynatmayla aynı sıra).
        console.log("[KafiAI] iki temiz tur: döngü sinyalleri sakinleşti");
        recordSignal("toparlandi");
      }
      if (signals.answerIgnoredRepair) {
        // Düzeltme istendi ama cevap öncekinin neredeyse aynısı: halka koyulaşır, kart açılabilir.
        console.log("[KafiAI] düzeltme istendi ama cevap öncekinin neredeyse aynısı");
        policy.noteIgnoredRepair(session.turns);
        recordSignal("duzeltme_alinmadi");
      }
      if (signals.apologyStreak >= 2) recordSignal("ozur_dongusu");
      updateRing();
      askJudge(); // onay modunda kart bu kararı bekler; o yüzden kart koşulundan önce
      maybeShowExitCard();
      maybeShowAffirmHint();
      maybeShowSurvey();
      constraintProbe.onResponseComplete();
    },
    onSendNotSeen: () => {
      // Sayfa mesajı göndermedi (örneğin yeni açılmış sekmede Enter işlenmedi): sayılmadı.
      console.log("[KafiAI] gönderme girişimi sayfada görülmedi, mesaj sayılmadı");
    },
    onNoSignal: () => {
      if (!active()) return;
      console.log("[KafiAI] cevap sinyali görülmedi (sayfa yapısı değişmiş olabilir)");
    },
    onRegenerate: () => {
      if (active()) record("regenerate", "-");
    },
    onEdit: () => {
      if (active()) record("edit", "-");
      constraintProbe.onEdit();
    },
  });

  // Tek sayfalık uygulama: adres değişince sohbetin değişip değişmediğine bak.
  // Günlükte kimlikler maskelenir (ilk 4 karakter): "/c/68f8…"
  const mask = (href: string) =>
    new URL(href).pathname.replace(/[A-Za-z0-9-]{8,}/g, (m) => m.slice(0, 4) + "…");

  /**
   * Sohbet değişti: bellekteki her şey silinir. Önceki sohbetin mesajları sayfada bir süre
   * daha durabildiği için (tek sayfalık uygulamalarda yeni sohbet geç çizilir) o anki liste
   * "eski" diye işaretlenir; geçmiş okuyucu sayfa değişene kadar onu yeni sohbetin geçmişi saymaz.
   */
  const resetConversation = () => {
    endConversation(); // önceki sohbetin sonucu, durum sıfırlanmadan önce
    study.resetConversation(); // yeni rastgele sohbet numarası ve kol (sonuç olayı eski numarayla yazıldı)
    survey.hide();
    // Bildiğimiz eski mesajlarla birebir aynı liste görünürse sayfa henüz değişmemiştir.
    // Sayfanın o anki hâli kullanılmaz: gecikmeyle fark edilen geçişte o zaten yeni sohbet olabilir.
    staleHistory = historySignature(userTexts);
    constraintProbe.reset();
    constraintNote.hideAll();
    detector.reset();
    signals.reset();
    seenSignals.clear();
    strip.hide();
    exitCard.hide();
    ring.hide();
    ringPeak = 0;
    ringExplained = false;
    shortRepeatOffered = false;
    lastShortStripTurn = -1;
    affirmHintDecided = false;
    heldText = null;
    ringLogged = 0;
    policy.reset();
    userTexts = [];
    resetJudge();
    hiddenTurns = 0;
    lastPrediction = null;
    personal = false;
    similarCount = 0;
    emptyTicks = 0;
    history.cancel();
    if (active() && session.key !== null) history.begin(Date.now()); // başka bir var olan sohbet açıldı
    else if (active()) void checkFreshStart();
  };

  let lastHref = location.href;
  const navTimer = window.setInterval(() => {
    if (active()) updateRing(); // şerit ya da kart kapandıysa geri gelir, mesaj kutusu kaydıysa yeniden yerleşir
    if (location.href === lastHref) {
      if (active() && blankedInPlace()) {
        console.log("[KafiAI] sayfa adres değişmeden boşaldı (yeni sohbet sayıldı): durum sıfırlandı");
        session.restart();
        resetConversation();
      }
      return;
    }
    const previous = lastHref;
    lastHref = location.href;
    const nextKey = adapter.conversationKey(new URL(location.href));
    const result = session.onNavigate(nextKey);
    if (result === "reset") resetConversation();
    if (active()) {
      console.log(`[KafiAI] sohbet adresi değişti: ${result} (${mask(previous)} → ${mask(location.href)})`);
    }
  }, NAV_POLL_MS);

  // Araç çubuğu penceresinden gelen istekler. Cevapta mesaj metni yok; yalnızca sayılar.
  const snapshot = (): ConversationSnapshot => {
    const task = currentTask();
    const norm = task !== null ? taskNorm(task) : null;
    return {
      platform,
      active: active(),
      suggesting: suggesting(),
      intervening: intervening(),
      personal,
      turns: userTexts.length + hiddenTurns,
      task,
      similar: similarCount,
      recent_similar: signals.recentSimilar,
      apology_streak: signals.apologyStreak,
      vague_streak: signals.vagueStreak,
      segments: signals.segments,
      exited: signals.exited,
      norm: norm && task !== "diger" ? { median: norm.median_turns, p75: norm.p75_turns } : null,
      card_available: cardAvailable(),
    };
  };
  const onPopupMessage = (message: unknown, _sender: unknown, respond: (r: unknown) => void) => {
    if (!isPopupMessage(message)) return false;
    if (message.type === MSG_OPEN_CARD) {
      const composer = adapter.composer();
      const ok = cardAvailable() && composer !== null;
      if (ok) showCard("elle", null, composer.anchor);
      respond({ ok });
      return false;
    }
    respond(snapshot());
    return false;
  };
  chrome.runtime.onMessage.addListener(onPopupMessage);

  window.addEventListener("pagehide", () => {
    chrome.runtime.onMessage.removeListener(onPopupMessage);
    endConversation();
    void counters.flush();
    study.flush();
    survey.hide();
    stop();
    window.clearInterval(navTimer);
    ring.hide();
    window.clearInterval(historyTimer);
  });
  // Sekme arka plana geçince biriken sayaçlar yazılır (sekme sonra kapatılabilir).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      void counters.flush();
      study.flush();
    }
  });

  console.log(`[KafiAI] ${adapter.name} adaptörü hazır`);
  return true;
}

/**
 * Google'da içerik betiği bütün arama sayfalarına yüklenir ama yalnızca AI Modu'nda çalışmalı.
 * Kullanıcı normal aramadan AI Modu'na sayfa yenilenmeden geçebildiği için, arama sayfasında
 * adres AI Modu'na dönene kadar yalnızca adrese bakılır; sayfadaki hiçbir şey okunmaz.
 */
function boot(): void {
  if (main()) return;
  if (!/(^|\.)google\.com$/.test(location.hostname) || location.pathname !== "/search") return;
  const timer = window.setInterval(() => {
    if (platformFor(new URL(location.href)) && main()) window.clearInterval(timer);
  }, NAV_POLL_MS);
  window.addEventListener("pagehide", () => window.clearInterval(timer));
}

boot();
