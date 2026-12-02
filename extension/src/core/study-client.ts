import type { Dims } from "./counters";
import type { KeyValueStorage } from "./settings";
import {
  STUDY,
  STUDY_KEY,
  dayOfLocal,
  drawArm,
  newConversationId,
  parseStudy,
  stamp,
  studyActive,
  surveyAllowedToday,
  type Arm,
  type Randomized,
  type StudyEvent,
  type StudyState,
} from "./study";

/**
 * İçerik betiğindeki saha çalışması parçası (K54): sohbetin kolunu tutar, olayları biriktirip arka plan
 * çalışanına gönderir, anketin ne zaman sorulacağına karar verir. Çalışma etkin değilse hiçbir şey yapmaz:
 * kol atanmaz, olay gönderilmez, öneriler bugünkü gibi çalışır.
 */

export interface StudyClientDeps {
  storage: KeyValueStorage;
  /** Olayları tek yazıcıya (arka plan çalışanı) gönderir. */
  send(events: StudyEvent[]): void;
  now?: () => Date;
  random?: () => number;
  /** Biriken olayların gönderilme gecikmesi (ms). */
  flushDelayMs?: number;
}

/** Şerit, kart ve onay önerisi olaylarında "tetiklendi" ile başlayan ayrıntılar: kol bu anda atanır. */
const TRIGGER_EVENTS: Record<string, Randomized> = { strip: "serit", card: "kart", hint: "onay" };

export class StudyClient {
  private state: StudyState | null = null;
  private conversation: string;
  private arm: Arm | null = null;
  private buffer: StudyEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pending: { kind: Randomized; dueTurn: number } | null = null;
  private surveyed = 0;
  private readonly now: () => Date;
  private readonly random: () => number;

  constructor(private readonly deps: StudyClientDeps) {
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? Math.random;
    this.conversation = newConversationId(this.random);
  }

  async load(): Promise<void> {
    try {
      const stored = await this.deps.storage.get([STUDY_KEY]);
      this.state = parseStudy(stored[STUDY_KEY]);
    } catch {
      this.state = null;
    }
  }

  /** Depodaki durum değişti (katılımcı başladı, ayrıldı, veriyi sildi). */
  setState(raw: unknown): void {
    this.state = parseStudy(raw);
  }

  get active(): boolean {
    return studyActive(this.state, this.now());
  }

  /** Bu sohbetin kolu; çalışma etkin değilse null. */
  get currentArm(): Arm | null {
    return this.arm;
  }

  /** Yeni sohbet: yeni rastgele numara, kol ve anket durumu sıfırlanır. */
  resetConversation(): void {
    this.flush();
    this.conversation = newConversationId(this.random);
    this.arm = null;
    this.pending = null;
    this.surveyed = 0;
  }

  /** Kol bu sohbette ilk kez gerekiyorsa çekilir ve kaydedilir. */
  private armFor(): Arm {
    if (this.arm === null) {
      this.arm = drawArm(this.random);
      this.push("kol", this.arm, {});
    }
    return this.arm;
  }

  private push(o: string, d: string, dims: Dims, a?: string): void {
    const event: StudyEvent = { t: stamp(this.now()), s: this.conversation, k: this.arm ?? "", o, d };
    if (dims.platform) event.p = dims.platform;
    if (dims.task) event.g = dims.task;
    if (dims.len) event.l = dims.len;
    if (a !== undefined) event.a = a;
    this.buffer.push(event);
    if (this.timer === null) this.timer = setTimeout(() => this.flush(), this.deps.flushDelayMs ?? 500);
  }

  /** Sayaca giden her olayın kopyası (yalnızca şemadaki sabit sözcükler ve boyutlar). */
  log(event: string, detail: string, dims: Dims): void {
    if (!this.active) return;
    if (TRIGGER_EVENTS[event] && detail.startsWith("tetiklendi") && STUDY.randomized.includes(TRIGGER_EVENTS[event]!)) this.armFor();
    this.push(event, detail, dims);
  }

  /** Bu öneri bu sohbette gizlenmeli mi (kontrol kolu)? Çalışma etkin değilse hiçbir zaman. */
  withhold(kind: Randomized): boolean {
    if (!this.active || !STUDY.randomized.includes(kind)) return false;
    return this.armFor() === "gizle";
  }

  /**
   * Öneri gösterildi ya da kontrol kolunda gizlendi: anket bir sonraki cevap bitişinde sorulabilir.
   * turns: tetiklenme anındaki tur sayısı; anket bundan sonraki ilk cevap bitişinde gelir.
   */
  noteTrigger(kind: Randomized, turns: number): void {
    if (!this.active || this.pending !== null || this.surveyed >= STUDY.survey.per_conversation) return;
    if (!(STUDY.survey.arms as string[]).includes(this.armFor())) return;
    this.pending = { kind, dueTurn: turns + 1 };
  }

  /** Anket şimdi sorulabilir mi? */
  surveyDue(turns: number): boolean {
    return this.active && this.pending !== null && turns >= this.pending.dueTurn && surveyAllowedToday(this.state!, this.now());
  }

  /** Anket gösterildi: sohbet ve günlük sayaç artar. */
  surveyShown(dims: Dims): void {
    this.pending = null;
    this.surveyed += 1;
    this.push("anket", "gosterildi", dims);
    void this.bumpDaily();
  }

  surveyAnswered(questionId: string, optionId: string, dims: Dims): void {
    if (this.state === null) return;
    this.push("anket_cevap", questionId, dims, optionId);
  }

  surveyClosed(skipped: boolean, dims: Dims): void {
    if (this.state === null) return;
    this.push("anket", skipped ? "gecildi" : "kapandi", dims);
  }

  private async bumpDaily(): Promise<void> {
    try {
      const stored = await this.deps.storage.get([STUDY_KEY]);
      const state = parseStudy(stored[STUDY_KEY]);
      if (!state) return;
      const today = dayOfLocal(this.now());
      const surveys = state.surveys.day === today ? { day: today, n: state.surveys.n + 1 } : { day: today, n: 1 };
      await this.deps.storage.set({ [STUDY_KEY]: { ...state, surveys } });
    } catch {
      /* sayılamadıysa günlük sınır bir sonraki okumada düzelir */
    }
  }

  /** Biriken olayları gönderir (sayfa kapanırken de çağrılır). */
  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];
    try {
      this.deps.send(batch);
    } catch {
      /* arka plan çalışanına ulaşılamadı: olaylar kaybolur, kullanıcı etkilenmez */
    }
  }
}
