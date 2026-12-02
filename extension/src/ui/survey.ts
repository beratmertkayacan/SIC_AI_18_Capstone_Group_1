import { header, mountCard } from "./theme";

/**
 * Saha çalışması anketi (K54): cevabın altında, mesaj kutusunun üstünde küçük bir soru kutusu. Gönderimi
 * bekletmez, odağı almaz; "Geç" ya da Escape ile kapanır. Sorular study-config.json'dan gelir ve sırayla
 * sorulur. Yalnızca çalışma etkinken ve tetiklenmeden sonraki ilk cevap bitişinde gösterilir.
 */

export interface SurveyQuestion {
  id: string;
  text: string;
  options: { id: string; label: string }[];
}

export interface SurveyActions {
  onAnswer(questionId: string, optionId: string): void;
  /** Kutu kapandı: skipped true ise "Geç" ya da Escape (en az bir soru cevapsız kaldı). */
  onClose(skipped: boolean): void;
}

export class Survey {
  private host: HTMLElement | null = null;
  private onKey: ((e: KeyboardEvent) => void) | null = null;

  get visible(): boolean {
    return this.host !== null;
  }

  show(anchor: Element, questions: SurveyQuestion[], actions: SurveyActions): void {
    this.hide();
    if (questions.length === 0) return;
    const { host, box } = mountCard("survey", anchor);
    box.setAttribute("aria-label", "Kısa soru");
    let index = 0;
    const finish = (skipped: boolean) => {
      this.hide();
      actions.onClose(skipped);
    };
    const render = () => {
      const q = questions[index]!;
      const title = document.createElement("p");
      title.className = "title";
      title.textContent = q.text;
      const note = document.createElement("p");
      note.className = "note";
      note.textContent = "Saha çalışması için kısa bir soru. Cevabın yalnızca bu bilgisayarda, sohbet metni olmadan tutulur.";
      const row = document.createElement("div");
      row.className = "row";
      for (const option of q.options) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "secondary";
        b.textContent = option.label;
        b.addEventListener("click", () => {
          actions.onAnswer(q.id, option.id);
          index += 1;
          if (index >= questions.length) finish(false);
          else render();
        });
        row.append(b);
      }
      const spacer = document.createElement("span");
      spacer.className = "spacer";
      const skip = document.createElement("button");
      skip.type = "button";
      skip.className = "link";
      skip.textContent = "Geç";
      skip.addEventListener("click", () => finish(true));
      row.append(spacer, skip);
      box.replaceChildren(header("Kısa soru"), title, note, row);
    };
    render();
    this.onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") finish(true);
    };
    document.addEventListener("keydown", this.onKey);
    this.host = host;
  }

  hide(): void {
    if (this.onKey) document.removeEventListener("keydown", this.onKey);
    this.onKey = null;
    this.host?.remove();
    this.host = null;
  }
}
