import { describe, expect, it } from "vitest";
import { StudyClient } from "./study-client";
import type { KeyValueStorage } from "./settings";
import {
  STUDY,
  STUDY_KEY,
  STUDY_LOG_KEY,
  StudyLogStore,
  deleteStudy,
  drawArm,
  exportStudy,
  leaveStudy,
  newConversationId,
  newStudy,
  normalizeCode,
  parseLog,
  parseStudy,
  sanitizeEvent,
  startStudy,
  studyActive,
  type StudyEvent,
} from "./study";

function memory(init: Record<string, unknown> = {}): KeyValueStorage & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = structuredClone(init);
  return {
    data,
    get: async (keys) => Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, structuredClone(data[k])])),
    set: async (items) => void Object.assign(data, structuredClone(items)),
    remove: async (keys) => keys.forEach((k) => delete data[k]),
  };
}

const T0 = new Date("2026-12-10T09:00:00.000Z");
const ev = (o: string, d: string, extra: Partial<StudyEvent> = {}): StudyEvent => ({ t: "2026-12-10T09:00:00.000Z", s: "a1b2c3d4", k: "gizle", o, d, ...extra });

describe("çalışma durumu", () => {
  it("kod sadeleşir; geçersiz kod reddedilir", () => {
    expect(normalizeCode(" kafi-07 ")).toBe("KAFI-07");
    expect(normalizeCode("ab")).toBeNull();
    expect(normalizeCode("ali@example.com")).toBeNull();
    expect(normalizeCode("Ali Veli")).toBe("ALIVELI");
  });

  it("14 gün sürer; ayrılınca ya da süre dolunca etkin değil", () => {
    const s = newStudy("KAFI-07", T0);
    expect(studyActive(s, T0)).toBe(true);
    expect(studyActive(s, new Date(T0.getTime() + STUDY.duration_days * 86400_000 - 1000))).toBe(true);
    expect(studyActive(s, new Date(T0.getTime() + STUDY.duration_days * 86400_000))).toBe(false);
    expect(studyActive({ ...s, leftAt: T0.toISOString() }, T0)).toBe(false);
    expect(studyActive(null, T0)).toBe(false);
  });

  it("depodan gelen bozuk durum yok sayılır", () => {
    expect(parseStudy({ code: "x" })).toBeNull();
    expect(parseStudy({ ...newStudy("KAFI-07", T0), endsAt: "yarın" })).toBeNull();
    const s = parseStudy({ ...newStudy("KAFI-07", T0), extra: "metin", surveys: { day: "bozuk", n: -1 } });
    expect(s).not.toBeNull();
    expect(Object.keys(s!)).toEqual(["code", "consentAt", "startedAt", "endsAt", "leftAt", "surveys"]);
    expect(s!.surveys).toEqual({ day: "", n: 0 });
  });

  it("kol ve sohbet numarası rastgele; numara 8 onaltılık hane", () => {
    expect(drawArm(() => 0.1)).toBe("gizle");
    expect(drawArm(() => 0.9)).toBe("goster");
    expect(newConversationId(() => 0.999)).toBe("ffffffff");
    expect(newConversationId()).toMatch(/^[0-9a-f]{8}$/);
  });
});

describe("olay doğrulama (metin giremez)", () => {
  it("şema dışındaki olay, ayrıntı ya da boyut atılır", () => {
    expect(sanitizeEvent(ev("strip", "tetiklendi", { p: "chatgpt", g: "kod", l: "4-6" }))).toEqual(ev("strip", "tetiklendi", { p: "chatgpt", g: "kod", l: "4-6" }));
    expect(sanitizeEvent(ev("strip", "kullanıcının mesajı burada"))).toBeNull();
    expect(sanitizeEvent(ev("mesaj", "farkli"))).toBeNull();
    expect(sanitizeEvent({ ...ev("send", "farkli"), s: "/c/abcdef123456" })).toBeNull();
    expect(sanitizeEvent({ ...ev("send", "farkli"), t: "dün" })).toBeNull();
    expect(sanitizeEvent({ ...ev("send", "farkli"), k: "deney" })).toBeNull();
    // Bilinmeyen alanlar ve şema dışı boyut değerleri sessizce düşer.
    expect(sanitizeEvent({ ...ev("send", "farkli"), p: "https://chatgpt.com/c/1", metin: "merhaba", g: "kod" })).toEqual(ev("send", "farkli", { g: "kod" }));
  });

  it("anket cevabı yalnızca tanımlı soru ve seçenek kimliğiyle", () => {
    const q = STUDY.survey.questions[0]!;
    expect(sanitizeEvent(ev("anket_cevap", q.id, { a: q.options[0]!.id }))).not.toBeNull();
    expect(sanitizeEvent(ev("anket_cevap", q.id, { a: "çok kötüydü" }))).toBeNull();
    expect(sanitizeEvent(ev("anket_cevap", "serbest_metin", { a: "evet" }))).toBeNull();
    expect(parseLog([ev("anket", "gosterildi"), "metin", null, ev("x", "y")])).toHaveLength(1);
  });
});

