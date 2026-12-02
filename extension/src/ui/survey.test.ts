// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { Survey } from "./survey";

const QS = [
  { id: "q1", text: "Birinci soru?", options: [{ id: "evet", label: "Evet" }, { id: "hayir", label: "Hayır" }] },
  { id: "q2", text: "İkinci soru?", options: [{ id: "a", label: "A" }] },
];
const host = () => document.querySelector<HTMLElement>('[data-kafiai="survey"]');
const click = (label: string) =>
  Array.from(host()?.shadowRoot?.querySelectorAll("button") ?? []).find((b) => b.textContent === label)?.click();

describe("anket kutusu", () => {
  it("sorular sırayla sorulur; son cevaptan sonra kapanır (geçilmedi)", () => {
    const anchor = document.createElement("form");
    document.body.append(anchor);
    const onAnswer = vi.fn();
    const onClose = vi.fn();
    const s = new Survey();
    s.show(anchor, QS, { onAnswer, onClose });
    expect(host()?.shadowRoot?.textContent).toContain("Birinci soru?");
    click("Evet");
    expect(host()?.shadowRoot?.textContent).toContain("İkinci soru?");
    click("A");
    expect(onAnswer.mock.calls).toEqual([["q1", "evet"], ["q2", "a"]]);
    expect(onClose).toHaveBeenCalledWith(false);
    expect(s.visible).toBe(false);
  });

  it("Geç ve Escape kutuyu kapatır (geçildi); odağı almaz, metin girişi yok", () => {
    const anchor = document.createElement("form");
    document.body.append(anchor);
    const onClose = vi.fn();
    const s = new Survey();
    s.show(anchor, QS, { onAnswer: vi.fn(), onClose });
    expect(host()?.shadowRoot?.querySelector("textarea, input")).toBeNull();
    expect(host()?.shadowRoot?.activeElement ?? null).toBeNull();
    click("Geç");
    expect(onClose).toHaveBeenLastCalledWith(true);
    s.show(anchor, QS, { onAnswer: vi.fn(), onClose });
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(s.visible).toBe(false);
  });
});
