// @vitest-environment jsdom
/**
 * Saha çalışması (K54) uçtan uca: kontrol kolunda öneri gösterilmez ama sayılır, gösterme kolunda bugünkü
 * gibi çalışır, anket iki kolda aynı kuralla gelir ve çalışma günlüğüne hiçbir metin girmez.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeEvent } from "../core/study";
import { bootScenario, teardownScenario, type Scenario } from "./scenario-harness";

const Q = "Bu fonksiyonu Python ile yazar mısın lütfen bana, liste sıralasın";
const NOW = Date.now();
const ACTIVE = {
  code: "KAFI-07",
  consentAt: new Date(NOW - 3600_000).toISOString(),
  startedAt: new Date(NOW - 3600_000).toISOString(),
  endsAt: new Date(NOW + 13 * 24 * 3600_000).toISOString(),
  leftAt: null,
  surveys: { day: "", n: 0 },
};

/** Kol çekilişi: 0,1 "gizle" (kontrol), 0,9 "goster". */
async function boot(random: number | null, study: Record<string, unknown> | null = ACTIVE): Promise<Scenario> {
  if (random !== null) vi.spyOn(Math, "random").mockReturnValue(random);
  return bootScenario({}, "/c/abcdef123456", undefined, study ? { "kafiai.study": study } : {});
}

const pairs = (s: Scenario) => s.studyEvents.map((e) => `${e.o}|${e.d}`);

afterEach(() => vi.restoreAllMocks());
afterAll(teardownScenario);

describe("saha çalışması: içerik betiği", () => {
  it("çalışma yokken hiçbir olay gönderilmez ve öneriler bugünkü gibi çalışır", async () => {
    const s = await boot(null, null);
    s.send(Q);
    s.respond("İşte kod.");
    expect(s.send(Q)).toBe(true); // birebir tekrar: şerit
    expect(s.visible("strip")).toBe(true);
    await s.end();
    expect(s.studyEvents).toEqual([]);
    expect(s.visible("survey")).toBe(false);
  });

  it("kontrol kolu: şerit gösterilmez, mesaj bekletilmez, gizlendi_rastgele sayılır; anket sonraki cevapta gelir", async () => {
    const s = await boot(0.1);
    s.send(Q);
    s.respond("İşte kod.");
    expect(s.send(Q)).toBe(false);
    expect(s.visible("strip")).toBe(false);
    expect(s.visible("survey")).toBe(false); // cevap bitmeden sorulmaz
    s.respond("İşte kod yine.");
    expect(s.visible("survey")).toBe(true);
    expect(s.click("survey", "Evet")).toBe(true);
    expect(s.visible("survey")).toBe(false);
    await s.end();
    const c = s.counts();
    expect(c["strip|tetiklendi"]).toBe(1);
    expect(c["strip|gizlendi_rastgele"]).toBe(1);
    expect(c["strip|gosterildi"]).toBeUndefined();
    const p = pairs(s);
    expect(p.filter((x) => x === "kol|gizle")).toHaveLength(1);
    expect(p).toEqual(expect.arrayContaining(["strip|tetiklendi", "strip|gizlendi_rastgele", "anket|gosterildi", "anket_cevap|istedigini_alamadi", "anket|kapandi"]));
    const answer = s.studyEvents.find((e) => e.o === "anket_cevap");
    expect(answer).toMatchObject({ k: "gizle", a: "evet" });
    // Tetiklenme olayı kolu taşır (kol, tetiklenme anında çekilir).
    expect(s.studyEvents.find((e) => e.o === "strip" && e.d === "tetiklendi")).toMatchObject({ k: "gizle" });
  });

  it("gösterme kolu: şerit görünür; anket şerit kapandıktan sonraki cevap bitişinde gelir", async () => {
    const s = await boot(0.9);
    s.send(Q);
    s.respond("İşte kod.");
    expect(s.send(Q)).toBe(true);
    expect(s.visible("strip")).toBe(true);
    expect(s.click("strip", "Yine de gönder")).toBe(true);
    s.sendHeld(Q);
    s.respond("İşte kod yine.");
    expect(s.visible("survey")).toBe(true);
    expect(s.click("survey", "Geç")).toBe(true);
    await s.end();
    const p = pairs(s);
    expect(p).toEqual(expect.arrayContaining(["kol|goster", "strip|gosterildi", "strip_action|yine_de_gonder", "anket|gosterildi", "anket|gecildi"]));
    expect(p).not.toContain("anket_cevap|istedigini_alamadi");
    expect(s.counts()["strip|gizlendi_rastgele"]).toBeUndefined();
  });

  it("kontrol kolunda çıkış kartı da gösterilmez; anket sohbet başına bir kez", async () => {
    const s = await boot(0.1);
    s.send(Q);
    s.respond("Özür dilerim, haklısınız.");
    s.send("Bu sefer sıralamayı tersten yap ve açıklama ekle lütfen");
    s.respond("Özür dilerim, haklısınız. İşte yeni kod.");
    expect(s.visible("exit-card")).toBe(false);
    s.send("Hâlâ olmadı, tersten sıralamıyor ve açıklama da yok");
    s.respond("Özür dilerim, haklısınız. Düzelttim.");
    expect(s.visible("survey")).toBe(true);
    s.click("survey", "Hayır");
    s.send(Q);
    s.respond("Özür dilerim, haklısınız.");
    s.send(Q);
    s.respond("Özür dilerim.");
    expect(s.visible("survey")).toBe(false);
    await s.end();
    const c = s.counts();
    expect(c["card|gizlendi_rastgele"]).toBeGreaterThanOrEqual(1);
    for (const key of Object.keys(c)) expect(key).not.toMatch(/^card\|gosterildi/);
    expect(pairs(s).filter((x) => x === "anket|gosterildi")).toHaveLength(1);
  });

  it("günlükteki her olay izinli listeden geçer ve hiçbir mesaj kelimesi içermez", async () => {
    const s = await boot(0.1);
    s.send(Q);
    s.respond("İşte kod. Test de ekleyeyim mi?");
    s.send(Q);
    s.respond("İşte kod yine. Belge de yazayım mı?");
    s.click("survey", "Kısmen");
    await s.end();
    expect(s.studyEvents.length).toBeGreaterThan(3);
    for (const e of s.studyEvents) expect(sanitizeEvent(e)).toEqual(e);
    const dump = JSON.stringify(s.studyEvents).toLowerCase();
    // ("kod" burada görev türü değeri olarak geçebilir; mesajdaki kelimeler aranır.)
    for (const word of ["python", "fonksiyonu", "sırala", "liste", "test de", "abcdef123456", "/c/"]) expect(dump).not.toContain(word);
    // Sohbet numarası rastgele (sohbet adresinden türetilmez) ve bütün olaylarda aynı.
    const ids = new Set(s.studyEvents.filter((e) => e.s !== "").map((e) => e.s));
    expect(ids.size).toBe(1);
  });

  it("ayrılmış katılımcı: kayıt tutulmaz, öneriler bugünkü gibi", async () => {
    const s = await boot(0.1, { ...ACTIVE, leftAt: new Date(NOW - 60_000).toISOString() });
    s.send(Q);
    s.respond("İşte kod.");
    expect(s.send(Q)).toBe(true);
    await s.end();
    expect(s.studyEvents).toEqual([]);
  });
});