describe("günlük deposu (arka plan çalışanı)", () => {
  it("çalışma yokken hiçbir şey yazmaz; etkinken doğrulanmış olayları ekler", async () => {
    const empty = memory();
    await new StudyLogStore(empty, () => T0).append([ev("send", "farkli")]);
    expect(empty.data[STUDY_LOG_KEY]).toBeUndefined();

    const storage = memory();
    await startStudy(storage, "KAFI-07", T0);
    const store = new StudyLogStore(storage, () => T0);
    await Promise.all([store.append([ev("send", "farkli")]), store.append([ev("strip", "metin"), ev("anket", "gosterildi")])]);
    const log = storage.data[STUDY_LOG_KEY] as StudyEvent[];
    expect(log.map((e) => `${e.o}|${e.d}`)).toEqual(["calisma|basladi", "send|farkli", "anket|gosterildi"]);
  });

  it("ayrılınca kayıt durur, günlük kalır; silince ikisi de gider", async () => {
    const storage = memory();
    await startStudy(storage, "KAFI-07", T0);
    await leaveStudy(storage, T0);
    await new StudyLogStore(storage, () => T0).append([ev("send", "farkli")]);
    expect((storage.data[STUDY_LOG_KEY] as StudyEvent[]).map((e) => e.d)).toEqual(["basladi", "ayrildi"]);
    await deleteStudy(storage);
    expect(storage.data[STUDY_KEY]).toBeUndefined();
    expect(storage.data[STUDY_LOG_KEY]).toBeUndefined();
  });

  it("dışa aktarılan dosya: kod, tarihler, ayarlar ve olaylar; süre dolduysa 'bitti'", () => {
    const state = newStudy("KAFI-07", T0);
    const later = new Date(T0.getTime() + 20 * 86400_000);
    const out = JSON.parse(exportStudy(state, [ev("send", "farkli")], "0.1.0", later));
    expect(Object.keys(out)).toEqual(["format", "katilimci", "onam", "baslangic", "bitis", "ayrilma", "eklenti_surumu", "calisma_ayarlari", "olaylar"]);
    expect(out.katilimci).toBe("KAFI-07");
    expect(out.olaylar.at(-1)).toMatchObject({ o: "calisma", d: "bitti" });
    for (const e of out.olaylar) expect(sanitizeEvent(e)).toEqual(e);
  });
});

describe("içerik betiği parçası (StudyClient)", () => {
  const client = async (random: number | (() => number), state: unknown = newStudy("KAFI-07", T0)) => {
    const sent: StudyEvent[] = [];
    const storage = memory(state ? { [STUDY_KEY]: state } : {});
    const c = new StudyClient({ storage, send: (e) => sent.push(...e), now: () => T0, random: typeof random === "number" ? () => random : random, flushDelayMs: 0 });
    await c.load();
    return { c, sent, storage };
  };

  it("çalışma yokken: kol çekilmez, gizleme yok, olay yok", async () => {
    const { c, sent } = await client(0.1, null);
    expect(c.withhold("kart")).toBe(false);
    c.log("strip", "tetiklendi", {});
    c.noteTrigger("kart", 2);
    c.flush();
    expect(sent).toEqual([]);
    expect(c.surveyDue(5)).toBe(false);
  });

  it("kol sohbet başına bir kez çekilir ve tetiklenme olayından önce yazılır", async () => {
    // İlk çekiliş kol için 0,1 (gizle); sohbet numaraları için farklı değerler.
    let i = 0;
    const seq = [0.05, 0.15, 0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.1, 0.95, 0.85, 0.7, 0.6, 0.4, 0.3, 0.2, 0.0];
    const { c, sent } = await client(() => seq[i++ % seq.length]!);
    c.log("send", "farkli", { platform: "chatgpt" });
    c.log("card", "tetiklendi_model", { platform: "chatgpt" });
    expect(c.withhold("kart")).toBe(true);
    expect(c.withhold("serit")).toBe(true);
    c.flush();
    expect(sent.map((e) => `${e.o}|${e.d}|${e.k}`)).toEqual(["send|farkli|", "kol|gizle|gizle", "card|tetiklendi_model|gizle"]);
    c.resetConversation();
    c.log("send", "farkli", {});
    c.flush();
    expect(sent.at(-1)!.s).not.toBe(sent[0]!.s);
    expect(sent.at(-1)!.k).toBe("");
  });

  it("anket tetiklenmeden sonraki cevapta, sohbet başına bir kez, günde en çok sınır kadar", async () => {
    const { c, storage } = await client(0.9);
    c.noteTrigger("kart", 3);
    expect(c.surveyDue(3)).toBe(false);
    expect(c.surveyDue(4)).toBe(true);
    c.surveyShown({});
    expect(c.surveyDue(5)).toBe(false);
    c.noteTrigger("serit", 5);
    expect(c.surveyDue(6)).toBe(false); // sohbet başına bir
    await new Promise((r) => setTimeout(r, 0));
    expect((storage.data[STUDY_KEY] as { surveys: { n: number } }).surveys.n).toBe(1);

    const full = await client(0.9, { ...newStudy("KAFI-07", T0), surveys: { day: "2026-12-10", n: STUDY.survey.per_day } });
    full.c.noteTrigger("kart", 1);
    expect(full.c.surveyDue(2)).toBe(false);
  });
});
