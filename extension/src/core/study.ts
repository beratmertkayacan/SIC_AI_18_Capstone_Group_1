import schema from "../data/counter-schema.json";
import config from "../data/study-config.json";
import type { KeyValueStorage } from "./settings";

/**
 * Saha çalışması (makale, hakem isteği 5; karar K54). Varsayılan kapalı. Davetli bir katılımcı kodunu
 * girip onamı işaretleyince 14 gün sürer. Bu sürede:
 *   1. Rastgele gösterme: her sohbet, ilk öneri tetiklendiğinde "goster" ya da "gizle" koluna düşer
 *      (holdout_rate olasılıkla "gizle"). "gizle" kolunda şerit, kart ve onay önerisi gösterilmez,
 *      yalnızca sayılır (gizlendi_rastgele). Böylece önerinin gerçek etkisi iki kol karşılaştırılarak ölçülür.
 *   2. Kayıt: sayaçlara giden her olay, zamanı, kolu ve rastgele bir sohbet numarasıyla birlikte çalışma
 *      günlüğüne de yazılır. Olay adları ve ayrıntılar sayaç şemasındaki sabit sözcüklerdir; boyutlar
 *      yalnızca platform, görev türü ve uzunluk kovasıdır. Sohbet numarası rastgele üretilir, sohbetten
 *      türetilmez. SOHBET METNİ, ADRES YA DA SİTENİN SOHBET KİMLİĞİ ASLA YAZILMAZ; sanitizeEvent bunu
 *      izinli liste ile zorlar ve test eder.
 *   3. Anket: tetiklenmeden sonraki ilk cevap bitişinde iki kolda da aynı kısa soru (study-config.json).
 * Kayıtlar yalnızca katılımcının tarayıcısında durur; katılımcı dosyayı çalışma sayfasından indirip
 * araştırmacıya kendisi gönderir. İnternete hiçbir şey gitmez.
 */

export const STUDY_KEY = "kafiai.study";
export const STUDY_LOG_KEY = "kafiai.study_log";
/** İçerik betiğinden arka plan çalışanına giden kayıt mesajı (tek yazıcı: sekmeler arası yarış olmaz). */
export const STUDY_MESSAGE = "kafiai.study_append";
export const STUDY_FORMAT = "kafiai-saha-v1";

export type Arm = "goster" | "gizle";
export type Randomized = "serit" | "kart" | "onay";

export const STUDY = config;
export const SURVEY_QUESTIONS = config.survey.questions;

export interface StudyState {
  /** Araştırmacının verdiği katılımcı kodu (ör. "KAFI-07"); ad ya da e-posta değil. */
  code: string;
  /** Onam kutusunun işaretlendiği an (ISO). */
  consentAt: string;
  startedAt: string;
  endsAt: string;
  /** Katılımcı çalışmadan ayrıldıysa o an; kayıt durur. */
  leftAt: string | null;
  /** Bugün kaç anket gösterildi (günlük sınır için). */
  surveys: { day: string; n: number };
}

const CODE_RE = /^[A-Z0-9][A-Z0-9-]{2,15}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONV_RE = /^[0-9a-f]{8}$/;

/** Kod büyük harfe çevrilir ve boşluklar atılır; geçerli değilse null. */
export function normalizeCode(raw: string): string | null {
  const code = raw.trim().toUpperCase().replace(/\s+/g, "");
  return CODE_RE.test(code) ? code : null;
}

export function newStudy(code: string, now: Date): StudyState {
  const ends = new Date(now.getTime() + config.duration_days * 24 * 3600 * 1000);
  return { code, consentAt: now.toISOString(), startedAt: now.toISOString(), endsAt: ends.toISOString(), leftAt: null, surveys: { day: "", n: 0 } };
}

/** Depodan gelen duruma güvenilmez: bozuksa null (çalışma yok sayılır). */
export function parseStudy(raw: unknown): StudyState | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.code !== "string" || !CODE_RE.test(r.code)) return null;
  for (const k of ["consentAt", "startedAt", "endsAt"]) if (typeof r[k] !== "string" || !ISO_RE.test(r[k] as string)) return null;
  const leftAt = typeof r.leftAt === "string" && ISO_RE.test(r.leftAt) ? r.leftAt : null;
  const s = r.surveys as { day?: unknown; n?: unknown } | undefined;
  const surveys =
    s && typeof s.day === "string" && (s.day === "" || DAY_RE.test(s.day)) && typeof s.n === "number" && Number.isInteger(s.n) && s.n >= 0
      ? { day: s.day, n: s.n }
      : { day: "", n: 0 };
  return { code: r.code, consentAt: r.consentAt as string, startedAt: r.startedAt as string, endsAt: r.endsAt as string, leftAt, surveys };
}

