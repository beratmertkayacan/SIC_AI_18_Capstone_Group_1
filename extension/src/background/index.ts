import { chromeJudgeDeps, handleJudge, JUDGE_MESSAGE, type JudgeRequest } from "./judge-client";
import { openWelcomeOnInstall } from "./install";
import { chromeStorage } from "../core/chrome-storage";
import { STUDY_MESSAGE, StudyLogStore } from "../core/study";

chrome.runtime.onInstalled.addListener((details) => {
  console.log("[KafiAI] kuruldu");
  openWelcomeOnInstall(details, () => {
    void chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") });
  });
});

// Anlam desteği: yalnızca kendi içerik betiğimizden gelen istekler kabul edilir (src/background/judge-client.ts).
chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || (msg as { type?: unknown } | null)?.type !== JUDGE_MESSAGE) return false;
  void handleJudge(msg as JudgeRequest, chromeJudgeDeps).then(sendResponse);
  return true; // cevap eşzamansız gelecek
});

// Saha çalışması (K54): içerik betiklerinden gelen metinsiz olaylar tek yerden, sırayla yazılır
// (sekmeler arası yarış olmaz). Çalışma etkin değilse StudyLogStore hiçbir şey yazmaz.
const studyLog = new StudyLogStore(chromeStorage);
chrome.runtime.onMessage.addListener((msg: unknown, sender) => {
  const m = msg as { type?: unknown; events?: unknown } | null;
  if (sender.id !== chrome.runtime.id || m?.type !== STUDY_MESSAGE || !Array.isArray(m.events)) return false;
  void studyLog.append(m.events);
  return false;
});
