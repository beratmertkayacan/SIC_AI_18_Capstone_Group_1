import { BRAND_NAME } from "../brand";
import type { KeyValueStorage } from "../core/settings";
import {
  STUDY,
  STUDY_KEY,
  STUDY_LOG_KEY,
  deleteStudy,
  exportStudy,
  leaveStudy,
  normalizeCode,
  parseLog,
  parseStudy,
  startStudy,
  studyActive,
  studyDay,
} from "../core/study";
import { brandLockup, el } from "../ui/page-kit";

/**
 * Saha çalışması sayfası (K54): davetli katılımcı kodunu girer, onamı işaretler ve başlatır; çalışma
 * sürerken durumu görür, verisini dosya olarak indirir, istediği an ayrılır ya da verisini siler.
 * Hiçbir şey internete gönderilmez; dosyayı katılımcı kendisi araştırmacıya iletir.
 */

export interface StudyPageDeps {
  storage: KeyValueStorage;
  now?: () => Date;
  /** Dosyayı kullanıcının bilgisayarına indirir (testte sahtesi). */
  download(filename: string, text: string): void;
  extensionVersion: string;
}

/** Katılımcıya ne kaydedildiğini ve ne kaydedilmediğini söyleyen maddeler (onamla aynı içerik). */
export const STUDY_FACTS = [
  `${STUDY.duration_days} gün sürer. İstediğin an ayrılabilirsin.`,
  "Sohbetlerin yarısında öneriler rastgele gösterilmez; böylece önerilerin işe yarayıp yaramadığı ölçülür.",
  "Bir öneriden sonra arada bir kısa soru çıkar (günde en çok " + STUDY.survey.per_day + " kez). İstemezsen “Geç” dersin.",
  "Kaydedilenler: önerinin türü, zamanı, ne yaptığın (ör. “Yine de gönder”), sohbetin kaba uzunluğu, görev türü, platform ve kısa sorunun cevabı.",
  "Kaydedilmeyenler: mesajların, yapay zekanın cevapları, sohbet adresleri, adın ya da e-postan. Sohbetler yalnızca rastgele bir numarayla ayrılır.",
  "Kayıtlar yalnızca bu bilgisayarda durur. Çalışma bitince bu sayfadan dosyayı indirip araştırmacıya kendin gönderirsin.",
];

export function mountStudyPage(root: HTMLElement, deps: StudyPageDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  let notice = "";
  let confirmingDelete = false;

  const render = async (): Promise<void> => {
    const stored = await deps.storage.get([STUDY_KEY, STUDY_LOG_KEY]);
    const state = parseStudy(stored[STUDY_KEY]);
    const log = parseLog(stored[STUDY_LOG_KEY]);
    const top = el("header", "page-top");
    top.append(brandLockup(28, false));
    const main = el("main", "study");
    main.append(el("h1", undefined, "Saha çalışması"));

    if (!state) {
      main.append(el("p", "lead", `Bu sayfa yalnızca ${BRAND_NAME} saha çalışmasına davet edilen katılımcılar içindir. Araştırmacının verdiği katılımcı kodunu ve imzaladığın onam formunu hazırla.`));
      const facts = el("ul", "facts");
      for (const f of STUDY_FACTS) facts.append(el("li", undefined, f));
      main.append(facts);
      const form = el("form", "join card");
      const label = el("label", "field");
      label.append(el("span", undefined, "Katılımcı kodu"));
      const input = el("input");
      input.name = "code";
      input.autocomplete = "off";
      input.placeholder = "örn. KAFI-07";
      input.dataset.focus = "code";
      label.append(input);
      const consent = el("label", "check");
      const box = el("input");
      box.type = "checkbox";
      box.name = "consent";
      consent.append(box, el("span", undefined, "Onam formunu okudum, imzaladım ve bu çalışmaya katılmayı kabul ediyorum."));
      const start = el("button", "primary", "Çalışmayı başlat");
      start.type = "submit";
      form.append(label, consent, start);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const code = normalizeCode(input.value);
        if (!code) notice = "Kod geçersiz: 3 ile 16 arasında harf, rakam ya da tire olmalı.";
        else if (!box.checked) notice = "Başlamak için onam kutusunu işaretlemelisin.";
        else {
          await startStudy(deps.storage, code, now());
          notice = "Çalışma başladı. Bu sayfayı kapatabilirsin; yapay zeka sohbetlerini her zamanki gibi kullan.";
        }
        await render();
      });
      main.append(form);
    } else {
      const active = studyActive(state, now());
      const { day, total } = studyDay(state, now());
      const status = el("section", "card status");
      status.append(
        el("h2", "sec-title", active ? `Çalışma sürüyor: ${day}. gün / ${total}` : state.leftAt ? "Çalışmadan ayrıldın" : "Çalışma bitti"),
        el("p", "line", `Katılımcı kodu: ${state.code}`),
        el("p", "line", `Başlangıç: ${new Date(state.startedAt).toLocaleDateString("tr-TR")} · Bitiş: ${new Date(state.endsAt).toLocaleDateString("tr-TR")}`),
        el("p", "line", `Kaydedilen olay: ${log.length}`),
      );
      main.append(status);
      main.append(
        el("p", "line muted", active
          ? "Kayıt sürüyor. İstediğin an verini indirebilir ya da ayrılabilirsin."
          : "Kayıt durdu. Dosyayı indirip araştırmacıya gönder; sonra istersen verini silebilirsin."),
      );
      const actions = el("div", "actions");
      const dl = el("button", "primary", "Çalışma verisini indir");
      dl.dataset.focus = "download";
      dl.addEventListener("click", () => {
        deps.download(`kafiai_saha_${state.code}.json`, exportStudy(state, log, deps.extensionVersion, now()));
        notice = "Dosya indirildi. Araştırmacıya gönderebilirsin.";
        void render();
      });
      actions.append(dl);
      if (active) {
        const leave = el("button", undefined, "Çalışmadan ayrıl");
        leave.addEventListener("click", async () => {
          await leaveStudy(deps.storage, now());
          notice = "Ayrıldın; kayıt durdu. Öneriler artık her sohbette normal çalışır.";
          await render();
        });
        actions.append(leave);
      }
      const del = el("button", undefined, "Çalışma verimi sil");
      del.addEventListener("click", async () => {
        confirmingDelete = true;
        await render();
      });
      actions.append(del);
      main.append(actions);
      if (confirmingDelete) {
        const box = el("div", "confirm");
        box.setAttribute("role", "alertdialog");
        box.append(el("p", "confirm-text", "Çalışma kayıtların ve katılımcı kodun bu bilgisayardan silinecek; çalışma da durur. Emin misin?"));
        const yes = el("button", "danger-solid", "Evet, sil");
        yes.addEventListener("click", async () => {
          await deleteStudy(deps.storage);
          confirmingDelete = false;
          notice = "Çalışma verin silindi.";
          await render();
        });
        const no = el("button", undefined, "Vazgeç");
        no.addEventListener("click", async () => {
          confirmingDelete = false;
          await render();
        });
        const row = el("div", "actions");
        row.append(yes, no);
        box.append(row);
        main.append(box);
      }
      const facts = el("ul", "facts");
      for (const f of STUDY_FACTS) facts.append(el("li", undefined, f));
      main.append(el("h2", "sec-title", "Neler kaydediliyor?"), facts);
    }
    if (notice) {
      const n = el("p", "notice", notice);
      n.setAttribute("role", "status");
      main.append(n);
    }
    root.replaceChildren(top, main);
  };
  return render();
}