/** Kayıt sürüyor mu? Başlamış, ayrılmamış ve süresi dolmamış. */
export function studyActive(s: StudyState | null, now: Date): boolean {
  return s !== null && s.leftAt === null && now.getTime() < Date.parse(s.endsAt);
}

/** Kaçıncı gün (1'den başlar) ve toplam gün. */
export function studyDay(s: StudyState, now: Date): { day: number; total: number } {
  const day = Math.floor((now.getTime() - Date.parse(s.startedAt)) / (24 * 3600 * 1000)) + 1;
  return { day: Math.max(1, Math.min(day, config.duration_days)), total: config.duration_days };
}

/** Rastgele kol: holdout_rate olasılıkla "gizle". */
export function drawArm(random: () => number = Math.random): Arm {
  return random() < config.holdout_rate ? "gizle" : "goster";
}

/** Sohbet numarası: rastgele 8 onaltılık hane (sohbetin içeriğinden ya da adresinden türetilmez). */
export function newConversationId(random: () => number = Math.random): string {
  let out = "";
  for (let i = 0; i < 8; i++) out += Math.floor(random() * 16).toString(16);
  return out;
}

// ---------------------------------------------------------------------------
// Olaylar ve doğrulama
// ---------------------------------------------------------------------------

export interface StudyEvent {
  /** Zaman (ISO, saniye hassasiyeti). */
  t: string;
  /** Rastgele sohbet numarası; sohbete bağlı olmayan olaylarda "". */
  s: string;
  /** Sohbetin kolu; henüz atanmadıysa "". */
  k: Arm | "";
  /** Olay: sayaç şemasındaki olay adları ya da çalışmaya özgü olaylar (STUDY_EVENTS). */
  o: string;
  /** Ayrıntı: şemadaki sabit sözcükler ya da anket soru kimliği. */
  d: string;
  /** Platform, görev türü, uzunluk kovası (şemadaki listelerden). */
  p?: string;
  g?: string;
  l?: string;
  /** Anket cevabı: seçenek kimliği. */
  a?: string;
}

/** Çalışmaya özgü olaylar ve izinli ayrıntıları. */
export const STUDY_EVENTS: Record<string, string[]> = {
  calisma: ["basladi", "ayrildi", "bitti"],
  kol: ["goster", "gizle"],
  anket: ["gosterildi", "gecildi", "kapandi"],
  anket_cevap: SURVEY_QUESTIONS.map((q) => q.id),
};

const EVENTS = schema.events as Record<string, { dims: string[]; details: string[] }>;
const DIMS = schema.dimensions as Record<string, string[]>;
const OPTION_IDS = new Set(SURVEY_QUESTIONS.flatMap((q) => q.options.map((o) => o.id)));

/** İzinli liste dışındaki her şey atılır; geçersiz olay null döner. Metin buraya giremez. */
export function sanitizeEvent(raw: unknown): StudyEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.t !== "string" || !ISO_RE.test(r.t)) return null;
  if (typeof r.s !== "string" || (r.s !== "" && !CONV_RE.test(r.s))) return null;
  if (r.k !== "" && r.k !== "goster" && r.k !== "gizle") return null;
  if (typeof r.o !== "string" || typeof r.d !== "string") return null;
  const allowed = STUDY_EVENTS[r.o] ?? EVENTS[r.o]?.details;
  if (!allowed || !allowed.includes(r.d)) return null;
  const out: StudyEvent = { t: r.t, s: r.s, k: r.k, o: r.o, d: r.d };
  if (typeof r.p === "string" && DIMS.platform!.includes(r.p)) out.p = r.p;
  if (typeof r.g === "string" && DIMS.task!.includes(r.g)) out.g = r.g;
  if (typeof r.l === "string" && DIMS.len!.includes(r.l)) out.l = r.l;
  if (r.o === "anket_cevap") {
    if (typeof r.a !== "string" || !OPTION_IDS.has(r.a)) return null;
    out.a = r.a;
  }
  return out;
}

