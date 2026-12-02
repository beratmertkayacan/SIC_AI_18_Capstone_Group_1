import { chromeStorage } from "../core/chrome-storage";
import { mountStudyPage } from "./study-page";

/** Dosyayı indirir: yalnızca tarayıcının içinde bir Blob; ağ yok, ek izin gerekmez. */
function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const root = document.getElementById("root");
if (root) void mountStudyPage(root, { storage: chromeStorage, download, extensionVersion: chrome.runtime.getManifest().version });
