// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { KeyValueStorage } from "../core/settings";
import { STUDY_KEY, STUDY_LOG_KEY, sanitizeEvent } from "../core/study";
import { mountStudyPage } from "./study-page";

function memory(): KeyValueStorage & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    get: async (keys) => Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, structuredClone(data[k])])),
    set: async (items) => void Object.assign(data, structuredClone(items)),
    remove: async (keys) => keys.forEach((k) => delete data[k]),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const button = (root: HTMLElement, label: string) => Array.from(root.querySelectorAll("button")).find((b) => b.textContent === label);
const T0 = new Date("2026-12-10T09:00:00.000Z");

async function page(now = T0) {
  const root = document.createElement("div");
  const storage = memory();
  const files: { name: string; text: string }[] = [];
  let clock = now;
  await mountStudyPage(root, { storage, now: () => clock, download: (name, text) => files.push({ name, text }), extensionVersion: "0.1.0" });
  return { root, storage, files, setNow: (d: Date) => (clock = d) };
}

async function join(root: HTMLElement, code: string, consent: boolean) {
  (root.querySelector('input[name="code"]') as HTMLInputElement).value = code;
  (root.querySelector('input[name="consent"]') as HTMLInputElement).checked = consent;
  root.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await tick();
  await tick();
}

describe("saha çalışması sayfası", () => {
  it("kod ve onam olmadan başlamaz; ne kaydedildiğini önceden söyler", async () => {
    const { root, storage } = await page();
    expect(root.textContent).toContain("Kaydedilmeyenler: mesajların");
    await join(root, "x", true);
    expect(root.textContent).toContain("Kod geçersiz");
    await join(root, "KAFI-07", false);
    expect(root.textContent).toContain("onam kutusunu");
    expect(storage.data[STUDY_KEY]).toBeUndefined();
  });

  it("başlar, durumu gösterir, dosyayı indirir, ayrılınca kayıt durur, silinince her şey gider", async () => {
    const { root, storage, files, setNow } = await page();
    await join(root, "kafi-07", true);
    expect(storage.data[STUDY_KEY]).toMatchObject({ code: "KAFI-07", leftAt: null });
    expect(root.textContent).toContain("Çalışma sürüyor: 1. gün / 14");
    setNow(new Date(T0.getTime() + 2 * 86400_000));
    button(root, "Çalışma verisini indir")!.click();
    await tick();
    expect(files).toHaveLength(1);
    expect(files[0]!.name).toBe("kafiai_saha_KAFI-07.json");
    const out = JSON.parse(files[0]!.text);
    expect(out.katilimci).toBe("KAFI-07");
    for (const e of out.olaylar) expect(sanitizeEvent(e)).toEqual(e);
    button(root, "Çalışmadan ayrıl")!.click();
    await tick();
    await tick();
    expect(root.textContent).toContain("Çalışmadan ayrıldın");
    button(root, "Çalışma verimi sil")!.click();
    await tick();
    button(root, "Evet, sil")!.click();
    await tick();
    await tick();
    expect(storage.data[STUDY_KEY]).toBeUndefined();
    expect(storage.data[STUDY_LOG_KEY]).toBeUndefined();
    expect(root.textContent).toContain("Katılımcı kodu");
  });
});