export function parseLog(raw: unknown): StudyEvent[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(sanitizeEvent).filter((e): e is StudyEvent => e !== null);
}

/** Zamanı saniyeye yuvarlar (milisaniye gereksiz). */
export function stamp(now: Date): string {
  return new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString();
}

/**
 * Çalışma günlüğünün tek yazıcısı (arka plan çalışanında). Eklemeler sıraya girer; çalışma etkin
 * değilse hiçbir şey yazılmaz (ayrılan ya da süresi dolan katılımcının kaydı durur).
 */
export class StudyLogStore {
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly storage: KeyValueStorage, private readonly now: () => Date = () => new Date()) {}

  append(events: unknown[]): Promise<void> {
    const run = async () => {
      try {
        const stored = await this.storage.get([STUDY_KEY, STUDY_LOG_KEY]);
        if (!studyActive(parseStudy(stored[STUDY_KEY]), this.now())) return;
        const clean = events.map(sanitizeEvent).filter((e): e is StudyEvent => e !== null);
        if (clean.length === 0) return;
        const log = parseLog(stored[STUDY_LOG_KEY]);
        const room = Math.max(0, config.max_events - log.length);
        await this.storage.set({ [STUDY_LOG_KEY]: [...log, ...clean.slice(0, room)] });
      } catch {
        /* kayıt tutulamadıysa kullanıcı etkilenmesin */
      }
    };
    this.queue = this.queue.then(run);
    return this.queue;
  }
}

/** Çalışmayı başlatır: durum yazılır, eski günlük silinir, "başladı" olayı eklenir. */
export async function startStudy(storage: KeyValueStorage, code: string, now: Date): Promise<StudyState> {
  const state = newStudy(code, now);
  await storage.set({ [STUDY_KEY]: state, [STUDY_LOG_KEY]: [{ t: stamp(now), s: "", k: "", o: "calisma", d: "basladi" }] });
  return state;
}

/** Çalışmadan ayrılma: kayıt durur, günlük silinmez (katılımcı isterse ayrıca siler). */
export async function leaveStudy(storage: KeyValueStorage, now: Date): Promise<void> {
  const stored = await storage.get([STUDY_KEY, STUDY_LOG_KEY]);
  const state = parseStudy(stored[STUDY_KEY]);
  if (!state) return;
  const log = parseLog(stored[STUDY_LOG_KEY]);
  if (state.leftAt === null) log.push({ t: stamp(now), s: "", k: "", o: "calisma", d: "ayrildi" });
  await storage.set({ [STUDY_KEY]: { ...state, leftAt: state.leftAt ?? now.toISOString() }, [STUDY_LOG_KEY]: log });
}

/** Çalışma verisini tamamen siler (durum ve günlük). */
export async function deleteStudy(storage: KeyValueStorage): Promise<void> {
  await storage.remove([STUDY_KEY, STUDY_LOG_KEY]);
}

/**
 * Dışa aktarılan dosya: katılımcı kodu, tarihler, yapılandırma sürümü ve olaylar. Metin yok.
 * Süre dolduysa sona "bitti" olayı eklenir (bir kez).
 */
export function exportStudy(state: StudyState, log: StudyEvent[], extensionVersion: string, now: Date): string {
  const events = [...log];
  const ended = state.leftAt === null && now.getTime() >= Date.parse(state.endsAt);
  if (ended && !events.some((e) => e.o === "calisma" && e.d === "bitti")) events.push({ t: stamp(new Date(Date.parse(state.endsAt))), s: "", k: "", o: "calisma", d: "bitti" });
  return JSON.stringify(
    {
      format: STUDY_FORMAT,
      katilimci: state.code,
      onam: state.consentAt,
      baslangic: state.startedAt,
      bitis: state.endsAt,
      ayrilma: state.leftAt,
      eklenti_surumu: extensionVersion,
      calisma_ayarlari: { surum: config.version, gizleme_orani: config.holdout_rate, rastgelelenen: config.randomized, anket: SURVEY_QUESTIONS.map((q) => q.id) },
      olaylar: events,
    },
    null,
    2,
  );
}

export function dayOfLocal(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Bugün anket gösterilebilir mi (günlük sınır)? */
export function surveyAllowedToday(state: StudyState, now: Date): boolean {
  const today = dayOfLocal(now);
  return state.surveys.day !== today || state.surveys.n < config.survey.per_day;
}
